import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import type { DriverId, DriverValidationResult } from "./driver-contract.js";

interface WorkerSuccess {
  ok: true;
  result: DriverValidationResult;
}

interface WorkerFailure {
  ok: false;
  error: {
    message: string;
    stack?: string;
  };
}

type WorkerResult = WorkerFailure | WorkerSuccess;

async function validateCandidate(candidate: DriverId, databasePath: string): Promise<DriverValidationResult> {
  return await new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.js", import.meta.url), {
      workerData: { candidate, databasePath },
    });
    let message: WorkerResult | undefined;

    worker.once("message", (received: WorkerResult) => {
      message = received;
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) {
        reject(new Error(message?.ok === false ? message.error.stack ?? message.error.message : `${candidate} worker exited with ${code}`));
        return;
      }
      if (!message?.ok) {
        reject(new Error(message?.error.stack ?? message?.error.message ?? `${candidate} worker returned no result`));
        return;
      }
      resolve(message.result);
    });
  });
}

const temporaryRoot = await mkdtemp(path.join(tmpdir(), "nexora-sqlite-spike-"));

try {
  const requested = process.argv.slice(2);
  const candidates: readonly DriverId[] =
    requested.length === 0
      ? ["node:sqlite", "better-sqlite3"]
      : requested.map((candidate) => {
          assert(candidate === "node:sqlite" || candidate === "better-sqlite3", `Unknown candidate: ${candidate}`);
          return candidate;
        });
  const results: DriverValidationResult[] = [];

  for (const candidate of candidates) {
    const result = await validateCandidate(candidate, path.join(temporaryRoot, `${candidate.replace(":", "-")}.db`));
    assert.deepEqual(
      {
        busyTimeout: result.busyTimeout,
        candidate: result.candidate,
        foreignKeys: result.foreignKeys,
        journalMode: result.journalMode.toLowerCase(),
        migrationRolledBack: result.migrationRolledBack,
        projectionRolledBack: result.projectionRolledBack,
        schemaVersion: result.schemaVersion,
        threadCount: result.threadCount,
        watermark: result.watermark,
        workerClosed: result.workerClosed,
      },
      {
        busyTimeout: 250,
        candidate,
        foreignKeys: 1,
        journalMode: "wal",
        migrationRolledBack: true,
        projectionRolledBack: true,
        schemaVersion: 1,
        threadCount: 1,
        watermark: 1,
        workerClosed: true,
      },
    );
    results.push(result);
  }

  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, results }, null, 2));
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
