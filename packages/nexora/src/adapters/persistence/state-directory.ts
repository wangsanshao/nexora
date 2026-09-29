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
  try {
    const link = lstatSync(statePath);
    if (link.isSymbolicLink()) {
      throw new Error("State directory must not be a symlink");
    }
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
    mkdirSync(statePath, { recursive: true, mode: 0o700 });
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

export function threadDirectoryPath(statePath: string, threadId: string): string {
  return path.join(statePath, "threads", encodeURIComponent(threadId));
}

export function threadJournalPath(statePath: string, threadId: string): string {
  return path.join(threadDirectoryPath(statePath, threadId), "journal.jsonl");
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

export function ensureThreadDirectory(statePath: string, threadId: string): string {
  const directory = threadDirectoryPath(statePath, threadId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const link = lstatSync(directory);
  if (link.isSymbolicLink()) {
    throw new Error("Thread directory must not be a symlink");
  }
  return directory;
}

export function deleteThreadDirectory(statePath: string, threadId: string): void {
  const directory = threadDirectoryPath(statePath, threadId);
  const link = safeLstat(directory);
  if (link?.isSymbolicLink()) {
    throw new Error("Thread directory must not be a symlink");
  }
  rmSync(directory, { recursive: true, force: true });
}

export function pruneThreadDirectories(statePath: string, maxThreads: number): readonly string[] {
  if (!Number.isSafeInteger(maxThreads) || maxThreads < 0) {
    throw new RangeError("maxThreads must be a non-negative safe integer");
  }
  const root = path.join(statePath, "threads");
  const rootStat = safeLstat(root);
  if (!rootStat) {
    return [];
  }
  if (rootStat.isSymbolicLink()) {
    throw new Error("Thread root must not be a symlink");
  }
  const directories = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const fullPath = path.join(root, entry.name);
      return { name: entry.name, fullPath, mtimeMs: statSync(fullPath).mtimeMs };
    })
    .filter(({ fullPath }) => !safeLstat(path.join(fullPath, ".nexora-lock")))
    .sort((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name));
  const deleted: string[] = [];
  for (const directory of directories.slice(0, Math.max(0, directories.length - maxThreads))) {
    rmSync(directory.fullPath, { recursive: true, force: true });
    deleted.push(decodeURIComponent(directory.name));
  }
  return deleted;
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
