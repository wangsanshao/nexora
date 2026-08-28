import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readManifestGeneration, recoverJournal, type JournalRecord } from "./storage.js";

const workerPath = fileURLToPath(new URL("./worker.js", import.meta.url));
const temporaryRoot = await mkdtemp(path.join(tmpdir(), "nexora-durability-"));
const scenarios = [
  "journal-partial",
  "journal-full",
  "journal-synced",
  "artifact-temp-synced",
  "artifact-durable",
  "reference-appended",
  "reference-synced",
  "reference-rejected-no-dir-sync",
  "manifest-temp-synced",
  "manifest-renamed",
  "manifest-synced",
] as const;

type Scenario = (typeof scenarios)[number];

interface Checkpoint {
  details: Record<string, unknown>;
  directorySyncSupported: boolean;
  scenario: Scenario;
  type: "checkpoint";
}

interface ScenarioResult {
  directorySyncSupported: boolean;
  recoveredJournalRecords: number;
  recoveredManifestGeneration?: number;
  scenario: Scenario;
}

try {
  const results: ScenarioResult[] = [];
  for (const scenario of scenarios) {
    const stateDirectory = path.join(temporaryRoot, scenario);
    const checkpoint = await runUntilCheckpointAndKill(scenario, stateDirectory);
    const records = await recoverJournal(path.join(stateDirectory, "journal.jsonl"));
    const manifestGeneration = await readManifestGeneration(stateDirectory);
    await assertScenario(scenario, stateDirectory, records, manifestGeneration, checkpoint);
    results.push({
      directorySyncSupported: checkpoint.directorySyncSupported,
      recoveredJournalRecords: records.length,
      ...(manifestGeneration === undefined ? {} : { recoveredManifestGeneration: manifestGeneration }),
      scenario,
    });
  }

  await writeFile(
    path.join(temporaryRoot, "middle-corruption.jsonl"),
    '{"sequence":1,"type":"valid"}\nnot-json\n{"sequence":2,"type":"valid"}\n',
  );
  await assert.rejects(
    recoverJournal(path.join(temporaryRoot, "middle-corruption.jsonl")),
    /middle corruption/,
  );

  const filesystem = await statfs(temporaryRoot);
  const directorySyncSupported = results
    .filter((result) => result.scenario !== "reference-rejected-no-dir-sync")
    .every((result) => result.directorySyncSupported);
  console.log(
    JSON.stringify(
      {
        node: process.version,
        platform: process.platform,
        architecture: process.arch,
        osRelease: os.release(),
        filesystemType: String(filesystem.type),
        processCrashScenarios: results,
        fileSync: "supported",
        directorySync: directorySyncSupported ? "supported" : "unsupported",
        renameVisibilityAfterProcessCrash: "supported",
        osCrashClaim: directorySyncSupported ? "requires external VM evidence" : "unsupported",
        powerLossClaim: "unsupported without hardware evidence",
        middleCorruption: "fail-closed",
        artifactOrder: directorySyncSupported
          ? "artifact durable before journal reference"
          : "journal reference rejected because directory sync is unsupported",
      },
      null,
      2,
    ),
  );
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

async function runUntilCheckpointAndKill(
  scenario: Scenario,
  stateDirectory: string,
): Promise<Checkpoint> {
  const child = fork(workerPath, [], {
    env: {
      ...process.env,
      NEXORA_DURABILITY_SCENARIO: scenario,
      NEXORA_DURABILITY_STATE_DIRECTORY: stateDirectory,
      ...(scenario === "reference-rejected-no-dir-sync"
        ? { NEXORA_DURABILITY_FORCE_DIRECTORY_SYNC_UNSUPPORTED: "1" }
        : {}),
    },
    serialization: "json",
    silent: true,
  });
  child.stdout?.resume();
  child.stderr?.pipe(process.stderr);
  try {
    const checkpoint = await waitForCheckpoint(child, scenario);
    await stop(child);
    return checkpoint;
  } finally {
    await stop(child);
  }
}

function waitForCheckpoint(child: ChildProcess, scenario: Scenario): Promise<Checkpoint> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Durability checkpoint timed out: ${scenario}`));
    }, 5_000);
    const onMessage = (message: unknown) => {
      if (isCheckpoint(message) && message.scenario === scenario) {
        cleanup();
        resolve(message);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Durability worker exited before checkpoint (${code ?? signal})`));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Durability worker did not exit after SIGKILL")), 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  child.kill("SIGKILL");
  await exited;
}

async function assertScenario(
  scenario: Scenario,
  stateDirectory: string,
  records: JournalRecord[],
  manifestGeneration: number | undefined,
  checkpoint: Checkpoint,
): Promise<void> {
  switch (scenario) {
    case "journal-partial":
      assert.equal(records.length, 0, "Tail partial line must be discarded");
      return;
    case "journal-full":
      assert(records.length === 0 || records.length === 1, "Full unacknowledged record may or may not recover");
      return;
    case "journal-synced":
      assert.equal(records.length, 1, "File-synced record must recover after process crash");
      return;
    case "artifact-temp-synced":
      assert.equal(records.length, 0);
      assert.equal(await exists(path.join(stateDirectory, "artifacts")), true);
      return;
    case "artifact-durable": {
      assert.equal(records.length, 0, "Durable artifact before reference must remain an orphan");
      const artifactFiles = await listArtifactFiles(stateDirectory);
      assert.equal(artifactFiles.length, 1);
      return;
    }
    case "reference-appended":
    case "reference-synced":
    case "reference-rejected-no-dir-sync": {
      if (!checkpoint.directorySyncSupported) {
        assert.equal(checkpoint.details.referenceRejected, true);
        assert.equal(records.length, 0, "Unsupported directory sync must reject journal references");
        return;
      }
      if (scenario === "reference-synced") {
        assert.equal(records.length, 1, "Synced artifact reference must recover");
      } else {
        assert(records.length === 0 || records.length === 1);
      }
      if (records.length === 1) {
        await assertArtifactReference(stateDirectory, records[0]);
      }
      return;
    }
    case "manifest-temp-synced":
      assert.equal(manifestGeneration, 1, "Rename-before crash must preserve the old manifest");
      return;
    case "manifest-renamed":
    case "manifest-synced":
      assert.equal(manifestGeneration, 2, "Rename-returned manifest must be visible after process crash");
      return;
  }
}

async function assertArtifactReference(
  stateDirectory: string,
  record: JournalRecord | undefined,
): Promise<void> {
  assert(record?.artifact);
  const artifactPath = path.join(stateDirectory, record.artifact.path);
  const content = await readFile(artifactPath);
  assert.equal(content.byteLength, record.artifact.size);
  assert.equal(createHash("sha256").update(content).digest("hex"), record.artifact.hash);
}

async function listArtifactFiles(stateDirectory: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  return (await readdir(path.join(stateDirectory, "artifacts"))).filter((name) => !name.endsWith(".tmp"));
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function isCheckpoint(value: unknown): value is Checkpoint {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, "type") === "checkpoint" &&
    typeof Reflect.get(value, "scenario") === "string" &&
    typeof Reflect.get(value, "directorySyncSupported") === "boolean"
  );
}
