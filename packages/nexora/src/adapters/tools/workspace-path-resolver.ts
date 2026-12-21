import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { setImmediate as yieldBatch } from "node:timers/promises";

export interface WorkspacePathResolverOptions {
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly maxFileBytes: number;
}

export interface ResolveDirectoryOptions {
  readonly maxDepth: number;
  readonly maxEntries: number;
  readonly maxScanBytes: number;
  /**
   * `throw` (default) reports a bound as an error; `truncate` stops the walk
   * and returns what was read, for callers that can act on a partial answer.
   */
  readonly onLimit?: "throw" | "truncate";
}

export interface DirectoryListing {
  readonly entries: readonly WorkspaceDirectoryEntry[];
  /** True when a bound stopped the walk before the tree was exhausted. */
  readonly truncated: boolean;
}

export interface WorkspaceFileIdentity {
  readonly device: string;
  readonly inode: string;
  readonly mode: number;
  readonly uid: string;
  readonly gid: string;
}

export interface ResolvedWorkspaceDirectory extends WorkspaceFileIdentity {
  readonly inputPath: string;
  readonly absolutePath: string;
  readonly realPath: string;
  readonly relativePath: string;
}

export interface ResolvedWorkspacePath extends ResolvedWorkspaceDirectory {
  readonly sizeBytes: number;
  readonly nlink: number;
}

export interface ResolvedAbsentWorkspacePath {
  readonly inputPath: string;
  readonly absolutePath: string;
  readonly realPath: string;
  readonly relativePath: string;
}

export interface WorkspaceDirectoryEntry {
  readonly path: string;
  readonly type: "directory" | "file";
  readonly sizeBytes: number;
  readonly nlink: number;
}

export type PatchTarget = ResolvedWorkspacePath;

export interface PatchPreimage extends PatchTarget {
  readonly bytes: Uint8Array;
  readonly sha256: `sha256:${string}`;
  readonly newline: "crlf" | "lf" | "none";
}

export class WorkspacePathResolutionError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "WorkspacePathResolutionError";
    this.code = code;
  }
}

export class WorkspacePathResolver {
  readonly #workspaceRoot: string;
  readonly #workspaceRootRealPath: string;
  readonly #rootIdentity: WorkspaceFileIdentity;
  readonly #cwd: string;
  readonly #cwdIdentity: WorkspaceFileIdentity;
  readonly #maxFileBytes: number;

  constructor(options: WorkspacePathResolverOptions) {
    assertPositiveSafeInteger(options.maxFileBytes, "maxFileBytes");
    this.#maxFileBytes = options.maxFileBytes;
    this.#workspaceRoot = path.resolve(options.workspaceRoot);
    this.#rootIdentity = identity(assertDirectoryNoSymlink(this.#workspaceRoot, "workspace_root_invalid"));
    this.#workspaceRootRealPath = realpathSync.native(this.#workspaceRoot);
    this.#cwd = options.cwd ? path.resolve(this.#workspaceRoot, options.cwd) : this.#workspaceRoot;
    if (!isInsideOrEqual(this.#cwd, this.#workspaceRoot)) {
      throw new WorkspacePathResolutionError("cwd_outside_workspace", "cwd must be inside the workspace root");
    }
    assertNoSymlinkComponents(this.#workspaceRoot, this.#cwd);
    this.#cwdIdentity = identity(assertDirectoryNoSymlink(this.#cwd, "cwd_invalid"));
    if (!isInsideOrEqual(realpathSync.native(this.#cwd), this.#workspaceRootRealPath)) {
      throw new WorkspacePathResolutionError("cwd_outside_workspace", "cwd must be inside the workspace root");
    }
  }

  resolve(inputPath: string, signal?: AbortSignal): ResolvedWorkspacePath {
    const resolved = this.#resolveAny(inputPath, signal);
    const stat = lstatSync(resolved.absolutePath, { bigint: true });
    assertRegularFile(stat, this.#maxFileBytes);
    return { ...resolved, ...identity(stat), sizeBytes: Number(stat.size), nlink: Number(stat.nlink) };
  }

  resolveDirectory(inputPath: string, signal?: AbortSignal): ResolvedWorkspaceDirectory {
    const resolved = this.#resolveAny(inputPath, signal);
    if (!lstatSync(resolved.absolutePath).isDirectory()) {
      throw new WorkspacePathResolutionError("not_directory", "path must point to a directory");
    }
    return resolved;
  }

  snapshotResolvedFile(inputPath: string, signal?: AbortSignal): ResolvedWorkspacePath {
    return this.resolve(inputPath, signal);
  }

  revalidateResolvedFile(snapshot: ResolvedWorkspacePath, signal?: AbortSignal): void {
    const current = this.resolve(snapshot.inputPath, signal);
    assertPathIdentity(current, snapshot);
    if (current.sizeBytes !== snapshot.sizeBytes || current.nlink !== snapshot.nlink) {
      throw new WorkspacePathResolutionError("file_metadata_changed", "file metadata changed");
    }
  }

  readResolvedFile(snapshot: ResolvedWorkspacePath, signal?: AbortSignal, maxBytes = this.#maxFileBytes): Uint8Array {
    this.revalidateResolvedFile(snapshot, signal);
    const { bytes, stat } = readBoundedWorkspaceFile(snapshot.absolutePath, Math.min(maxBytes, this.#maxFileBytes), signal);
    assertSameIdentity(identity(stat), snapshot);
    this.revalidateResolvedFile(snapshot, signal);
    return bytes;
  }

  snapshotResolvedDirectory(inputPath: string, signal?: AbortSignal): ResolvedWorkspaceDirectory {
    return this.resolveDirectory(inputPath, signal);
  }

  /**
   * Resolve a path that must not exist yet (create targets and move
   * destinations), while still rejecting absolute paths, symlink components
   * and paths that escape the workspace. Missing parent directories report
   * `not_found`; an existing target reports `target_exists`.
   */
  resolveAbsent(inputPath: string, signal?: AbortSignal): ResolvedAbsentWorkspacePath {
    signal?.throwIfAborted();
    assertSameIdentity(identity(assertDirectoryNoSymlink(this.#workspaceRoot, "workspace_root_invalid")), this.#rootIdentity);
    assertSameIdentity(identity(assertDirectoryNoSymlink(this.#cwd, "cwd_invalid")), this.#cwdIdentity);
    if (inputPath.length === 0 || inputPath.includes("\0")) {
      throw new WorkspacePathResolutionError("path_empty", "path must be non-empty and contain no NUL");
    }
    if (path.isAbsolute(inputPath)) throw new WorkspacePathResolutionError("absolute_path_not_allowed", "absolute paths are not allowed");
    const absolutePath = path.resolve(this.#cwd, inputPath);
    if (!isInsideOrEqual(absolutePath, this.#workspaceRoot)) {
      throw new WorkspacePathResolutionError("path_outside_workspace", "path escapes the workspace root");
    }
    const segments = path.relative(this.#workspaceRoot, absolutePath).split(path.sep).filter((segment) => segment !== "" && segment !== ".");
    if (segments.length === 0) throw new WorkspacePathResolutionError("target_exists", "target path already exists");
    let current = this.#workspaceRoot;
    for (let index = 0; index < segments.length; index++) {
      signal?.throwIfAborted();
      current = path.join(current, segments[index]!);
      let stat;
      try {
        stat = lstatSync(current);
      } catch (error) {
        if (isNotFound(error)) {
          if (index !== segments.length - 1) throw new WorkspacePathResolutionError("not_found", "parent directory does not exist", { cause: error });
          break;
        }
        throw error;
      }
      if (stat.isSymbolicLink()) throw new WorkspacePathResolutionError("symlink_not_allowed", "symlinks are not allowed in workspace paths");
      if (index === segments.length - 1) throw new WorkspacePathResolutionError("target_exists", "target path already exists");
      if (!stat.isDirectory()) throw new WorkspacePathResolutionError("not_directory", "parent path must be a directory");
    }
    let parentRealPath: string;
    try { parentRealPath = realpathSync.native(path.dirname(absolutePath)); } catch (error) {
      if (isNotFound(error)) throw new WorkspacePathResolutionError("not_found", "parent directory does not exist", { cause: error });
      throw error;
    }
    if (!isInsideOrEqual(parentRealPath, this.#workspaceRootRealPath)) {
      throw new WorkspacePathResolutionError("path_outside_workspace", "realpath escapes the workspace root");
    }
    const realPath = path.join(parentRealPath, path.basename(absolutePath));
    if (!isInsideOrEqual(realPath, this.#workspaceRootRealPath)) {
      throw new WorkspacePathResolutionError("path_outside_workspace", "realpath escapes the workspace root");
    }
    return { inputPath, absolutePath, realPath, relativePath: this.#relativeFromRealPath(realPath) };
  }

  revalidateResolvedDirectory(snapshot: ResolvedWorkspaceDirectory, signal?: AbortSignal): void {
    assertPathIdentity(this.resolveDirectory(snapshot.inputPath, signal), snapshot);
  }

  resolveForPatch(inputPath: string, signal?: AbortSignal): PatchTarget {
    return this.resolve(inputPath, signal);
  }

  snapshotPatchPreimage(inputPath: string, signal?: AbortSignal): PatchPreimage {
    return this.readPatchPreimage(this.resolveForPatch(inputPath, signal), signal);
  }

  readPatchPreimage(target: PatchTarget, signal?: AbortSignal): PatchPreimage {
    const bytes = this.readResolvedFile(target, signal);
    return { ...target, bytes, sha256: sha256(bytes), newline: detectNewline(bytes) };
  }

  revalidatePatchPreimage(preimage: PatchPreimage, signal?: AbortSignal): void {
    this.revalidatePatchTarget(preimage, signal);
  }

  revalidatePatchTarget(preimage: PatchTarget | PatchPreimage, signal?: AbortSignal): void {
    const current = this.resolve(preimage.inputPath, signal);
    assertPathIdentity(current, preimage);
    if ("sha256" in preimage) {
      const bytes = this.readResolvedFile(current, signal);
      if (sha256(bytes) !== preimage.sha256) {
        throw new WorkspacePathResolutionError("preimage_changed", "patch target preimage changed");
      }
    }
  }

  async listDirectory(inputPath: string, options: ResolveDirectoryOptions, signal?: AbortSignal): Promise<DirectoryListing> {
    assertNonNegativeSafeInteger(options.maxDepth, "maxDepth");
    assertPositiveSafeInteger(options.maxEntries, "maxEntries");
    assertPositiveSafeInteger(options.maxScanBytes, "maxScanBytes");
    const truncate = options.onLimit === "truncate";
    const root = this.resolveDirectory(inputPath, signal);
    const entries: WorkspaceDirectoryEntry[] = [];
    let scannedBytes = 0;
    let scannedNames = 0;
    let truncated = false;
    const visit = async (directoryPath: string, depth: number): Promise<void> => {
      signal?.throwIfAborted();
      if (depth > options.maxDepth || truncated) return;
      const relativeInput = path.relative(this.#cwd, directoryPath) || ".";
      const snapshot = this.resolveDirectory(relativeInput, signal);
      const directory = opendirSync(directoryPath, { bufferSize: 1 });
      try {
        let child;
        while ((child = directory.readSync()) !== null) {
          signal?.throwIfAborted();
          if (++scannedNames > options.maxEntries) {
            if (truncate) { truncated = true; break; }
            throw new WorkspacePathResolutionError("entry_limit_exceeded", "workspace entry limit exceeded");
          }
          scannedBytes += Buffer.byteLength(child.name);
          const childPath = path.join(directoryPath, child.name);
          const stat = lstatSync(childPath, { bigint: true });
          // A listing must not fail because the tree contains a link: pnpm and
          // monorepo workspaces are full of them. Skipping is the safe answer,
          // because following one could read or report outside the root.
          if (stat.isSymbolicLink()) continue;
          assertNoSymlinkComponents(this.#workspaceRoot, childPath, signal);
          const realPath = realpathSync.native(childPath);
          if (!isInsideOrEqual(realPath, this.#workspaceRootRealPath)) {
            throw new WorkspacePathResolutionError("path_outside_workspace", "realpath escapes the workspace root");
          }
          const type = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : null;
          if (!type) throw new WorkspacePathResolutionError("not_regular_file", "workspace entries must be regular files or directories");
          if (stat.size > BigInt(options.maxScanBytes - scannedBytes)) {
            if (truncate) { truncated = true; break; }
            throw new WorkspacePathResolutionError("scan_limit_exceeded", "workspace scan byte limit exceeded");
          }
          scannedBytes += Number(stat.size);
          entries.push({ path: this.#relativeFromRealPath(realPath), type, sizeBytes: Number(stat.size), nlink: Number(stat.nlink) });
          if (scannedNames % 32 === 0) {
            await yieldBatch();
            signal?.throwIfAborted();
          }
          if (type === "directory") await visit(childPath, depth + 1);
        }
        this.revalidateResolvedDirectory(snapshot, signal);
      } finally {
        directory.closeSync();
      }
    };
    await visit(root.absolutePath, 1);
    this.revalidateResolvedDirectory(root, signal);
    return { entries: entries.sort((left, right) => left.path.localeCompare(right.path)), truncated };
  }

  #resolveAny(inputPath: string, signal?: AbortSignal): ResolvedWorkspaceDirectory {
    signal?.throwIfAborted();
    assertSameIdentity(identity(assertDirectoryNoSymlink(this.#workspaceRoot, "workspace_root_invalid")), this.#rootIdentity);
    assertSameIdentity(identity(assertDirectoryNoSymlink(this.#cwd, "cwd_invalid")), this.#cwdIdentity);
    if (inputPath.length === 0 || inputPath.includes("\0")) {
      throw new WorkspacePathResolutionError("path_empty", "path must be non-empty and contain no NUL");
    }
    if (path.isAbsolute(inputPath)) throw new WorkspacePathResolutionError("absolute_path_not_allowed", "absolute paths are not allowed");
    const absolutePath = path.resolve(this.#cwd, inputPath);
    if (!isInsideOrEqual(absolutePath, this.#workspaceRoot)) {
      throw new WorkspacePathResolutionError("path_outside_workspace", "path escapes the workspace root");
    }
    assertNoSymlinkComponents(this.#workspaceRoot, absolutePath, signal);
    const realPath = realpathSync.native(absolutePath);
    if (!isInsideOrEqual(realPath, this.#workspaceRootRealPath)) {
      throw new WorkspacePathResolutionError("path_outside_workspace", "realpath escapes the workspace root");
    }
    return { inputPath, absolutePath, realPath, relativePath: this.#relativeFromRealPath(realPath), ...identity(lstatSync(absolutePath, { bigint: true })) };
  }

  #relativeFromRealPath(realPath: string): string {
    return path.relative(this.#workspaceRootRealPath, realPath).split(path.sep).join(path.posix.sep);
  }
}

export function readBoundedWorkspaceFile(filePath: string, maxBytes: number, signal?: AbortSignal): { readonly bytes: Buffer; readonly stat: BigIntStats } {
  assertPositiveSafeInteger(maxBytes, "maxBytes");
  signal?.throwIfAborted();
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(fd, { bigint: true });
    assertRegularFile(before, maxBytes);
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      signal?.throwIfAborted();
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
      const count = readSync(fd, chunk, 0, chunk.length, total);
      if (count === 0) break;
      total += count;
      if (total > maxBytes) throw new WorkspacePathResolutionError("file_too_large", "file exceeds the configured byte limit");
      chunks.push(chunk.subarray(0, count));
    }
    const after = fstatSync(fd, { bigint: true });
    assertRegularFile(after, maxBytes);
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || BigInt(total) !== after.size) {
      throw new WorkspacePathResolutionError("file_metadata_changed", "file metadata changed during bounded read");
    }
    assertSameIdentity(identity(after), identity(before));
    return { bytes: Buffer.concat(chunks, total), stat: after };
  } finally {
    closeSync(fd);
  }
}

function assertRegularFile(stat: BigIntStats, maxBytes: number): void {
  if (!stat.isFile()) throw new WorkspacePathResolutionError("not_regular_file", "path must point to a regular file");
  if (stat.nlink !== 1n) throw new WorkspacePathResolutionError("hard_link_not_allowed", "hard-linked files are not allowed");
  if (stat.ino === 0n) throw new WorkspacePathResolutionError("file_identity_unavailable", "stable file identity is required");
  if (stat.size > BigInt(maxBytes)) throw new WorkspacePathResolutionError("file_too_large", "file exceeds the configured byte limit");
}

function identity(stat: BigIntStats): WorkspaceFileIdentity {
  return { device: stat.dev.toString(), inode: stat.ino.toString(), mode: Number(stat.mode & 0o7777n), uid: stat.uid.toString(), gid: stat.gid.toString() };
}

function assertPathIdentity(current: ResolvedWorkspaceDirectory, snapshot: ResolvedWorkspaceDirectory): void {
  if (current.realPath !== snapshot.realPath || current.relativePath !== snapshot.relativePath) {
    throw new WorkspacePathResolutionError("path_changed", "workspace realpath changed");
  }
  assertSameIdentity(current, snapshot);
}

function assertSameIdentity(current: WorkspaceFileIdentity, expected: WorkspaceFileIdentity): void {
  // Node on Windows may report device 0 from a path stat while the handle stat
  // reports the volume serial. The inode (file index) is still authoritative.
  const deviceComparable = current.device !== "0" && expected.device !== "0";
  if ((deviceComparable && current.device !== expected.device) || current.inode !== expected.inode) {
    throw new WorkspacePathResolutionError("file_identity_changed", "workspace file identity changed");
  }
  if (current.mode !== expected.mode || current.uid !== expected.uid || current.gid !== expected.gid) {
    throw new WorkspacePathResolutionError("file_metadata_changed", "file metadata changed");
  }
}

function sha256(bytes: Uint8Array): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function detectNewline(bytes: Uint8Array): "crlf" | "lf" | "none" {
  let crlf = false;
  let lf = false;
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] === 13) {
      if (bytes[index + 1] !== 10) throw new WorkspacePathResolutionError("mixed_newlines_not_allowed", "mixed or bare CR newlines are not allowed");
      crlf = true;
      index++;
    } else if (bytes[index] === 10) lf = true;
  }
  if (crlf && lf) throw new WorkspacePathResolutionError("mixed_newlines_not_allowed", "mixed newlines are not allowed");
  return crlf ? "crlf" : lf ? "lf" : "none";
}

function assertNoSymlinkComponents(root: string, targetPath: string, signal?: AbortSignal): void {
  let current = root;
  for (const segment of path.relative(root, targetPath).split(path.sep)) {
    signal?.throwIfAborted();
    if (segment === "" || segment === ".") continue;
    current = path.join(current, segment);
    let link;
    try { link = lstatSync(current); } catch (error) {
      if (isNotFound(error)) throw new WorkspacePathResolutionError("not_found", "path does not exist", { cause: error });
      throw error;
    }
    if (link.isSymbolicLink()) throw new WorkspacePathResolutionError("symlink_not_allowed", "symlinks are not allowed in workspace paths");
  }
}

function assertDirectoryNoSymlink(directoryPath: string, code: string): BigIntStats {
  let stat;
  try { stat = lstatSync(directoryPath, { bigint: true }); } catch (error) {
    if (isNotFound(error)) throw new WorkspacePathResolutionError(code, "directory does not exist", { cause: error });
    throw error;
  }
  if (stat.isSymbolicLink()) throw new WorkspacePathResolutionError("symlink_not_allowed", "symlinks are not allowed in workspace paths");
  if (!stat.isDirectory()) throw new WorkspacePathResolutionError(code, "path must be a directory");
  return stat;
}

function isInsideOrEqual(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value >= Number.MAX_SAFE_INTEGER) throw new RangeError(`${label} must be a positive safe integer`);
}

function assertNonNegativeSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative safe integer`);
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
