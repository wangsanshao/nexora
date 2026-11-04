import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { syncDirectoryStrict } from "./durability-sync.js";
import { createWindowsStateAclHook } from "./windows-state-acl.js";
import path from "node:path";

export interface EnsureStateDirectoryResult {
  readonly path: string;
  readonly mode: number | null;
}

export interface StateDirectoryPlatformHooks {
  readonly platform?: NodeJS.Platform;
  ensureWindowsAcl?(path: string): void;
  readonly syncDirectory?: (directoryPath: string) => void;
}

export function ensureStateDirectory(
  statePath: string,
  hooks: StateDirectoryPlatformHooks = {},
): EnsureStateDirectoryResult {
  assertWindowsAclHook(hooks);
  if (safeLstat(statePath)?.isSymbolicLink()) {
    throw new Error("State directory must not be a symlink");
  }
  assertSafeStatePath(statePath);
  const missing: string[] = [];
  let current = path.resolve(statePath);
  while (!safeLstat(current)) {
    missing.push(current);
    current = path.dirname(current);
  }
  for (const directory of missing.reverse()) {
    mkdirSync(directory, { mode: 0o700 });
    assertNonSymlinkDirectory(directory, "State directory", hooks);
    syncDirectoryStrict(path.dirname(directory), hooks);
  }
  return assertStateDirectory(statePath, hooks);
}

export function assertStateDirectory(
  statePath: string,
  hooks: StateDirectoryPlatformHooks = {},
): EnsureStateDirectoryResult {
  assertNonSymlinkDirectory(statePath, "State directory", hooks);
  return {
    path: statePath,
    mode: (hooks.platform ?? process.platform) === "win32" ? null : statSync(statePath).mode & 0o777,
  };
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
    assertNonSymlinkDirectory(root, "Thread root", hooks);
    syncDirectoryStrict(statePath, hooks);
  }
  assertNonSymlinkDirectory(root, "Thread root", hooks);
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
  assertNonSymlinkDirectory(root, "Thread root", hooks);
  return root;
}

export function assertNonSymlinkDirectory(
  directoryPath: string,
  label: string,
  hooks: StateDirectoryPlatformHooks = {},
): void {
  const link = lstatSync(directoryPath);
  if (link.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink`);
  }
  assertSafeStatePath(directoryPath);
  if (!link.isDirectory()) {
    throw new Error(`${label} must be a directory`);
  }
  assertPrivateOwnership(directoryPath, link, hooks, label);
}

export function assertRegularFileIfExists(
  filePath: string,
  label: string,
  hooks: StateDirectoryPlatformHooks = {},
): void {
  const link = safeLstat(filePath);
  if (!link) {
    return;
  }
  if (link.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink`);
  }
  assertSafeStatePath(filePath);
  assertRegularFileMetadata(filePath, link, label, hooks);
}

export function assertRegularFileMetadata(
  filePath: string,
  stat: { isFile(): boolean; readonly nlink: number | bigint; readonly mode: number | bigint; readonly uid: number | bigint },
  label: string,
  hooks: StateDirectoryPlatformHooks = {},
): void {
  if (!stat.isFile() || Number(stat.nlink) !== 1) {
    throw new Error(`${label} must be a regular file with one link`);
  }
  assertPrivateOwnership(filePath, stat, hooks, label);
}

export function threadDirectoryPath(statePath: string, threadId: string): string {
  return path.join(threadsRootPath(statePath), encodeThreadDirectoryName(threadId));
}

export function threadJournalPath(statePath: string, threadId: string): string {
  return path.join(threadDirectoryPath(statePath, threadId), "journal.jsonl");
}

export function threadJournalManifestPath(statePath: string, threadId: string): string {
  return path.join(threadDirectoryPath(statePath, threadId), "journal.manifest.json");
}

export function threadJournalSegmentsDirectoryPath(statePath: string, threadId: string): string {
  return path.join(threadDirectoryPath(statePath, threadId), "journal-segments");
}

export function threadJournalSegmentPath(statePath: string, threadId: string, segmentId: string): string {
  return path.join(threadJournalSegmentsDirectoryPath(statePath, threadId), `${segmentId}.jsonl`);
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

export function threadDeletionMarkerPath(statePath: string, threadId: string): string {
  return path.join(threadDirectoryPath(statePath, threadId), ".nexora-deleting");
}

export function threadLockRepairEvidenceDirectoryPath(statePath: string, threadId: string): string {
  return path.join(threadDirectoryPath(statePath, threadId), ".nexora-lock-repair-evidence");
}

export function projectionDatabasePath(statePath: string): string {
  return path.join(statePath, "projection.sqlite");
}

export function projectionBackupDirectoryPath(statePath: string): string {
  return path.join(statePath, "projection-backups");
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
    assertNonSymlinkDirectory(directory, "Thread directory", hooks);
    syncDirectoryStrict(root, hooks);
  }
  assertNonSymlinkDirectory(directory, "Thread directory", hooks);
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
  assertNonSymlinkDirectory(directory, "Thread directory", hooks);
  rmSync(directory, { recursive: true, force: false });
  syncDirectoryStrict(root, hooks);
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
      assertNonSymlinkDirectory(fullPath, "Thread directory", hooks);
      return { name: entry.name, fullPath, mtimeMs: statSync(fullPath).mtimeMs };
    })
    .filter(({ fullPath }) => !safeLstat(path.join(fullPath, ".nexora-lock")))
    .sort((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name));
  const deleted: string[] = [];
  for (const directory of directories.slice(0, Math.max(0, directories.length - maxThreads))) {
    assertNonSymlinkDirectory(directory.fullPath, "Thread directory", hooks);
    rmSync(directory.fullPath, { recursive: true, force: false });
    syncDirectoryStrict(root, hooks);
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

function assertPrivateOwnership(
  targetPath: string,
  stat: { readonly mode?: number | bigint; readonly uid?: number | bigint },
  hooks: StateDirectoryPlatformHooks,
  label: string,
): void {
  assertWindowsAclHook(hooks);
  if ((hooks.platform ?? process.platform) === "win32") {
    const hook = resolveWindowsAclHook(hooks);
    if (!hook) {
      throw new Error("Windows state storage requires a verified private ACL hook");
    }
    hook(targetPath);
    return;
  }
  const mode = Number(stat.mode);
  const uid = Number(stat.uid);
  if (!Number.isFinite(mode) || !Number.isFinite(uid) || typeof process.getuid !== "function" || uid !== process.getuid() || (mode & 0o077) !== 0) {
    throw new Error(`${label} must be owned by and private to the current user`);
  }
}

function assertWindowsAclHook(hooks: StateDirectoryPlatformHooks): void {
  if ((hooks.platform ?? process.platform) === "win32" && resolveWindowsAclHook(hooks) === undefined) {
    throw new Error("Windows state storage requires a verified private ACL hook");
  }
}

let defaultWindowsAclHook: ((targetPath: string) => void) | undefined;

/**
 * Production Windows ACL enforcement is the default only for the real platform.
 * Tests that simulate `platform: "win32"` keep the fail-closed behaviour unless
 * they inject a hook.
 */
function resolveWindowsAclHook(
  hooks: StateDirectoryPlatformHooks,
): ((targetPath: string) => void) | undefined {
  if (typeof hooks.ensureWindowsAcl === "function") return hooks.ensureWindowsAcl;
  if (hooks.platform === undefined && process.platform === "win32") {
    defaultWindowsAclHook ??= createWindowsStateAclHook();
    return defaultWindowsAclHook;
  }
  return undefined;
}

export function assertSafeStatePath(targetPath: string): void {
  const resolved = path.resolve(targetPath);
  let current = path.parse(resolved).root;
  for (const segment of path.relative(current, resolved).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const entry = safeLstat(current);
    if (!entry) {
      return;
    }
    if (entry.isSymbolicLink()) {
      const expectedAlias = current === "/var" ? "/private/var" : current === "/tmp" ? "/private/tmp" : null;
      if (process.platform !== "darwin" || entry.uid !== 0 || !expectedAlias || realpathSync(current) !== expectedAlias || statSync(expectedAlias).uid !== 0) {
        throw new Error("State path ancestors must not contain symlinks");
      }
    }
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
