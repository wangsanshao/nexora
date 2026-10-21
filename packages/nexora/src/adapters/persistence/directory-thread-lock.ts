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

import { assertNonSymlinkDirectory, assertRegularFileIfExists } from "./state-directory.js";
import type { ThreadId } from "../../domain/model.js";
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
  acquire(request: ThreadLockAcquireRequest, signal?: AbortSignal): ThreadLockHandle {
    signal?.throwIfAborted();
    mkdirSync(request.threadDirectory, { recursive: true, mode: 0o700 });
    assertThreadDirectorySafe(request.threadDirectory);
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
      let directorySyncSupported = syncDirectoryIfSupported(request.threadDirectory);
      const generation = readGeneration(request.threadDirectory) + 1;
      directorySyncSupported =
        writeAtomicJson(generationPath(request.threadDirectory), { schemaVersion: 1, generation }) &&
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
      directorySyncSupported = writeAtomicJson(ownerPath(lockDirectory), owner) && directorySyncSupported;
      return new DirectoryThreadLockHandle(request.threadDirectory, owner, directorySyncSupported);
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
    assertThreadDirectorySafe(request.threadDirectory);
    const lockDirectory = lockDirectoryPath(request.threadDirectory);
    if (!existsSync(lockDirectory)) {
      throw new ThreadOwnershipLostError("Thread lock repair requires an existing lock directory");
    }
    assertLockDirectorySafe(lockDirectory);
    if (request.evidence.kind === "recorded-owner-stopped") {
      const owner = readOwner(lockDirectory);
      if (owner.pid !== request.evidence.confirmedStoppedPid) {
        throw new ThreadOwnershipLostError("Repair evidence does not match the lock owner pid");
      }
      if (processMayBeAlive(owner.pid)) {
        throw new ThreadLockHeldError("Cannot repair a lock whose owner process may still be alive");
      }
    } else if (request.evidence.operatorReason.trim().length === 0) {
      throw new ThreadOwnershipLostError("Incomplete acquisition repair requires a reason");
    }
    const evidenceDirectory = path.join(request.threadDirectory, repairEvidenceDirectoryName);
    mkdirSync(evidenceDirectory, { recursive: true, mode: 0o700 });
    assertNonSymlinkDirectory(evidenceDirectory, "Thread lock repair evidence directory");
    const archivedLockPath = path.join(evidenceDirectory, `${Date.now()}-${randomUUID()}`);
    renameSync(lockDirectory, archivedLockPath);
    writeAtomicJson(path.join(archivedLockPath, "repair-evidence.json"), request.evidence);
    syncDirectoryIfSupported(request.threadDirectory);
    syncDirectoryIfSupported(evidenceDirectory);
    return { archivedLockPath };
  }
}

class DirectoryThreadLockHandle implements ThreadLockHandle {
  constructor(
    readonly threadDirectory: string,
    readonly owner: ThreadLockOwnerRecord,
    readonly directorySyncSupported: boolean,
  ) {}

  assertOwned(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    assertThreadDirectorySafe(this.threadDirectory);
    assertLockDirectorySafe(lockDirectoryPath(this.threadDirectory));
    const currentOwner = readOwner(lockDirectoryPath(this.threadDirectory));
    const generation = readGeneration(this.threadDirectory);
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
    syncDirectoryIfSupported(this.threadDirectory);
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

function readGeneration(threadDirectory: string): number {
  const filePath = generationPath(threadDirectory);
  try {
    assertRegularFileIfExists(filePath, "Thread fencing generation file");
    if (!existsSync(filePath)) {
      return 0;
    }
    const value = JSON.parse(readFileSync(filePath, "utf8")) as { readonly generation?: unknown };
    const generation = value.generation;
    if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
      throw new Error("Invalid fencing generation file");
    }
    return generation;
  } catch (error) {
    throw new ThreadOwnershipLostError("Thread fencing generation file is missing or invalid", { cause: error });
  }
}

function readOwner(lockDirectory: string): ThreadLockOwnerRecord {
  try {
    assertRegularFileIfExists(ownerPath(lockDirectory), "Thread lock owner file");
    const value = JSON.parse(readFileSync(ownerPath(lockDirectory), "utf8")) as ThreadLockOwnerRecord;
    if (
      value.schemaVersion !== 1 ||
      typeof value.threadId !== "string" ||
      typeof value.ownerToken !== "string" ||
      typeof value.ownerLabel !== "string" ||
      !Number.isSafeInteger(value.generation) ||
      !Number.isSafeInteger(value.pid) ||
      typeof value.acquiredAt !== "string"
    ) {
      throw new Error("Invalid owner record");
    }
    return value;
  } catch (error) {
    throw new ThreadOwnershipLostError("Thread lock owner record is missing or invalid", { cause: error });
  }
}

function writeAtomicJson(filePath: string, value: unknown): boolean {
  assertRegularFileIfExists(filePath, "Thread lock metadata file");
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
  const fileSyncSupported = syncFileIfSupported(tempPath);
  renameSync(tempPath, filePath);
  return syncDirectoryIfSupported(path.dirname(filePath)) && fileSyncSupported;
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

function syncDirectoryIfSupported(directoryPath: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(directoryPath, "r");
    fsyncSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      closeSync(fd);
    }
  }
}

function assertThreadDirectorySafe(threadDirectory: string): void {
  try {
    assertNonSymlinkDirectory(threadDirectory, "Thread directory");
  } catch (error) {
    throw new ThreadOwnershipLostError("Thread directory is missing or unsafe", { cause: error });
  }
}

function assertLockDirectorySafe(lockDirectory: string): void {
  try {
    assertNonSymlinkDirectory(lockDirectory, "Thread lock directory");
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
