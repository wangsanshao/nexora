import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { exportThreadStorage } from "../../../src/adapters/persistence/export-thread-storage.js";
import { createProductionThreadStorage } from "../../../src/adapters/persistence/production-thread-storage.js";
import { threadDirectoryPath } from "../../../src/adapters/persistence/state-directory.js";
import { modelItemId, samplingStepId, threadId, turnId } from "../../../src/domain/model.js";
import type { ThreadRecord } from "../../../src/domain/records.js";
import { createRecordFactory } from "../../domain/record-fixture.js";
import { createStepSnapshotInput } from "../../fixtures/step-snapshot-fixture.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "./test-state-directory-hooks.js";

const THREAD_ID = threadId("thread-1");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function exportThread(options: Parameters<typeof exportThreadStorage>[0]) {
  return exportThreadStorage({
    stateDirectoryHooks: testStateDirectoryHooks,
    durabilityHooks: testDurabilityHooks,
    ...options,
  });
}

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-export-"));
  roots.push(root);
  return root;
}

interface SeededThread {
  readonly stateRoot: string;
  readonly outPath: string;
  readonly records: readonly ThreadRecord[];
}

async function seedThread(
  options: { readonly opaque?: boolean; readonly artifact?: boolean; readonly extraRecords?: readonly ThreadRecord[] } = {},
): Promise<SeededThread> {
  const stateRoot = tempRoot();
  const storage = createProductionThreadStorage({
    threadId: THREAD_ID,
    stateRoot,
    ownerLabel: "export-test",
    durabilityHooks: testDurabilityHooks,
    stateDirectoryHooks: testStateDirectoryHooks,
    artifactLimits: { minFreeBytes: 0 },
  });
  const factory = createRecordFactory({ thread: THREAD_ID });
  const records: ThreadRecord[] = [factory.record({ type: "thread.created", configRevision: "config-1" })];
  try {
    if (options.artifact) {
      const reference = await storage.artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("artifact bytes") });
      records.push(factory.record({ type: "artifact.referenced", reference }));
    }
    if (options.opaque) {
      const currentTurn = turnId("turn-1");
      const currentStep = samplingStepId("step-1");
      records.push(
        factory.record({ type: "turn.queued", turnId: currentTurn }),
        factory.record({ type: "turn.phaseChanged", turnId: currentTurn, from: "queued", to: "preparing" }),
        factory.record({ type: "turn.phaseChanged", turnId: currentTurn, from: "preparing", to: "sampling" }),
        factory.record({
          type: "samplingStep.started",
          turnId: currentTurn,
          stepId: currentStep,
          ordinal: 1,
          consumedSteerItemIds: [],
          snapshot: createStepSnapshotInput({ stepId: currentStep }),
        }),
        factory.record({
          type: "modelItem.appended",
          item: {
            itemType: "provider_opaque_state",
            itemId: modelItemId("opaque-1"),
            threadId: THREAD_ID,
            turnId: currentTurn,
            stepId: currentStep,
            providerItemId: "provider-item-1",
            provider: "test-provider",
            compatibilityKey: "compat-1",
            payloadVersion: 1,
            payload: { opaque: true },
          },
        }),
      );
    }
    for (const record of options.extraRecords ?? []) {
      records.push(record);
    }
    for (const record of records) {
      await storage.journal.append(record);
    }
    await storage.journal.barrier({ throughRecordSequence: records.at(-1)!.recordSequence });
  } finally {
    await storage.journal.close();
  }
  return { stateRoot, outPath: path.join(tempRoot(), "export"), records };
}

describe("exportThreadStorage", () => {
  it("writes records and a manifest for the confirmed prefix", async () => {
    const { stateRoot, outPath, records } = await seedThread();

    const result = await exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: outPath });

    expect(result).toMatchObject({
      recordCount: 1,
      filteredRecords: 0,
      canonical: true,
      artifactCount: 0,
      artifactBytes: 0,
    });
    const lines = readFileSync(path.join(outPath, "records.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual(records[0]);
    const manifest = JSON.parse(readFileSync(path.join(outPath, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({
      protocol: "nexora.export",
      version: 1,
      threadId: THREAD_ID,
      recordCount: 1,
      canonical: true,
      filtered: [],
      includeArtifacts: false,
      artifacts: [],
    });
    expect(existsSync(path.join(outPath, "artifacts"))).toBe(false);
    if (process.platform !== "win32") {
      expect(statSync(path.join(outPath, "records.jsonl")).mode & 0o077).toBe(0);
      expect(statSync(outPath).mode & 0o077).toBe(0);
    }
  });

  it("filters provider opaque state and marks the export non-canonical", async () => {
    const { stateRoot, outPath } = await seedThread({ opaque: true });

    const result = await exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: outPath });

    expect(result).toMatchObject({ recordCount: 5, filteredRecords: 1, canonical: false });
    expect(readFileSync(path.join(outPath, "records.jsonl"), "utf8")).not.toContain("provider_opaque_state");
    expect(JSON.parse(readFileSync(path.join(outPath, "manifest.json"), "utf8"))).toMatchObject({
      canonical: false,
      filtered: ["provider_opaque_state"],
    });
  });

  it("copies referenced artifacts only when requested", async () => {
    const { stateRoot, outPath } = await seedThread({ artifact: true });

    const withoutArtifacts = await exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: outPath });
    expect(withoutArtifacts.artifactCount).toBe(0);
    expect(existsSync(path.join(outPath, "artifacts"))).toBe(false);

    const withArtifactsPath = path.join(tempRoot(), "export-with-artifacts");
    const withArtifacts = await exportThread({
      stateRoot,
      threadId: THREAD_ID,
      outDirectory: withArtifactsPath,
      includeArtifacts: true,
    });
    expect(withArtifacts).toMatchObject({ recordCount: 2, artifactCount: 1, artifactBytes: 14 });
    const manifest = JSON.parse(readFileSync(path.join(withArtifactsPath, "manifest.json"), "utf8"));
    expect(manifest.artifacts).toHaveLength(1);
    expect(manifest.includeArtifacts).toBe(true);
    const artifactPath = path.join(withArtifactsPath, manifest.artifacts[0].relativePath);
    expect(readFileSync(artifactPath, "utf8")).toBe("artifact bytes");
  });

  it("refuses to overwrite an existing target", async () => {
    const { stateRoot, outPath } = await seedThread();
    await exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: outPath });

    await expect(exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: outPath })).rejects.toThrow(
      "Export target already exists",
    );
  });

  it("enforces the byte limit before writing", async () => {
    const { stateRoot, outPath } = await seedThread();

    await expect(
      exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: outPath, maxExportBytes: 10 }),
    ).rejects.toThrow("Export exceeds the configured byte limit");
    expect(existsSync(outPath)).toBe(false);
  });

  it("fails when a referenced artifact is missing", async () => {
    const { stateRoot } = await seedThread({ artifact: true });
    rmSync(path.join(threadDirectoryPath(stateRoot, THREAD_ID), "artifacts"), { recursive: true, force: true });

    await expect(
      exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: path.join(tempRoot(), "out"), includeArtifacts: true }),
    ).rejects.toThrow("Export artifact is missing");
  });
});
