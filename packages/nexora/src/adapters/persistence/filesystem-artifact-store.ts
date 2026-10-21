import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  statfsSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import type { ThreadId } from "../../domain/model.js";
import {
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
  assertStateDirectory,
  assertThreadsRootDirectory,
  ensureStateDirectory,
  ensureThreadDirectory,
  threadArtifactPath,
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
  readonly hooks?: FilesystemArtifactStoreHooks;
  readonly stateDirectoryHooks?: StateDirectoryPlatformHooks;
}

export class FilesystemArtifactStore implements ArtifactStore {
  readonly #stateRoot: string;
  readonly #maxArtifactBytes: number;
  readonly #maxTotalArtifactBytes: number;
  readonly #minFreeBytes: number;
  readonly #hooks: FilesystemArtifactStoreHooks;
  readonly #stateDirectoryHooks: StateDirectoryPlatformHooks;
  #terminalFailure: ArtifactStoreTerminalFailureError | null = null;

  constructor(options: FilesystemArtifactStoreOptions) {
    assertNonNegativeSafeInteger(options.maxArtifactBytes, "maxArtifactBytes");
    assertNonNegativeSafeInteger(options.maxTotalArtifactBytes, "maxTotalArtifactBytes");
    assertNonNegativeSafeInteger(options.minFreeBytes, "minFreeBytes");
    const resolvedStateRoot = path.resolve(options.stateRoot);
    ensureStateDirectory(resolvedStateRoot, options.stateDirectoryHooks);
    this.#stateRoot = resolvedStateRoot;
    this.#maxArtifactBytes = options.maxArtifactBytes;
    this.#maxTotalArtifactBytes = options.maxTotalArtifactBytes;
    this.#minFreeBytes = options.minFreeBytes;
    this.#hooks = options.hooks ?? {};
    this.#stateDirectoryHooks = options.stateDirectoryHooks ?? {};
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
      this.#syncFile(tempPath);
      this.#rename(tempPath, finalPath);
      this.#syncDirectory(finalDirectory);
      this.#verifyExisting(reference);
      return reference;
    } catch (error) {
      throw this.#failTerminal("Artifact store failed to commit artifact", error);
    }
  }

  read(reference: ArtifactReference, signal?: AbortSignal): Uint8Array {
    this.#assertUsable();
    signal?.throwIfAborted();
    this.#ensureStateRoot();
    this.verify(reference, signal);
    return readFileSync(this.#resolveRelativePath(reference.relativePath));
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
      const referenced = new Set(request.referencedArtifacts.map((reference) => normalizeRelativePath(reference.relativePath)));
      const artifacts = this.#scanArtifacts(signal);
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
    const filePath = this.#resolveRelativePath(reference.relativePath);
    this.#assertSafeDirectoryPath(path.dirname(filePath));
    const link = lstatSync(filePath);
    if (link.isSymbolicLink() || !link.isFile()) {
      throw new Error("Artifact is not a regular file");
    }
    const stat = statSync(filePath);
    if (stat.size !== reference.sizeBytes) {
      throw new Error("Artifact size does not match reference");
    }
    const actualHash = artifactHash(readFileSync(filePath));
    if (actualHash !== reference.hash) {
      throw new Error("Artifact hash does not match reference");
    }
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
    const currentBytes = sumBytes(this.#scanArtifacts().references);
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

  #scanArtifacts(signal?: AbortSignal): {
    readonly references: readonly ArtifactReference[];
    readonly temporaryArtifacts: readonly string[];
    readonly temporaryBytes: number;
  } {
    const references: ArtifactReference[] = [];
    const temporaryArtifacts: string[] = [];
    let temporaryBytes = 0;
    const threadsRoot = assertThreadsRootDirectory(this.#stateRoot, this.#stateDirectoryHooks);
    if (!threadsRoot) {
      return { references, temporaryArtifacts, temporaryBytes };
    }
    for (const threadEntry of readdirSync(threadsRoot, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (threadEntry.isSymbolicLink()) {
        throw new Error("Artifact thread directory must not be a symlink");
      }
      if (!threadEntry.isDirectory()) {
        continue;
      }
      const threadId = decodeURIComponent(threadEntry.name) as ThreadId;
      const artifactRoot = path.join(threadsRoot, threadEntry.name, "artifacts", "sha256");
      if (!existsSync(artifactRoot)) {
        continue;
      }
      for (const filePath of walkFiles(artifactRoot, signal)) {
        const link = lstatSync(filePath);
        if (link.isSymbolicLink() || !link.isFile()) {
          throw new Error("Artifact scan encountered a non-regular file");
        }
        const relativePath = this.#relativePath(filePath);
        if (filePath.endsWith(".tmp")) {
          temporaryArtifacts.push(relativePath);
          temporaryBytes += statSync(filePath).size;
          continue;
        }
        const hash = hashFromArtifactPath(filePath);
        const sizeBytes = statSync(filePath).size;
        references.push({
          schemaVersion: 1,
          artifactId: hash,
          threadId,
          relativePath,
          hash,
          sizeBytes,
        });
      }
    }
    return { references, temporaryArtifacts, temporaryBytes };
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
    const rootLink = lstatSync(current);
    if (rootLink.isSymbolicLink() || !rootLink.isDirectory()) {
      throw new Error("Artifact state root must be a directory");
    }
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      const link = lstatSync(current);
      if (link.isSymbolicLink() || !link.isDirectory()) {
        throw new Error("Artifact directory path must not contain symlinks or non-directories");
      }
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
    if (cause instanceof ArtifactStoreLimitError) {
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

function walkFiles(root: string, signal?: AbortSignal): string[] {
  const link = lstatSync(root);
  if (link.isSymbolicLink() || !link.isDirectory()) {
    throw new Error("Artifact root must be a directory");
  }
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    signal?.throwIfAborted();
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(fullPath, signal));
    } else if (entry.isFile()) {
      files.push(fullPath);
    } else if (entry.isSymbolicLink()) {
      throw new Error("Artifact tree must not contain symlinks");
    }
  }
  return files;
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
