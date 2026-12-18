import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { assertNonSymlinkDirectory, assertRegularFileIfExists, ensureStateDirectory, type StateDirectoryPlatformHooks } from "./state-directory.js";
import { syncDirectoryIfSupported } from "./durability-sync.js";
import {
  ThreadLockHeldError,
  ThreadOwnershipLostError,
  type ThreadLockAcquireRequest,
  type ThreadLockHandle,
  type ThreadLockManager,
  type ThreadLockOwnerRecord,
  type ThreadLockRepairRequest,
  type ThreadLockRepairResult,
} from "../../ports/thread-lock.js";

const lockDirectoryName = ".nexora-lock";
const ownerFileName = "owner.json";
const generationFileName = ".nexora-fencing-generation.json";
const repairEvidenceDirectoryName = ".nexora-lock-repair-evidence";

export class DirectoryThreadLockManager implements ThreadLockManager {
  constructor(readonly stateDirectoryHooks: StateDirectoryPlatformHooks = {}) {}

  acquire(request: ThreadLockAcquireRequest, signal?: AbortSignal): ThreadLockHandle {
    signal?.throwIfAborted();
    try {
      ensureStateDirectory(request.threadDirectory, this.stateDirectoryHooks);
    } catch (error) {
      throw new ThreadOwnershipLostError("Thread directory is missing or unsafe", { cause: error });
    }
    assertThreadDirectorySafe(request.threadDirectory, this.stateDirectoryHooks);
    const lockDirectory = lockDirectoryPath(request.threadDirectory);
    const existingLock = safeLstat(lockDirectory);
    if (existingLock?.isSymbolicLink()) {
      throw new ThreadOwnershipLostError("Thread lock directory must not be a symlink");
    }
    try {
      mkdirSync(lockDirectory, { recursive: false, mode: 0o700 });
    } catch (error) {
      if (isErrorCode(error, "EEXIST")) {
        throw new ThreadLockHeldError(`Thread lock is already held: ${request.threadId}`, { cause: error });
      }
      throw error;
    }
    try {
      assertLockDirectorySafe(lockDirectory, this.stateDirectoryHooks);
      let directorySyncSupported = syncDirectoryIfSupported(request.threadDirectory, this.stateDirectoryHooks);
      const generation = readGeneration(request.threadDirectory, this.stateDirectoryHooks) + 1;
      if (!Number.isSafeInteger(generation)) {
        throw new ThreadOwnershipLostError("Thread fencing generation exhausted");
      }
      directorySyncSupported =
        writeAtomicJson(generationPath(request.threadDirectory), { schemaVersion: 1, generation }, this.stateDirectoryHooks) &&
        directorySyncSupported;
      const owner: ThreadLockOwnerRecord = {
        schemaVersion: 1,
        threadId: request.threadId,
        ownerToken: randomUUID(),
        ownerLabel: request.ownerLabel,
        generation,
        pid: process.pid,
        acquiredAt: new Date().toISOString(),
      };
      directorySyncSupported = writeAtomicJson(ownerPath(lockDirectory), owner, this.stateDirectoryHooks) && directorySyncSupported;
      return new DirectoryThreadLockHandle(request.threadDirectory, owner, directorySyncSupported, this.stateDirectoryHooks);
    } catch (error) {
      rmSync(lockDirectory, { recursive: true, force: true });
      throw error;
    }
  }

  repairAfterConfirmedStop(
    request: ThreadLockRepairRequest,
    signal?: AbortSignal,
  ): ThreadLockRepairResult {
    signal?.throwIfAborted();
    assertThreadDirectorySafe(request.threadDirectory, this.stateDirectoryHooks);
    const lockDirectory = lockDirectoryPath(request.threadDirectory);
    if (!existsSync(lockDirectory)) {
      throw new ThreadOwnershipLostError("Thread lock repair requires an existing lock directory");
    }
    assertLockDirectorySafe(lockDirectory, this.stateDirectoryHooks);
    if (request.evidence.kind === "recorded-owner-stopped") {
      const owner = readOwner(lockDirectory, this.stateDirectoryHooks);
      if (owner.pid !== request.evidence.confirmedStoppedPid) {
        throw new ThreadOwnershipLostError("Repair evidence does not match the lock owner pid");
      }
      if (processMayBeAlive(owner.pid)) {
        throw new ThreadLockHeldError("Cannot repair a lock whose owner process may still be alive");
      }
    } else {
      throw new ThreadOwnershipLostError("Incomplete acquisition repair has no reliable stopped-owner evidence and is disabled");
    }
    const evidenceDirectory = path.join(request.threadDirectory, repairEvidenceDirectoryName);
    ensureStateDirectory(evidenceDirectory, this.stateDirectoryHooks);
    assertNonSymlinkDirectory(evidenceDirectory, "Thread lock repair evidence directory", this.stateDirectoryHooks);
    const archivedLockPath = path.join(evidenceDirectory, `${Date.now()}-${randomUUID()}`);
    renameSync(lockDirectory, archivedLockPath);
    writeAtomicJson(path.join(archivedLockPath, "repair-evidence.json"), request.evidence, this.stateDirectoryHooks);
    syncDirectoryIfSupported(request.threadDirectory, this.stateDirectoryHooks);
    syncDirectoryIfSupported(evidenceDirectory, this.stateDirectoryHooks);
    return { archivedLockPath };
  }
}

export interface ThreadLockOwnerInspection {
  readonly pid: number;
  readonly ownerLabel: string;
  readonly acquiredAt: string;
}

/**
 * Read-only inspection of a thread lock's owner record; returns `null` when no
 * lock directory exists. The `thread repair` CLI command uses this to prove the
 * owner process is gone before breaking a residual lock: the caller must still
 * check liveness and pass the recorded pid to `repairAfterConfirmedStop`, which
 * re-validates ownership before renaming anything.
 */
export function inspectThreadLockOwner(
  threadDirectory: string,
  hooks: StateDirectoryPlatformHooks = {},
): ThreadLockOwnerInspection | null {
  assertThreadDirectorySafe(threadDirectory, hooks);
  const lockDirectory = lockDirectoryPath(threadDirectory);
  if (!existsSync(lockDirectory)) {
    return null;
  }
  assertLockDirectorySafe(lockDirectory, hooks);
  const owner = readOwner(lockDirectory, hooks);
  return { pid: owner.pid, ownerLabel: owner.ownerLabel, acquiredAt: owner.acquiredAt };
}

class DirectoryThreadLockHandle implements ThreadLockHandle {
  constructor(
    readonly threadDirectory: string,
    readonly owner: ThreadLockOwnerRecord,
    readonly directorySyncSupported: boolean,
    readonly stateDirectoryHooks: StateDirectoryPlatformHooks,
  ) {}

  assertOwned(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    assertThreadDirectorySafe(this.threadDirectory, this.stateDirectoryHooks);
    assertLockDirectorySafe(lockDirectoryPath(this.threadDirectory), this.stateDirectoryHooks);
    const currentOwner = readOwner(lockDirectoryPath(this.threadDirectory), this.stateDirectoryHooks);
    const generation = readGeneration(this.threadDirectory, this.stateDirectoryHooks);
    if (
      currentOwner.threadId !== this.owner.threadId ||
      currentOwner.ownerToken !== this.owner.ownerToken ||
      currentOwner.generation !== this.owner.generation ||
      generation !== this.owner.generation
    ) {
      throw new ThreadOwnershipLostError();
    }
  }

  withMutation<T>(operation: () => T | PromiseLike<T>, signal?: AbortSignal): T | PromiseLike<T> {
    this.assertOwned(signal);
    try {
      const result = operation();
      if (isPromiseLike(result)) {
        return Promise.resolve(result).then((value) => {
          this.assertOwned(signal);
          return value;
        });
      }
      this.assertOwned(signal);
      return result;
    } catch (error) {
      throw error;
    }
  }

  release(signal?: AbortSignal): void {
    this.assertOwned(signal);
    rmSync(lockDirectoryPath(this.threadDirectory), { recursive: true, force: false });
    syncDirectoryIfSupported(this.threadDirectory, this.stateDirectoryHooks);
  }
}

function lockDirectoryPath(threadDirectory: string): string {
  return path.join(threadDirectory, lockDirectoryName);
}

function ownerPath(lockDirectory: string): string {
  return path.join(lockDirectory, ownerFileName);
}

function generationPath(threadDirectory: string): string {
  return path.join(threadDirectory, generationFileName);
}

function readGeneration(threadDirectory: string, hooks: StateDirectoryPlatformHooks): number {
  const filePath = generationPath(threadDirectory);
  try {
    assertRegularFileIfExists(filePath, "Thread fencing generation file", hooks);
    if (!existsSync(filePath)) {
      return 0;
    }
    const value = JSON.parse(readFileSync(filePath, "utf8")) as { readonly schemaVersion?: unknown; readonly generation?: unknown };
    const generation = value.generation;
    if (value.schemaVersion !== 1 || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
      throw new Error("Invalid fencing generation file");
    }
    return generation;
  } catch (error) {
    throw new ThreadOwnershipLostError("Thread fencing generation file is missing or invalid", { cause: error });
  }
}

function readOwner(lockDirectory: string, hooks: StateDirectoryPlatformHooks): ThreadLockOwnerRecord {
  try {
    assertRegularFileIfExists(ownerPath(lockDirectory), "Thread lock owner file", hooks);
    const value = JSON.parse(readFileSync(ownerPath(lockDirectory), "utf8")) as ThreadLockOwnerRecord;
    if (
      value.schemaVersion !== 1 ||
      typeof value.threadId !== "string" || value.threadId.length === 0 ||
      typeof value.ownerToken !== "string" || value.ownerToken.length === 0 ||
      typeof value.ownerLabel !== "string" ||
      !Number.isSafeInteger(value.generation) || value.generation < 1 ||
      !Number.isSafeInteger(value.pid) || value.pid < 1 ||
      typeof value.acquiredAt !== "string" || !Number.isFinite(Date.parse(value.acquiredAt))
    ) {
      throw new Error("Invalid owner record");
    }
    return value;
  } catch (error) {
    throw new ThreadOwnershipLostError("Thread lock owner record is missing or invalid", { cause: error });
  }
}

function writeAtomicJson(filePath: string, value: unknown, hooks: StateDirectoryPlatformHooks): boolean {
  assertRegularFileIfExists(filePath, "Thread lock metadata file", hooks);
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  assertRegularFileIfExists(tempPath, "Thread lock temporary metadata file", hooks);
  const fileSyncSupported = syncFileIfSupported(tempPath);
  renameSync(tempPath, filePath);
  return syncDirectoryIfSupported(path.dirname(filePath), hooks) && fileSyncSupported;
}

function syncFileIfSupported(filePath: string): boolean {
  const fd = openSync(filePath, "r");
  try {
    fsyncSync(fd);
    return true;
  } catch (error) {
    if (isUnsupportedSyncError(error)) {
      return false;
    }
    throw error;
  } finally {
    closeSync(fd);
  }
}

function assertThreadDirectorySafe(threadDirectory: string, hooks: StateDirectoryPlatformHooks): void {
  try {
    assertNonSymlinkDirectory(threadDirectory, "Thread directory", hooks);
  } catch (error) {
    throw new ThreadOwnershipLostError("Thread directory is missing or unsafe", { cause: error });
  }
}

function assertLockDirectorySafe(lockDirectory: string, hooks: StateDirectoryPlatformHooks): void {
  try {
    assertNonSymlinkDirectory(lockDirectory, "Thread lock directory", hooks);
  } catch (error) {
    throw new ThreadOwnershipLostError("Thread lock directory is missing or unsafe", { cause: error });
  }
}

function safeLstat(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return typeof value === "object" && value !== null && "then" in value;
}

function isUnsupportedSyncError(error: unknown): boolean {
  return process.platform === "win32" && (isErrorCode(error, "EPERM") || isErrorCode(error, "EINVAL"));
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function processMayBeAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrorCode(error, "ESRCH");
  }
}
