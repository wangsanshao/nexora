import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

const LOCK_DIRECTORY_NAME = ".nexora-lock";
const GENERATION_FILE_NAME = ".nexora-fencing-generation.json";
const REPAIR_EVIDENCE_DIRECTORY_NAME = ".nexora-lock-repair-evidence";

interface OwnerRecord {
  acquiredAt: string;
  generation: number;
  ownerLabel: string;
  ownerToken: string;
  pid: number;
}

export interface LockHandle extends OwnerRecord {
  directorySyncSupported: boolean;
  threadDirectory: string;
}

export class LockHeldError extends Error {
  constructor() {
    super("Thread lock is already held or requires manual repair");
    this.name = "LockHeldError";
  }
}

export class OwnershipLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnershipLostError";
  }
}

export async function acquireLock(threadDirectory: string, ownerLabel: string): Promise<LockHandle> {
  await mkdir(threadDirectory, { recursive: true, mode: 0o700 });
  const lockDirectory = path.join(threadDirectory, LOCK_DIRECTORY_NAME);
  try {
    await mkdir(lockDirectory, { recursive: false, mode: 0o700 });
  } catch (error) {
    if (readErrorCode(error) === "EEXIST") {
      throw new LockHeldError();
    }
    throw error;
  }

  const directorySyncSupported = await syncDirectory(threadDirectory);
  try {
    const generation = (await readGeneration(threadDirectory)) + 1;
    await writeAtomicJson(path.join(threadDirectory, GENERATION_FILE_NAME), { generation });
    const owner: OwnerRecord = {
      acquiredAt: new Date().toISOString(),
      generation,
      ownerLabel,
      ownerToken: randomUUID(),
      pid: process.pid,
    };
    await writeAtomicJson(path.join(lockDirectory, "owner.json"), owner);
    return { ...owner, directorySyncSupported, threadDirectory };
  } catch (error) {
    throw new OwnershipLostError(
      `Lock directory was acquired but owner metadata could not be committed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function assertOwnership(handle: LockHandle): Promise<void> {
  const lockDirectory = path.join(handle.threadDirectory, LOCK_DIRECTORY_NAME);
  let owner: OwnerRecord;
  try {
    owner = JSON.parse(await readFile(path.join(lockDirectory, "owner.json"), "utf8")) as OwnerRecord;
  } catch (error) {
    throw new OwnershipLostError(`Owner metadata is unavailable: ${readErrorCode(error) ?? "invalid JSON"}`);
  }
  const generation = await readGeneration(handle.threadDirectory);
  if (
    owner.ownerToken !== handle.ownerToken ||
    owner.generation !== handle.generation ||
    generation !== handle.generation
  ) {
    throw new OwnershipLostError("Owner token or fencing generation changed");
  }
}

export async function withMutation<T>(handle: LockHandle, mutation: () => Promise<T>): Promise<T> {
  await assertOwnership(handle);
  return await mutation();
}

export async function releaseLock(handle: LockHandle): Promise<void> {
  await assertOwnership(handle);
  await rm(path.join(handle.threadDirectory, LOCK_DIRECTORY_NAME), { recursive: true, force: false });
  await syncDirectory(handle.threadDirectory);
}

export type RepairEvidence =
  | { kind: "recorded-owner-stopped"; confirmedStoppedPid: number }
  | { kind: "incomplete-acquisition"; confirmedNoWriterProcesses: true; operatorReason: string };

export async function repairLockAfterConfirmedStop(
  threadDirectory: string,
  evidence: RepairEvidence,
): Promise<string> {
  const lockDirectory = path.join(threadDirectory, LOCK_DIRECTORY_NAME);
  const owner = await readOwnerIfPresent(lockDirectory);
  let archiveName: string;

  if (owner) {
    if (evidence.kind !== "recorded-owner-stopped") {
      throw new OwnershipLostError("Recorded owner requires matching stopped-process evidence");
    }
    if (!Number.isSafeInteger(evidence.confirmedStoppedPid) || evidence.confirmedStoppedPid <= 0) {
      throw new TypeError("Manual repair requires a valid confirmed stopped owner PID");
    }
    if (owner.pid !== evidence.confirmedStoppedPid) {
      throw new OwnershipLostError("Repair evidence does not match the recorded owner PID");
    }
    if (isProcessAlive(owner.pid)) {
      throw new OwnershipLostError("Repair is forbidden while the recorded owner process may still be alive");
    }
    archiveName = `${owner.generation}-${owner.ownerToken}`;
  } else {
    if (
      evidence.kind !== "incomplete-acquisition" ||
      evidence.confirmedNoWriterProcesses !== true ||
      evidence.operatorReason.trim().length === 0
    ) {
      throw new OwnershipLostError("Incomplete acquisition requires explicit no-writer evidence and a reason");
    }
    archiveName = `incomplete-${Date.now()}-${randomUUID()}`;
  }

  const evidenceDirectory = path.join(threadDirectory, REPAIR_EVIDENCE_DIRECTORY_NAME);
  await mkdir(evidenceDirectory, { recursive: true, mode: 0o700 });
  const archivedLock = path.join(evidenceDirectory, archiveName);
  await rename(lockDirectory, archivedLock);
  await syncDirectory(threadDirectory);
  await syncDirectory(evidenceDirectory);
  return archivedLock;
}

export async function createIncompleteAcquisitionForNegativeTest(
  threadDirectory: string,
  options: { committedGeneration?: number } = {},
): Promise<void> {
  await mkdir(threadDirectory, { recursive: true, mode: 0o700 });
  await mkdir(path.join(threadDirectory, LOCK_DIRECTORY_NAME), { recursive: false, mode: 0o700 });
  await syncDirectory(threadDirectory);
  if (options.committedGeneration !== undefined) {
    if (!Number.isSafeInteger(options.committedGeneration) || options.committedGeneration <= 0) {
      throw new TypeError("Committed generation must be a positive safe integer");
    }
    await writeAtomicJson(path.join(threadDirectory, GENERATION_FILE_NAME), {
      generation: options.committedGeneration,
    });
  }
}

export async function overwriteOwnerForNegativeTest(
  threadDirectory: string,
  owner: Pick<OwnerRecord, "generation" | "ownerLabel" | "ownerToken" | "pid">,
): Promise<void> {
  await writeAtomicJson(path.join(threadDirectory, GENERATION_FILE_NAME), { generation: owner.generation });
  await writeAtomicJson(path.join(threadDirectory, LOCK_DIRECTORY_NAME, "owner.json"), {
    ...owner,
    acquiredAt: new Date().toISOString(),
  });
}

async function readOwnerIfPresent(lockDirectory: string): Promise<OwnerRecord | undefined> {
  try {
    return JSON.parse(await readFile(path.join(lockDirectory, "owner.json"), "utf8")) as OwnerRecord;
  } catch (error) {
    if (readErrorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (readErrorCode(error) === "ESRCH") {
      return false;
    }
    throw error;
  }
}

async function readGeneration(threadDirectory: string): Promise<number> {
  try {
    const parsed = JSON.parse(
      await readFile(path.join(threadDirectory, GENERATION_FILE_NAME), "utf8"),
    ) as { generation?: unknown };
    if (!Number.isSafeInteger(parsed.generation) || (parsed.generation as number) < 0) {
      throw new OwnershipLostError("Fencing generation is invalid");
    }
    return parsed.generation as number;
  } catch (error) {
    if (readErrorCode(error) === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

async function writeAtomicJson(filePath: string, value: unknown): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const file = await open(temporaryPath, "wx", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(value)}\n`, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporaryPath, filePath);
  await syncDirectory(path.dirname(filePath));
}

export async function syncDirectory(directory: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(directory, "r");
    await handle.sync();
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

function readErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && typeof Reflect.get(error, "code") === "string"
    ? (Reflect.get(error, "code") as string)
    : undefined;
}
