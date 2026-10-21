import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export interface WorkspacePathResolverOptions {
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly maxFileBytes: number;
}

export interface ResolveDirectoryOptions {
  readonly maxDepth: number;
  readonly maxEntries: number;
  readonly maxScanBytes: number;
}

export interface ResolvedWorkspacePath {
  readonly inputPath: string;
  readonly absolutePath: string;
  readonly realPath: string;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly nlink: number;
}

export interface ResolvedWorkspaceDirectory {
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

export interface PatchTarget {
  readonly inputPath: string;
  readonly absolutePath: string;
  readonly realPath: string;
  readonly relativePath: string;
}

export interface PatchPreimage extends PatchTarget {
  readonly bytes: Uint8Array;
  readonly sha256: `sha256:${string}`;
  readonly sizeBytes: number;
  readonly device: string;
  readonly inode: string;
  readonly mode: number;
  readonly uid: string;
  readonly gid: string;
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
  readonly #cwd: string;
  readonly #cwdRealPath: string;
  readonly #maxFileBytes: number;

  constructor(options: WorkspacePathResolverOptions) {
    assertPositiveSafeInteger(options.maxFileBytes, "maxFileBytes");
    this.#maxFileBytes = options.maxFileBytes;
    this.#workspaceRoot = path.resolve(options.workspaceRoot);
    assertDirectoryNoSymlink(this.#workspaceRoot, "workspace_root_invalid");
    this.#workspaceRootRealPath = realpathSync.native(this.#workspaceRoot);
    const cwd = options.cwd ? path.resolve(this.#workspaceRoot, options.cwd) : this.#workspaceRoot;
    this.#cwd = cwd;
    assertDirectoryNoSymlink(this.#cwd, "cwd_invalid");
    this.#cwdRealPath = realpathSync.native(this.#cwd);
    if (!isInsideOrEqual(this.#cwdRealPath, this.#workspaceRootRealPath)) {
      throw new WorkspacePathResolutionError("cwd_outside_workspace", "cwd must be inside the workspace root");
    }
  }

  resolve(inputPath: string, signal?: AbortSignal): ResolvedWorkspacePath {
    const resolved = this.#resolveAny(inputPath, signal);
    const stat = statSync(resolved.absolutePath);
    if (!stat.isFile()) {
      throw new WorkspacePathResolutionError("not_regular_file", "path must point to a regular file");
    }
    if (stat.nlink > 1) {
      throw new WorkspacePathResolutionError("hard_link_not_allowed", "hard-linked files are not allowed");
    }
    if (stat.size > this.#maxFileBytes) {
      throw new WorkspacePathResolutionError("file_too_large", "file exceeds the configured byte limit");
    }
    return { ...resolved, sizeBytes: stat.size, nlink: stat.nlink };
  }

  resolveDirectory(inputPath: string, signal?: AbortSignal): ResolvedWorkspaceDirectory {
    const resolved = this.#resolveAny(inputPath, signal);
    const stat = statSync(resolved.absolutePath);
    if (!stat.isDirectory()) {
      throw new WorkspacePathResolutionError("not_directory", "path must point to a directory");
    }
    return resolved;
  }

  snapshotResolvedFile(inputPath: string, signal?: AbortSignal): ResolvedWorkspacePath {
    return this.resolve(inputPath, signal);
  }

  revalidateResolvedFile(snapshot: ResolvedWorkspacePath, signal?: AbortSignal): void {
    const current = this.resolve(snapshot.inputPath, signal);
    if (current.realPath !== snapshot.realPath || current.relativePath !== snapshot.relativePath) {
      throw new WorkspacePathResolutionError("path_changed", "file realpath changed");
    }
    if (current.sizeBytes !== snapshot.sizeBytes || current.nlink !== snapshot.nlink) {
      throw new WorkspacePathResolutionError("file_metadata_changed", "file metadata changed");
    }
  }

  snapshotResolvedDirectory(inputPath: string, signal?: AbortSignal): ResolvedWorkspaceDirectory {
    return this.resolveDirectory(inputPath, signal);
  }

  revalidateResolvedDirectory(snapshot: ResolvedWorkspaceDirectory, signal?: AbortSignal): void {
    const current = this.resolveDirectory(snapshot.inputPath, signal);
    if (current.realPath !== snapshot.realPath || current.relativePath !== snapshot.relativePath) {
      throw new WorkspacePathResolutionError("path_changed", "directory realpath changed");
    }
  }

  resolveForPatch(inputPath: string, signal?: AbortSignal): PatchTarget {
    const resolved = this.#resolveAny(inputPath, signal);
    const stat = statSync(resolved.absolutePath);
    if (!stat.isFile()) {
      throw new WorkspacePathResolutionError("not_regular_file", "path must point to a regular file");
    }
    if (stat.nlink > 1) {
      throw new WorkspacePathResolutionError("hard_link_not_allowed", "hard-linked files are not allowed");
    }
    if (stat.size > this.#maxFileBytes) {
      throw new WorkspacePathResolutionError("file_too_large", "file exceeds the configured byte limit");
    }
    return resolved;
  }

  snapshotPatchPreimage(inputPath: string, signal?: AbortSignal): PatchPreimage {
    return this.readPatchPreimage(this.resolveForPatch(inputPath, signal), signal);
  }

  readPatchPreimage(target: PatchTarget, signal?: AbortSignal): PatchPreimage {
    signal?.throwIfAborted();
    this.revalidatePatchTarget(target, signal);
    const stat = statSync(target.absolutePath, { bigint: true });
    const bytes = readFileSync(target.absolutePath);
    return {
      ...target,
      bytes,
      sha256: sha256(bytes),
      sizeBytes: Number(stat.size),
      device: stat.dev.toString(),
      inode: stat.ino.toString(),
      mode: Number(stat.mode & BigInt(0o7777)),
      uid: stat.uid.toString(),
      gid: stat.gid.toString(),
      newline: detectNewline(bytes),
    };
  }

  revalidatePatchPreimage(preimage: PatchPreimage, signal?: AbortSignal): void {
    this.revalidatePatchTarget(preimage, signal);
  }

  revalidatePatchTarget(preimage: PatchTarget | PatchPreimage, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    assertNoSymlinkComponents(this.#workspaceRoot, preimage.absolutePath, signal);
    const realPath = realpathSync.native(preimage.absolutePath);
    if (realPath !== preimage.realPath || !isInsideOrEqual(realPath, this.#workspaceRootRealPath)) {
      throw new WorkspacePathResolutionError("path_changed", "patch target realpath changed");
    }
    const stat = statSync(preimage.absolutePath, { bigint: true });
    if (!stat.isFile()) {
      throw new WorkspacePathResolutionError("not_regular_file", "path must point to a regular file");
    }
    if (stat.nlink > 1) {
      throw new WorkspacePathResolutionError("hard_link_not_allowed", "hard-linked files are not allowed");
    }
    if ("sha256" in preimage) {
      if (stat.dev.toString() !== preimage.device || stat.ino.toString() !== preimage.inode) {
        throw new WorkspacePathResolutionError("file_identity_changed", "patch target identity changed");
      }
      const bytes = readFileSync(preimage.absolutePath);
      if (sha256(bytes) !== preimage.sha256) {
        throw new WorkspacePathResolutionError("preimage_changed", "patch target preimage changed");
      }
    }
  }

  listDirectory(inputPath: string, options: ResolveDirectoryOptions, signal?: AbortSignal): readonly WorkspaceDirectoryEntry[] {
    assertNonNegativeSafeInteger(options.maxDepth, "maxDepth");
    assertPositiveSafeInteger(options.maxEntries, "maxEntries");
    assertPositiveSafeInteger(options.maxScanBytes, "maxScanBytes");
    const root = this.resolveDirectory(inputPath, signal);
    const entries: WorkspaceDirectoryEntry[] = [];
    let scannedBytes = 0;
    const visit = (directory: ResolvedWorkspaceDirectory, depth: number) => {
      signal?.throwIfAborted();
      if (depth > options.maxDepth) {
        return;
      }
      const children = readdirSync(directory.absolutePath, { withFileTypes: true })
        .map((entry) => path.join(directory.absolutePath, entry.name))
        .sort((left, right) => this.#relativeFromAbsolute(left).localeCompare(this.#relativeFromAbsolute(right)));
      for (const childPath of children) {
        signal?.throwIfAborted();
        assertNoSymlinkComponents(this.#workspaceRoot, childPath, signal);
        const realPath = realpathSync.native(childPath);
        if (!isInsideOrEqual(realPath, this.#workspaceRootRealPath)) {
          throw new WorkspacePathResolutionError("path_outside_workspace", "realpath escapes the workspace root");
        }
        const stat = statSync(childPath);
        const type = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : null;
        if (!type) {
          throw new WorkspacePathResolutionError("not_regular_file", "workspace entries must be regular files or directories");
        }
        scannedBytes += stat.size;
        if (scannedBytes > options.maxScanBytes) {
          throw new WorkspacePathResolutionError("scan_limit_exceeded", "workspace scan byte limit exceeded");
        }
        entries.push({ path: this.#relativeFromRealPath(realPath), type, sizeBytes: stat.size, nlink: stat.nlink });
        if (entries.length > options.maxEntries) {
          throw new WorkspacePathResolutionError("entry_limit_exceeded", "workspace entry limit exceeded");
        }
        if (type === "directory") {
          visit({ inputPath, absolutePath: childPath, realPath, relativePath: this.#relativeFromRealPath(realPath) }, depth + 1);
        }
      }
    };
    visit(root, 1);
    return entries.sort((left, right) => left.path.localeCompare(right.path));
  }

  #resolveAny(inputPath: string, signal?: AbortSignal): ResolvedWorkspaceDirectory {
    signal?.throwIfAborted();
    if (inputPath.length === 0) {
      throw new WorkspacePathResolutionError("path_empty", "path must not be empty");
    }
    if (path.isAbsolute(inputPath)) {
      throw new WorkspacePathResolutionError("absolute_path_not_allowed", "absolute paths are not allowed");
    }
    const absolutePath = path.resolve(this.#cwd, inputPath);
    if (!isInsideOrEqual(absolutePath, this.#workspaceRoot)) {
      throw new WorkspacePathResolutionError("path_outside_workspace", "path escapes the workspace root");
    }
    assertNoSymlinkComponents(this.#workspaceRoot, absolutePath, signal);
    const realPath = realpathSync.native(absolutePath);
    signal?.throwIfAborted();
    if (!isInsideOrEqual(realPath, this.#workspaceRootRealPath)) {
      throw new WorkspacePathResolutionError("path_outside_workspace", "realpath escapes the workspace root");
    }
    return { inputPath, absolutePath, realPath, relativePath: this.#relativeFromRealPath(realPath) };
  }

  #relativeFromAbsolute(absolutePath: string): string {
    return path.relative(this.#workspaceRoot, absolutePath).split(path.sep).join(path.posix.sep);
  }

  #relativeFromRealPath(realPath: string): string {
    return path.relative(this.#workspaceRootRealPath, realPath).split(path.sep).join(path.posix.sep);
  }
}

function sha256(bytes: Uint8Array): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function detectNewline(bytes: Uint8Array): "crlf" | "lf" | "none" {
  const text = Buffer.from(bytes).toString("utf8");
  const hasCrlf = text.includes("\r\n");
  const hasBareLf = /(^|[^\r])\n/.test(text);
  const hasBareCr = /\r(?!\n)/.test(text);
  if ((hasCrlf && (hasBareLf || hasBareCr)) || (hasBareLf && hasBareCr)) {
    throw new WorkspacePathResolutionError("mixed_newlines_not_allowed", "mixed newlines are not allowed");
  }
  if (hasCrlf) {
    return "crlf";
  }
  if (hasBareLf) {
    return "lf";
  }
  return "none";
}

function assertNoSymlinkComponents(root: string, targetPath: string, signal?: AbortSignal): void {
  const relative = path.relative(root, targetPath);
  if (relative.length === 0) {
    return;
  }
  let current = root;
  for (const segment of relative.split(path.sep)) {
    signal?.throwIfAborted();
    if (segment === "" || segment === ".") {
      continue;
    }
    current = path.join(current, segment);
    let link;
    try {
      link = lstatSync(current);
    } catch (error) {
      if (isNotFound(error)) {
        throw new WorkspacePathResolutionError("not_found", "path does not exist", { cause: error });
      }
      throw error;
    }
    if (link.isSymbolicLink()) {
      throw new WorkspacePathResolutionError("symlink_not_allowed", "symlinks are not allowed in workspace paths");
    }
  }
}

function assertDirectoryNoSymlink(directoryPath: string, code: string): void {
  let link;
  try {
    link = lstatSync(directoryPath);
  } catch (error) {
    if (isNotFound(error)) {
      throw new WorkspacePathResolutionError(code, "directory does not exist", { cause: error });
    }
    throw error;
  }
  if (link.isSymbolicLink()) {
    throw new WorkspacePathResolutionError("symlink_not_allowed", "directory must not be a symlink");
  }
  const stat = statSync(directoryPath);
  if (!stat.isDirectory()) {
    throw new WorkspacePathResolutionError(code, "path must be a directory");
  }
}

function isInsideOrEqual(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
}

function assertNonNegativeSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
