import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  acquireLock,
  createIncompleteAcquisitionForNegativeTest,
  LockHeldError,
  overwriteOwnerForNegativeTest,
  releaseLock,
  repairLockAfterConfirmedStop,
} from "./lock.js";

interface WorkerResponse {
  error?: { message: string; name: string };
  handle?: {
    directorySyncSupported: boolean;
    generation: number;
    ownerToken: string;
    pid: number;
  };
  status: string;
}

interface ManagedWorker {
  child: ChildProcess;
  request(type: "acquire" | "append" | "barrier" | "check" | "release"): Promise<WorkerResponse>;
  stop(): Promise<void>;
}

const workerPath = fileURLToPath(new URL("./worker.js", import.meta.url));
const temporaryRoot = await mkdtemp(path.join(tmpdir(), "nexora-lock-fencing-"));
const threadDirectory = path.join(temporaryRoot, "thread");
const managedWorkers = new Set<ManagedWorker>();

try {
  const ownerA = await startWorker("owner-a");
  const ownerB = await startWorker("owner-b");
  const [attemptA, attemptB] = await Promise.all([ownerA.request("acquire"), ownerB.request("acquire")]);
  const acquired = [attemptA, attemptB].filter((attempt) => attempt.status === "acquired");
  const rejected = [attemptA, attemptB].filter((attempt) => attempt.status === "locked");
  assert.equal(acquired.length, 1, "Exactly one contender must acquire the lock");
  assert.equal(rejected.length, 1, "Exactly one contender must be rejected");

  const winner = attemptA.status === "acquired" ? ownerA : ownerB;
  const contender = winner === ownerA ? ownerB : ownerA;
  const winnerAttempt = attemptA.status === "acquired" ? attemptA : attemptB;
  assert(winnerAttempt.handle);
  assert.equal(winnerAttempt.handle.generation, 1);
  assert.equal((await winner.request("append")).status, "appended");
  assert.equal((await winner.request("barrier")).status, "barrier");

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await contender.request("acquire")).status, "locked", "No heartbeat expiry may authorize takeover");

  const stoppedPid = winner.child.pid;
  assert(stoppedPid);
  await assert.rejects(
    repairLockAfterConfirmedStop(threadDirectory, {
      kind: "recorded-owner-stopped",
      confirmedStoppedPid: stoppedPid,
    }),
    /may still be alive/,
  );
  await winner.stop();
  assert.equal((await contender.request("acquire")).status, "locked", "A crashed owner must leave a fail-closed lock");

  const evidencePath = await repairLockAfterConfirmedStop(threadDirectory, {
    kind: "recorded-owner-stopped",
    confirmedStoppedPid: stoppedPid,
  });
  assert((await readFile(path.join(evidencePath, "owner.json"), "utf8")).includes(winnerAttempt.handle.ownerToken));

  const repairedAttempt = await contender.request("acquire");
  assert.equal(repairedAttempt.status, "acquired");
  assert(repairedAttempt.handle);
  assert.equal(repairedAttempt.handle.generation, 2, "Manual repair must advance fencing generation");
  assert.equal((await contender.request("append")).status, "appended");
  assert.equal((await contender.request("barrier")).status, "barrier");

  await overwriteOwnerForNegativeTest(threadDirectory, {
    generation: 3,
    ownerLabel: "replacement-owner",
    ownerToken: randomUUID(),
    pid: process.pid,
  });
  const staleAppend = await contender.request("append");
  assert.equal(staleAppend.status, "error");
  assert.equal(staleAppend.error?.name, "OwnershipLostError");
  const stickyFailure = await contender.request("check");
  assert.equal(stickyFailure.status, "error");
  assert.match(stickyFailure.error?.message ?? "", /terminal failure/);

  const journalLines = (await readFile(path.join(threadDirectory, "journal.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { generation: number; ownerLabel: string });
  assert.deepEqual(journalLines, [
    { generation: 1, ownerLabel: winner === ownerA ? "owner-a" : "owner-b" },
    { generation: 2, ownerLabel: winner === ownerA ? "owner-b" : "owner-a" },
  ]);

  const incompleteThreadDirectory = path.join(temporaryRoot, "incomplete-acquisition");
  await createIncompleteAcquisitionForNegativeTest(incompleteThreadDirectory);
  await assert.rejects(acquireLock(incompleteThreadDirectory, "blocked-owner"), LockHeldError);
  await assert.rejects(
    repairLockAfterConfirmedStop(incompleteThreadDirectory, {
      kind: "recorded-owner-stopped",
      confirmedStoppedPid: process.pid,
    }),
    /Incomplete acquisition requires/,
  );
  const incompleteEvidence = await repairLockAfterConfirmedStop(incompleteThreadDirectory, {
    kind: "incomplete-acquisition",
    confirmedNoWriterProcesses: true,
    operatorReason: "fault-injection worker was confirmed stopped",
  });
  assert.equal((await stat(incompleteEvidence)).isDirectory(), true);
  const recoveredHandle = await acquireLock(incompleteThreadDirectory, "recovered-owner");
  assert.equal(recoveredHandle.generation, 1);
  await releaseLock(recoveredHandle);

  const committedGenerationDirectory = path.join(temporaryRoot, "incomplete-after-generation");
  await createIncompleteAcquisitionForNegativeTest(committedGenerationDirectory, {
    committedGeneration: 4,
  });
  await repairLockAfterConfirmedStop(committedGenerationDirectory, {
    kind: "incomplete-acquisition",
    confirmedNoWriterProcesses: true,
    operatorReason: "generation commit fault window worker was confirmed stopped",
  });
  const postGenerationHandle = await acquireLock(committedGenerationDirectory, "post-generation-owner");
  assert.equal(postGenerationHandle.generation, 5, "Repair must not reuse a committed generation");
  await releaseLock(postGenerationHandle);

  await contender.stop();
  console.log(
    JSON.stringify(
      {
        node: process.version,
        platform: process.platform,
        architecture: process.arch,
        atomicAcquisition: true,
        automaticStaleTakeover: "unsupported",
        repairWhileOwnerMayBeAlive: "rejected",
        manualRepairAfterConfirmedStop: "supported",
        incompleteAcquisitionRepair: "explicit-and-fail-closed",
        generationAdvanced: true,
        staleOwnerRejected: true,
        terminalFailureSticky: true,
        directorySyncSupported: winnerAttempt.handle.directorySyncSupported,
      },
      null,
      2,
    ),
  );
} finally {
  await Promise.allSettled([...managedWorkers].map((worker) => worker.stop()));
  await rm(temporaryRoot, { recursive: true, force: true });
}

async function startWorker(ownerLabel: string): Promise<ManagedWorker> {
  const child = fork(workerPath, [], {
    env: {
      ...process.env,
      NEXORA_LOCK_OWNER_LABEL: ownerLabel,
      NEXORA_LOCK_THREAD_DIRECTORY: threadDirectory,
    },
    serialization: "json",
    silent: true,
  });
  child.stdout?.resume();
  child.stderr?.pipe(process.stderr);
  let requestId = 0;
  const pending = new Map<
    number,
    { resolve(value: WorkerResponse): void; reject(error: Error): void; timer: NodeJS.Timeout }
  >();
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Lock worker readiness timed out"));
    }, 5_000);
    const onMessage = (message: unknown) => {
      if (isRecord(message) && message.type === "ready") {
        cleanup();
        resolve();
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Lock worker exited before ready (${code ?? signal})`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    child.on("message", onMessage);
    child.once("error", onError);
    child.once("exit", onExit);
  });
  child.on("message", (message: unknown) => {
    if (!isRecord(message) || message.type !== "response" || typeof message.id !== "number") {
      return;
    }
    const request = pending.get(message.id);
    if (request) {
      pending.delete(message.id);
      clearTimeout(request.timer);
      request.resolve(message.result as WorkerResponse);
    }
  });
  child.once("exit", (code, signal) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(`Lock worker exited (${code ?? signal})`));
    }
    pending.clear();
  });
  try {
    await ready;
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }

  const worker: ManagedWorker = {
    child,
    request(type) {
      const id = ++requestId;
      return new Promise<WorkerResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Lock worker request timed out: ${type}`));
        }, 5_000);
        pending.set(id, { resolve, reject, timer });
        child.send({ id, type }, (error) => {
          if (error) {
            const request = pending.get(id);
            if (request) {
              clearTimeout(request.timer);
              pending.delete(id);
            }
            reject(error);
          }
        });
      });
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await exited;
    },
  };
  managedWorkers.add(worker);
  return worker;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
