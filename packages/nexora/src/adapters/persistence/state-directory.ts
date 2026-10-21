import { lstatSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

export interface EnsureStateDirectoryResult {
  readonly path: string;
  readonly mode: number | null;
}

export interface StateDirectoryPlatformHooks {
  readonly platform?: NodeJS.Platform;
  ensureWindowsAcl?(path: string): void;
}

export function ensureStateDirectory(
  statePath: string,
  hooks: StateDirectoryPlatformHooks = {},
): EnsureStateDirectoryResult {
  const existing = safeLstat(statePath);
  if (!existing) {
    mkdirSync(statePath, { recursive: true, mode: 0o700 });
  }
  return assertStateDirectory(statePath, hooks);
}

export function assertStateDirectory(
  statePath: string,
  hooks: StateDirectoryPlatformHooks = {},
): EnsureStateDirectoryResult {
  const link = lstatSync(statePath);
  if (link.isSymbolicLink()) {
    throw new Error("State directory must not be a symlink");
  }
  const stat = statSync(statePath);
  if (!stat.isDirectory()) {
    throw new Error("State path must be a directory");
  }
  const platform = hooks.platform ?? process.platform;
  if (platform === "win32") {
    hooks.ensureWindowsAcl?.(statePath);
    return { path: statePath, mode: null };
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error("State directory must be private to the current user");
  }
  return { path: statePath, mode: stat.mode & 0o777 };
}

export function threadsRootPath(statePath: string): string {
  return path.join(statePath, "threads");
}

export function ensureThreadsRootDirectory(
  statePath: string,
  hooks: StateDirectoryPlatformHooks = {},
): string {
  assertStateDirectory(statePath, hooks);
  const root = threadsRootPath(statePath);
  const existing = safeLstat(root);
  if (!existing) {
    mkdirSync(root, { mode: 0o700 });
  }
  assertNonSymlinkDirectory(root, "Thread root");
  assertPrivateDirectoryMode(root, hooks, "Thread root");
  return root;
}

export function assertThreadsRootDirectory(
  statePath: string,
  hooks: StateDirectoryPlatformHooks = {},
): string | null {
  assertStateDirectory(statePath, hooks);
  const root = threadsRootPath(statePath);
  const existing = safeLstat(root);
  if (!existing) {
    return null;
  }
  assertNonSymlinkDirectory(root, "Thread root");
  assertPrivateDirectoryMode(root, hooks, "Thread root");
  return root;
}

export function assertNonSymlinkDirectory(directoryPath: string, label: string): void {
  const link = lstatSync(directoryPath);
  if (link.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink`);
  }
  const stat = statSync(directoryPath);
  if (!stat.isDirectory()) {
    throw new Error(`${label} must be a directory`);
  }
}

export function assertRegularFileIfExists(filePath: string, label: string): void {
  const link = safeLstat(filePath);
  if (!link) {
    return;
  }
  if (link.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink`);
  }
  if (!link.isFile()) {
    throw new Error(`${label} must be a regular file`);
  }
}

export function threadDirectoryPath(statePath: string, threadId: string): string {
  return path.join(threadsRootPath(statePath), encodeThreadDirectoryName(threadId));
}

export function threadJournalPath(statePath: string, threadId: string): string {
  return path.join(threadDirectoryPath(statePath, threadId), "journal.jsonl");
}

export function threadArtifactDirectoryPath(statePath: string, threadId: string): string {
  return path.join(threadDirectoryPath(statePath, threadId), "artifacts");
}

export function threadArtifactPath(statePath: string, threadId: string, hash: string): string {
  const hex = artifactHashHex(hash);
  return path.join(threadArtifactDirectoryPath(statePath, threadId), "sha256", hex.slice(0, 2), `${hex}.bin`);
}

export function threadLockDirectoryPath(statePath: string, threadId: string): string {
  return path.join(threadDirectoryPath(statePath, threadId), ".nexora-lock");
}

export function threadFencingGenerationPath(statePath: string, threadId: string): string {
  return path.join(threadDirectoryPath(statePath, threadId), ".nexora-fencing-generation.json");
}

export function threadLockRepairEvidenceDirectoryPath(statePath: string, threadId: string): string {
  return path.join(threadDirectoryPath(statePath, threadId), ".nexora-lock-repair-evidence");
}

export function ensureThreadDirectory(
  statePath: string,
  threadId: string,
  hooks: StateDirectoryPlatformHooks = {},
): string {
  const root = ensureThreadsRootDirectory(statePath, hooks);
  const directory = path.join(root, encodeThreadDirectoryName(threadId));
  const existing = safeLstat(directory);
  if (!existing) {
    mkdirSync(directory, { mode: 0o700 });
  }
  assertNonSymlinkDirectory(directory, "Thread directory");
  assertPrivateDirectoryMode(directory, hooks, "Thread directory");
  return directory;
}

export function deleteThreadDirectory(
  statePath: string,
  threadId: string,
  hooks: StateDirectoryPlatformHooks = {},
): void {
  const root = assertThreadsRootDirectory(statePath, hooks);
  if (!root) {
    return;
  }
  const directory = path.join(root, encodeThreadDirectoryName(threadId));
  const link = safeLstat(directory);
  if (!link) {
    return;
  }
  if (link.isSymbolicLink()) {
    throw new Error("Thread directory must not be a symlink");
  }
  if (!link.isDirectory()) {
    throw new Error("Thread directory must be a directory");
  }
  rmSync(directory, { recursive: true, force: false });
}

export function pruneThreadDirectories(
  statePath: string,
  maxThreads: number,
  hooks: StateDirectoryPlatformHooks = {},
): readonly string[] {
  if (!Number.isSafeInteger(maxThreads) || maxThreads < 0) {
    throw new RangeError("maxThreads must be a non-negative safe integer");
  }
  const root = assertThreadsRootDirectory(statePath, hooks);
  if (!root) {
    return [];
  }
  const directories = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const fullPath = path.join(root, entry.name);
      assertNonSymlinkDirectory(fullPath, "Thread directory");
      return { name: entry.name, fullPath, mtimeMs: statSync(fullPath).mtimeMs };
    })
    .filter(({ fullPath }) => !safeLstat(path.join(fullPath, ".nexora-lock")))
    .sort((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name));
  const deleted: string[] = [];
  for (const directory of directories.slice(0, Math.max(0, directories.length - maxThreads))) {
    assertNonSymlinkDirectory(directory.fullPath, "Thread directory");
    rmSync(directory.fullPath, { recursive: true, force: false });
    deleted.push(decodeThreadDirectoryName(directory.name));
  }
  return deleted;
}

function encodeThreadDirectoryName(threadId: string): string {
  const encoded = encodeURIComponent(threadId);
  if (encoded === "." || encoded === ".." || encoded.length === 0 || encoded.includes(path.sep)) {
    throw new Error("Thread ID cannot be represented as a safe directory name");
  }
  return encoded;
}

function decodeThreadDirectoryName(directoryName: string): string {
  const decoded = decodeURIComponent(directoryName);
  if (encodeThreadDirectoryName(decoded) !== directoryName) {
    throw new Error("Thread directory name is not canonical");
  }
  return decoded;
}

function assertPrivateDirectoryMode(
  directoryPath: string,
  hooks: StateDirectoryPlatformHooks,
  label: string,
): void {
  const platform = hooks.platform ?? process.platform;
  if (platform === "win32") {
    return;
  }
  const stat = statSync(directoryPath);
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`${label} must be private to the current user`);
  }
}

function artifactHashHex(hash: string): string {
  const hex = hash.startsWith("sha256:") ? hash.slice("sha256:".length) : hash;
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error("Artifact hash must be a sha256 hex digest");
  }
  return hex;
}

function safeLstat(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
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
