import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  promises as fsPromises,
  readSync,
  opendirSync,
  type Stats,
  rmdirSync,
  rmSync,
  statSync,
  statfsSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import type { ThreadId } from "../../domain/model.js";
import {
  ArtifactStoreBusyError,
  ArtifactStoreLimitError,
  ArtifactStoreTerminalFailureError,
  type ArtifactHash,
  type ArtifactOrphanScanReport,
  type ArtifactOrphanScanRequest,
  type ArtifactPutRequest,
  type ArtifactReference,
  type ArtifactStore,
  type ArtifactVerifyResult,
} from "../../ports/artifact-store.js";
import { renameStrict, syncDirectoryStrict, syncFileStrict } from "./durability-sync.js";
import {
  assertNonSymlinkDirectory,
  assertRegularFileIfExists,
  assertRegularFileMetadata,
  assertStateDirectory,
  assertThreadsRootDirectory,
  ensureStateDirectory,
  ensureThreadDirectory,
  threadArtifactPath,
  threadDirectoryPath,
  type StateDirectoryPlatformHooks,
} from "./state-directory.js";

export interface FilesystemArtifactStoreHooks {
  readonly randomUuid?: () => string;
  readonly syncFile?: (filePath: string) => void;
  readonly syncDirectory?: (directoryPath: string) => void;
  readonly rename?: (from: string, to: string) => void;
  readonly statfs?: (directoryPath: string) => { readonly bavail: number | bigint; readonly bsize: number | bigint };
}

export interface FilesystemArtifactStoreOptions {
  readonly stateRoot: string;
  readonly maxArtifactBytes: number;
  readonly maxTotalArtifactBytes: number;
  readonly minFreeBytes: number;
  readonly maxScanEntries?: number;
  readonly maxScanDepth?: number;
  readonly hooks?: FilesystemArtifactStoreHooks;
  readonly stateDirectoryHooks?: StateDirectoryPlatformHooks;
}

export class FilesystemArtifactStore implements ArtifactStore {
  readonly #stateRoot: string;
  readonly #maxArtifactBytes: number;
  readonly #maxTotalArtifactBytes: number;
  readonly #minFreeBytes: number;
  readonly #maxScanEntries: number;
  readonly #maxScanDepth: number;
  readonly #hooks: FilesystemArtifactStoreHooks;
  readonly #stateDirectoryHooks: StateDirectoryPlatformHooks;
  #terminalFailure: ArtifactStoreTerminalFailureError | null = null;

  constructor(options: FilesystemArtifactStoreOptions) {
    assertNonNegativeSafeInteger(options.maxArtifactBytes, "maxArtifactBytes");
    assertNonNegativeSafeInteger(options.maxTotalArtifactBytes, "maxTotalArtifactBytes");
    assertNonNegativeSafeInteger(options.minFreeBytes, "minFreeBytes");
    const resolvedStateRoot = path.resolve(options.stateRoot);
    const directoryHooks = { ...options.stateDirectoryHooks, ...options.hooks };
    ensureStateDirectory(resolvedStateRoot, directoryHooks);
    const maxScanEntries = options.maxScanEntries ?? 100_000;
    const maxScanDepth = options.maxScanDepth ?? 4;
    assertNonNegativeSafeInteger(maxScanEntries, "maxScanEntries");
    assertNonNegativeSafeInteger(maxScanDepth, "maxScanDepth");
    this.#maxScanEntries = Math.min(maxScanEntries, 100_000);
    this.#maxScanDepth = Math.min(maxScanDepth, 4);
    this.#stateRoot = resolvedStateRoot;
    this.#maxArtifactBytes = options.maxArtifactBytes;
    this.#maxTotalArtifactBytes = options.maxTotalArtifactBytes;
    this.#minFreeBytes = options.minFreeBytes;
    this.#hooks = directoryHooks;
    this.#stateDirectoryHooks = directoryHooks;
  }

  put(request: ArtifactPutRequest, signal?: AbortSignal): ArtifactReference {
    this.#assertUsable();
    signal?.throwIfAborted();
    this.#ensureStateRoot();
    if (request.content.byteLength > this.#maxArtifactBytes) {
      throw new ArtifactStoreLimitError("Artifact exceeds the per-artifact byte limit");
    }
    const content = Buffer.from(request.content);
    const hash = artifactHash(content);
    if (request.expectedHash && request.expectedHash !== hash) {
      throw new ArtifactStoreLimitError("Artifact content does not match the expected hash");
    }
    const finalPath = this.#artifactPath(request.threadId, hash);
    const finalDirectory = path.dirname(finalPath);
    const reference = this.#reference(request.threadId, finalPath, hash, content.byteLength);

    try {
      return this.#withQuotaMutation(() => {
        ensureThreadDirectory(this.#stateRoot, request.threadId, this.#stateDirectoryHooks);
        this.#ensureDirectoryDurable(finalDirectory);
        const existing = safeLstat(finalPath);
        if (existing) {
          if (existing.isSymbolicLink() || !existing.isFile()) {
            throw new Error("Artifact target exists but is not a regular file");
          }
          this.#verifyExisting(reference);
          return reference;
        }
        this.#assertQuotaAllows(content.byteLength);
        this.#assertFreeSpaceAllows(finalDirectory, content.byteLength);
        const tempPath = path.join(finalDirectory, `.${path.basename(finalPath)}.${process.pid}.${this.#randomUuid()}.tmp`);
        writeFullFile(tempPath, content);
        assertRegularFileIfExists(tempPath, "Artifact temporary file", this.#stateDirectoryHooks);
        this.#syncFile(tempPath);
        this.#rename(tempPath, finalPath);
        this.#syncDirectory(finalDirectory);
        this.#verifyExisting(reference);
        return reference;
      });
    } catch (error) {
      throw this.#failTerminal("Artifact store failed to commit artifact", error);
    }
  }

  async read(reference: ArtifactReference, signal?: AbortSignal): Promise<Uint8Array> {
    this.#assertUsable();
    signal?.throwIfAborted();
    this.#ensureStateRoot();
    try {
      this.#validateReference(reference);
      const { filePath, identity } = this.#prepareRead(reference);
      const handle = await fsPromises.open(filePath, artifactReadFlags());
      try {
        signal?.throwIfAborted();
        const before = await handle.stat();
        this.#assertReadMetadata(reference, filePath, before);
        assertSameArtifact(identity, before);
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const budget = reference.sizeBytes + 1;
        while (totalBytes < budget) {
          signal?.throwIfAborted();
          const chunk = Buffer.alloc(Math.min(64 * 1024, budget - totalBytes));
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, totalBytes);
          signal?.throwIfAborted();
          if (bytesRead === 0) break;
          chunks.push(chunk.subarray(0, bytesRead));
          totalBytes += bytesRead;
        }
        const after = await handle.stat();
        signal?.throwIfAborted();
        return this.#finishRead(reference, filePath, before, after, Buffer.concat(chunks, totalBytes));
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (signal?.aborted && error === signal.reason) throw error;
      throw this.#failTerminal("Artifact read failed", error);
    }
  }

  verify(reference: ArtifactReference, signal?: AbortSignal): ArtifactVerifyResult {
    this.#assertUsable();
    signal?.throwIfAborted();
    this.#ensureStateRoot();
    try {
      this.#validateReference(reference);
      this.#verifyExisting(reference);
      return { reference, verified: true };
    } catch (error) {
      throw this.#failTerminal("Artifact verification failed", error);
    }
  }

  scanOrphans(request: ArtifactOrphanScanRequest, signal?: AbortSignal): ArtifactOrphanScanReport {
    this.#assertUsable();
    signal?.throwIfAborted();
    this.#ensureStateRoot();
    try {
      if (typeof request.threadId !== "string" || request.threadId.length === 0) {
        throw new Error("Artifact orphan scan requires an explicit thread id");
      }
      if (request.referencedArtifacts.length > this.#maxScanEntries) {
        throw new ArtifactStoreLimitError("Artifact scan reference count exceeds the entry limit");
      }
      for (const reference of request.referencedArtifacts) {
        if (reference.threadId !== request.threadId) {
          throw new Error("Artifact orphan scan references must match the requested thread");
        }
        this.#validateReference(reference);
        this.#verifyExisting(reference);
      }
      const referenced = new Set(request.referencedArtifacts.map((reference) => normalizeRelativePath(reference.relativePath)));
      const artifacts = this.#scanArtifacts(signal, request.threadId);
      const orphanArtifacts = artifacts.references.filter((reference) => !referenced.has(reference.relativePath));
      return {
        totalArtifactsScanned: artifacts.references.length,
        totalArtifactBytes: sumBytes(artifacts.references),
        orphanArtifacts,
        orphanBytes: sumBytes(orphanArtifacts),
        temporaryArtifacts: artifacts.temporaryArtifacts,
        temporaryBytes: artifacts.temporaryBytes,
      };
    } catch (error) {
      throw this.#failTerminal("Artifact orphan scan failed", error);
    }
  }

  #artifactPath(threadId: ThreadId, hash: ArtifactHash): string {
    return this.#resolveAbsolutePath(threadArtifactPath(this.#stateRoot, threadId, hash));
  }

  #reference(threadId: ThreadId, artifactPath: string, hash: ArtifactHash, sizeBytes: number): ArtifactReference {
    return {
      schemaVersion: 1,
      artifactId: hash,
      threadId,
      relativePath: this.#relativePath(artifactPath),
      hash,
      sizeBytes,
    };
  }

  #validateReference(reference: ArtifactReference): void {
    if (reference.schemaVersion !== 1) {
      throw new Error("Unsupported artifact reference schema version");
    }
    assertArtifactHash(reference.hash);
    if (reference.artifactId !== reference.hash) {
      throw new Error("Artifact reference id must match hash");
    }
    if (!Number.isSafeInteger(reference.sizeBytes) || reference.sizeBytes < 0) {
      throw new Error("Artifact reference size is invalid");
    }
    const expectedPath = this.#relativePath(this.#artifactPath(reference.threadId, reference.hash));
    if (normalizeRelativePath(reference.relativePath) !== expectedPath) {
      throw new Error("Artifact reference path does not match its thread and hash");
    }
  }

  #verifyExisting(reference: ArtifactReference): void {
    const { filePath, identity } = this.#prepareRead(reference);
    const fd = openSync(filePath, artifactReadFlags());
    try {
      const before = fstatSync(fd);
      this.#assertReadMetadata(reference, filePath, before);
      assertSameArtifact(identity, before);
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const budget = reference.sizeBytes + 1;
      while (totalBytes < budget) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, budget - totalBytes));
        const bytesRead = readSync(fd, chunk, 0, chunk.length, totalBytes);
        if (bytesRead === 0) break;
        chunks.push(chunk.subarray(0, bytesRead));
        totalBytes += bytesRead;
      }
      this.#finishRead(reference, filePath, before, fstatSync(fd), Buffer.concat(chunks, totalBytes));
    } finally {
      closeSync(fd);
    }
  }

  #prepareRead(reference: ArtifactReference): { readonly filePath: string; readonly identity: Stats } {
    const filePath = this.#resolveRelativePath(reference.relativePath);
    this.#assertSafeDirectoryPath(path.dirname(filePath));
    assertRegularFileIfExists(filePath, "Artifact", this.#stateDirectoryHooks);
    const identity = lstatSync(filePath);
    this.#assertReadMetadata(reference, filePath, identity);
    return { filePath, identity };
  }

  #assertReadMetadata(reference: ArtifactReference, filePath: string, stat: Stats): void {
    assertRegularFileMetadata(filePath, stat, "Artifact", this.#stateDirectoryHooks);
    if (stat.size > this.#maxArtifactBytes) {
      throw new Error("Artifact exceeds the per-artifact verification byte limit");
    }
    if (stat.size !== reference.sizeBytes) {
      throw new Error("Artifact size does not match reference");
    }
  }

  #finishRead(reference: ArtifactReference, filePath: string, before: Stats, after: Stats, content: Buffer): Buffer {
    this.#assertReadMetadata(reference, filePath, after);
    assertSameArtifact(before, after);
    this.#assertSafeDirectoryPath(path.dirname(filePath));
    assertRegularFileIfExists(filePath, "Artifact", this.#stateDirectoryHooks);
    const current = lstatSync(filePath);
    this.#assertReadMetadata(reference, filePath, current);
    assertSameArtifact(after, current);
    if (content.byteLength !== reference.sizeBytes) {
      throw new Error("Artifact read size does not match reference");
    }
    if (artifactHash(content) !== reference.hash) {
      throw new Error("Artifact hash does not match reference");
    }
    return content;
  }

  #ensureDirectoryDurable(directoryPath: string): void {
    const resolved = this.#resolveAbsolutePath(directoryPath);
    const relative = path.relative(this.#stateRoot, resolved);
    let current = this.#stateRoot;
    this.#assertSafeDirectoryPath(current);
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      const parent = current;
      current = path.join(current, segment);
      const existing = safeLstat(current);
      if (existing) {
        this.#assertSafeDirectoryPath(current);
        continue;
      }
      mkdirSync(current, { mode: 0o700 });
      this.#assertSafeDirectoryPath(current);
      this.#syncDirectory(parent);
    }
  }

  #assertQuotaAllows(additionalBytes: number): void {
    const scan = this.#scanArtifacts();
    const currentBytes = sumBytes(scan.references) + scan.temporaryBytes;
    if (currentBytes + additionalBytes > this.#maxTotalArtifactBytes) {
      throw new ArtifactStoreLimitError("Artifact store exceeds the global byte quota");
    }
  }

  #assertFreeSpaceAllows(directoryPath: string, additionalBytes: number): void {
    const stats = this.#hooks.statfs ? this.#hooks.statfs(directoryPath) : statfsSync(directoryPath);
    const available = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(available) || available - additionalBytes < this.#minFreeBytes) {
      throw new ArtifactStoreLimitError("Artifact store does not have enough free disk space");
    }
  }

  #scanArtifacts(signal?: AbortSignal, scopedThreadId?: ThreadId): {
    readonly references: readonly ArtifactReference[];
    readonly temporaryArtifacts: readonly string[];
    readonly temporaryBytes: number;
  } {
    const references: ArtifactReference[] = [];
    const temporaryArtifacts: string[] = [];
    let temporaryBytes = 0;
    const budget = { remaining: this.#maxScanEntries };
    const threadsRoot = assertThreadsRootDirectory(this.#stateRoot, this.#stateDirectoryHooks);
    if (!threadsRoot) {
      return { references, temporaryArtifacts, temporaryBytes };
    }
    const scanThread = (threadDirectory: string, threadId: ThreadId): void => {
      this.#assertSafeDirectoryPath(threadDirectory);
      const artifactRoot = path.join(threadDirectory, "artifacts");
      if (!safeLstat(artifactRoot)) {
        return;
      }
      this.#assertSafeDirectoryPath(artifactRoot);
      for (const filePath of walkFiles(artifactRoot, budget, this.#maxScanDepth, this.#stateDirectoryHooks, signal)) {
        assertRegularFileIfExists(filePath, "Artifact scan file", this.#stateDirectoryHooks);
        const relativePath = this.#relativePath(filePath);
        const sizeBytes = statSync(filePath).size;
        if (filePath.endsWith(".tmp")) {
          temporaryArtifacts.push(relativePath);
          temporaryBytes += sizeBytes;
          if (!Number.isSafeInteger(temporaryBytes)) {
            throw new ArtifactStoreLimitError("Artifact temporary bytes exceed the scan accounting limit");
          }
          continue;
        }
        const hash = hashFromArtifactPath(filePath);
        const reference = this.#reference(threadId, filePath, hash, sizeBytes);
        this.#validateReference(reference);
        this.#verifyExisting(reference);
        references.push(reference);
      }
    };
    if (scopedThreadId !== undefined) {
      const threadDirectory = threadDirectoryPath(this.#stateRoot, scopedThreadId);
      if (safeLstat(threadDirectory)) {
        scanThread(threadDirectory, scopedThreadId);
      }
    } else {
      const directory = opendirSync(threadsRoot);
      try {
        let entry;
        while ((entry = directory.readSync()) !== null) {
          signal?.throwIfAborted();
          consumeScanEntry(budget);
          if (entry.isSymbolicLink() || !entry.isDirectory()) {
            throw new Error("Artifact thread root contains an unsafe entry");
          }
          const threadId = decodeURIComponent(entry.name) as ThreadId;
          const threadDirectory = threadDirectoryPath(this.#stateRoot, threadId);
          if (path.basename(threadDirectory) !== entry.name) {
            throw new Error("Artifact thread directory name is not canonical");
          }
          scanThread(threadDirectory, threadId);
        }
      } finally {
        directory.closeSync();
      }
    }
    return { references, temporaryArtifacts, temporaryBytes };
  }

  #withQuotaMutation<T>(operation: () => T): T {
    const lockPath = path.join(this.#stateRoot, ".nexora-artifact-quota-lock");
    try {
      mkdirSync(lockPath, { mode: 0o700 });
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
        throw new ArtifactStoreBusyError(undefined, { cause: error });
      }
      throw error;
    }
    // No takeover: a crash leaves this exclusive marker for offline operator recovery.
    assertNonSymlinkDirectory(lockPath, "Artifact quota lock", this.#stateDirectoryHooks);
    this.#syncDirectory(this.#stateRoot);
    const identity = lstatSync(lockPath);
    try {
      return operation();
    } finally {
      assertNonSymlinkDirectory(lockPath, "Artifact quota lock", this.#stateDirectoryHooks);
      const current = lstatSync(lockPath);
      if (current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new Error("Artifact quota lock ownership was lost");
      }
      rmdirSync(lockPath);
      this.#syncDirectory(this.#stateRoot);
    }
  }

  #syncFile(filePath: string): void {
    syncFileStrict(filePath, this.#hooks);
  }

  #syncDirectory(directoryPath: string): void {
    syncDirectoryStrict(directoryPath, this.#hooks);
  }

  #rename(from: string, to: string): void {
    renameStrict(from, to, this.#hooks);
  }

  #randomUuid(): string {
    return this.#hooks.randomUuid?.() ?? randomUUID();
  }

  #relativePath(filePath: string): string {
    const relative = path.relative(this.#stateRoot, this.#resolveAbsolutePath(filePath));
    if (relative.startsWith("..") || path.isAbsolute(relative) || relative.length === 0) {
      throw new Error("Artifact path escapes state root");
    }
    return normalizeRelativePath(relative);
  }

  #resolveRelativePath(relativePath: string): string {
    const normalized = normalizeRelativePath(relativePath);
    if (path.isAbsolute(normalized) || normalized.startsWith("../") || normalized === "..") {
      throw new Error("Artifact reference path escapes state root");
    }
    return this.#resolveAbsolutePath(path.resolve(this.#stateRoot, normalized));
  }

  #resolveAbsolutePath(filePath: string): string {
    const resolved = path.resolve(filePath);
    if (resolved !== this.#stateRoot && !resolved.startsWith(`${this.#stateRoot}${path.sep}`)) {
      throw new Error("Artifact path escapes state root");
    }
    return resolved;
  }

  #assertSafeDirectoryPath(directoryPath: string): void {
    const resolved = this.#resolveAbsolutePath(directoryPath);
    const relative = path.relative(this.#stateRoot, resolved);
    let current = this.#stateRoot;
    assertNonSymlinkDirectory(current, "Artifact state root", this.#stateDirectoryHooks);
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      assertNonSymlinkDirectory(current, "Artifact directory path", this.#stateDirectoryHooks);
    }
  }

  #ensureStateRoot(): void {
    try {
      assertStateDirectory(this.#stateRoot, this.#stateDirectoryHooks);
    } catch (error) {
      throw this.#failTerminal("Artifact store state directory is unsafe", error);
    }
  }

  #assertUsable(): void {
    if (this.#terminalFailure) {
      throw this.#terminalFailure;
    }
  }

  #failTerminal(message: string, cause: unknown): ArtifactStoreTerminalFailureError {
    if (cause instanceof ArtifactStoreLimitError || cause instanceof ArtifactStoreBusyError) {
      throw cause;
    }
    if (!this.#terminalFailure) {
      this.#terminalFailure = cause instanceof ArtifactStoreTerminalFailureError
        ? cause
        : new ArtifactStoreTerminalFailureError(message, { cause });
    }
    return this.#terminalFailure;
  }
}

function artifactReadFlags(): number {
  return constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
}

function assertSameArtifact(before: Stats, after: Stats): void {
  // `dev` is skipped on Windows: path-based `lstat` reports 0 while handle-based
  // `fstat` reports the real volume serial number, so it is not a stable
  // identity signal there. `ino` alone still detects a replaced file.
  const devMatches = process.platform === "win32" || before.dev === after.dev;
  if (!devMatches || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
      before.mode !== after.mode || before.uid !== after.uid || before.nlink !== after.nlink) {
    throw new Error("Artifact was changed or replaced during read");
  }
}

function writeFullFile(filePath: string, content: Uint8Array): void {
  const fd = openSync(filePath, "wx", 0o600);
  try {
    let offset = 0;
    while (offset < content.byteLength) {
      offset += writeSync(fd, content, offset, content.byteLength - offset);
    }
  } finally {
    closeSync(fd);
  }
}

function* walkFiles(
  root: string,
  budget: { remaining: number },
  maxDepth: number,
  hooks: StateDirectoryPlatformHooks,
  signal?: AbortSignal,
  depth = 0,
): Generator<string> {
  if (depth > maxDepth) {
    throw new ArtifactStoreLimitError("Artifact scan exceeds the directory depth limit");
  }
  assertNonSymlinkDirectory(root, "Artifact root", hooks);
  const directory = opendirSync(root);
  try {
    let entry;
    while ((entry = directory.readSync()) !== null) {
      signal?.throwIfAborted();
      consumeScanEntry(budget);
      const fullPath = path.join(root, entry.name);
      if (entry.isDirectory()) {
        yield* walkFiles(fullPath, budget, maxDepth, hooks, signal, depth + 1);
      } else if (entry.isFile()) {
        yield fullPath;
      } else {
        throw new Error("Artifact tree contains a symlink or non-regular entry");
      }
    }
  } finally {
    directory.closeSync();
  }
}

function consumeScanEntry(budget: { remaining: number }): void {
  if (budget.remaining-- <= 0) {
    throw new ArtifactStoreLimitError("Artifact scan exceeds the entry limit");
  }
}

function artifactHash(content: Uint8Array): ArtifactHash {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function hashFromArtifactPath(filePath: string): ArtifactHash {
  const basename = path.basename(filePath);
  if (!basename.endsWith(".bin")) {
    throw new Error("Artifact file must use .bin extension");
  }
  const hash = `sha256:${basename.slice(0, -".bin".length)}`;
  assertArtifactHash(hash);
  return hash;
}

function assertArtifactHash(hash: string): asserts hash is ArtifactHash {
  if (!/^sha256:[0-9a-f]{64}$/.test(hash)) {
    throw new Error("Artifact hash must be a sha256 hex digest");
  }
}

function normalizeRelativePath(relativePath: string): string {
  return relativePath.split(path.sep).join(path.posix.sep);
}

function sumBytes(references: readonly ArtifactReference[]): number {
  return references.reduce((total, reference) => total + reference.sizeBytes, 0);
}

function safeLstat(filePath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function assertNonNegativeSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

export function removeArtifactTempFileForTesting(filePath: string): void {
  rmSync(filePath, { force: true });
}
