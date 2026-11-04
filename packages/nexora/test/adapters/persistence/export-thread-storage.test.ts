import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { exportThreadStorage } from "../../../src/adapters/persistence/export-thread-storage.js";
import { createProductionThreadStorage } from "../../../src/adapters/persistence/production-thread-storage.js";
import { createFencedSegmentedThreadJournal } from "../../../src/adapters/persistence/fenced-thread-journal.js";
import { threadDirectoryPath, threadJournalManifestPath, threadJournalPath, threadJournalSegmentPath } from "../../../src/adapters/persistence/state-directory.js";
import { artifactReferencesInRecords } from "../../../src/domain/artifact-reference-extractor.js";
import { JPEG_IMAGE, PNG_IMAGE } from "../../fixtures/image-input-fixture.js";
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
  options: { readonly opaque?: boolean; readonly artifact?: boolean; readonly images?: boolean;
    readonly journalLayout?: "manifested-segments" | "legacy-jsonl"; readonly extraRecords?: readonly ThreadRecord[] } = {},
): Promise<SeededThread> {
  const stateRoot = tempRoot();
  const storage = createProductionThreadStorage({
    threadId: THREAD_ID,
    stateRoot,
    ownerLabel: "export-test",
    durabilityHooks: testDurabilityHooks,
    stateDirectoryHooks: testStateDirectoryHooks,
    artifactLimits: { minFreeBytes: 0 },
    ...(options.journalLayout ? { journalLayout: options.journalLayout } : {}),
  });
  const factory = createRecordFactory({ thread: THREAD_ID });
  const records: ThreadRecord[] = [factory.record({ type: "thread.created", configRevision: "config-1" })];
  try {
    if (options.artifact) {
      const reference = await storage.artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("artifact bytes") });
      records.push(factory.record({ type: "artifact.referenced", reference }));
    }
    if (options.images) {
      const reference = await storage.artifactStore.put({ threadId: THREAD_ID, content: PNG_IMAGE });
      const steerReference = await storage.artifactStore.put({ threadId: THREAD_ID, content: JPEG_IMAGE });
      const currentTurn = turnId("turn-images");
      records.push(factory.record({ type: "turn.queued", turnId: currentTurn }));
      records.push(factory.record({ type: "modelItem.appended", item: { itemType: "user_message", itemId: modelItemId("image-message"),
        threadId: THREAD_ID, turnId: currentTurn, text: "Describe", images: [{ artifact: reference,
          mediaType: "image/png", width: 1, height: 1, detail: "low" }] } }));
      records.push(factory.record({ type: "turn.steerQueued", turnId: currentTurn, item: { itemType: "user_message", itemId: modelItemId("image-steer"),
        threadId: THREAD_ID, turnId: currentTurn, text: "Followup", images: [{ artifact: steerReference,
          mediaType: "image/jpeg", width: 1, height: 1, detail: "low" }] } }));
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

  it("exports image artifacts embedded in model messages and steers as a self-contained snapshot", async () => {
    const { stateRoot, outPath, records } = await seedThread({ images: true });
    const result = await exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: outPath, includeArtifacts: true });
    expect(result).toMatchObject({ recordCount: 4, artifactCount: 2, artifactBytes: PNG_IMAGE.length + JPEG_IMAGE.length, canonical: true });
    const manifest = JSON.parse(readFileSync(path.join(outPath, "manifest.json"), "utf8"));
    expect(manifest.selfContained).toBe(true);
    expect(manifest.artifacts).toHaveLength(2);
    const references = artifactReferencesInRecords(records);
    for (const reference of references) {
      const artifact = manifest.artifacts.find((item: { hash: string }) => item.hash === reference.hash);
      expect(artifact).toBeDefined();
      expect(readFileSync(path.join(outPath, artifact.relativePath))).toEqual(readFileSync(path.join(stateRoot, reference.relativePath)));
    }
    expect(readFileSync(path.join(outPath, "records.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual(records);
  });

  it.each(["missing", "corrupt"] as const)("fails closed on %s embedded image artifacts without publishing a partial export", async (failure) => {
    const { stateRoot, outPath, records } = await seedThread({ images: true });
    const reference = artifactReferencesInRecords(records)[0]!;
    const artifactPath = path.join(stateRoot, reference.relativePath);
    if (failure === "missing") rmSync(artifactPath);
    else writeFileSync(artifactPath, Buffer.alloc(reference.sizeBytes));
    await expect(exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: outPath, includeArtifacts: true })).rejects.toThrow();
    expect(existsSync(outPath)).toBe(false);
    expect(readdirSync(path.dirname(outPath))).toEqual([]);
  });

  it.each(["manifested-segments", "legacy-jsonl"] as const)("reads %s journals without repairing their tail or publishing source metadata", async (journalLayout) => {
    const { stateRoot, outPath } = await seedThread({ journalLayout });
    const manifestPath = threadJournalManifestPath(stateRoot, THREAD_ID);
    const journalPath = journalLayout === "manifested-segments"
      ? threadJournalSegmentPath(stateRoot, THREAD_ID, "0000000000000001") : threadJournalPath(stateRoot, THREAD_ID);
    appendFileSync(journalPath, "{unfinished");
    const before = readFileSync(journalPath);
    const manifestBefore = existsSync(manifestPath) ? readFileSync(manifestPath) : null;
    const result = await exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: outPath });
    expect(result.recordCount).toBe(1);
    expect(readFileSync(journalPath)).toEqual(before);
    if (manifestBefore) expect(readFileSync(manifestPath)).toEqual(manifestBefore);
  });

  it("captures only the durable prefix under an active manifested writer", async () => {
    const stateRoot = tempRoot();
    const outPath = path.join(tempRoot(), "export-active");
    const storage = createProductionThreadStorage({ stateRoot, threadId: THREAD_ID, ownerLabel: "active-writer",
      durabilityHooks: testDurabilityHooks, stateDirectoryHooks: testStateDirectoryHooks, artifactLimits: { minFreeBytes: 0 } });
    const factory = createRecordFactory({ thread: THREAD_ID });
    try {
      await storage.journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));
      await storage.journal.barrier({ throughRecordSequence: 1 });
      await storage.journal.append(factory.record({ type: "turn.queued", turnId: turnId("pending-turn") }));
      const manifestBefore = readFileSync(threadJournalManifestPath(stateRoot, THREAD_ID));
      const segmentPath = threadJournalSegmentPath(stateRoot, THREAD_ID, "0000000000000001");
      const segmentBefore = readFileSync(segmentPath);
      const result = await exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: outPath });
      expect(result.recordCount).toBe(1);
      expect(readFileSync(threadJournalManifestPath(stateRoot, THREAD_ID))).toEqual(manifestBefore);
      expect(readFileSync(segmentPath)).toEqual(segmentBefore);
      expect(await storage.journal.readAll()).toHaveLength(2);
    } finally {
      await storage.journal.close();
    }
  });

  it("does not downgrade a manifest when the writer upgrades it after the export watermark was captured", async () => {
    const { stateRoot, outPath } = await seedThread();
    const artifacts = createProductionThreadStorage({ stateRoot, threadId: THREAD_ID, ownerLabel: "unused-journal",
      durabilityHooks: testDurabilityHooks, stateDirectoryHooks: testStateDirectoryHooks, artifactLimits: { minFreeBytes: 0 } });
    const reference = await artifacts.artifactStore.put({ threadId: THREAD_ID, content: PNG_IMAGE });
    const writer = createFencedSegmentedThreadJournal({ stateRoot, threadId: THREAD_ID, ownerLabel: "upgrading-writer",
      durabilityHooks: testDurabilityHooks, stateDirectoryHooks: testStateDirectoryHooks });
    const factory = createRecordFactory({ thread: THREAD_ID });
    factory.record({ type: "thread.created", configRevision: "config-1" });
    const currentTurn = turnId("turn-upgrade");
    await writer.append(factory.record({ type: "turn.queued", turnId: currentTurn }));
    await writer.barrier({ throughRecordSequence: 2 });
    const imageRecord = factory.record({ type: "modelItem.appended", item: { itemType: "user_message", itemId: modelItemId("upgrade-image"),
      threadId: THREAD_ID, turnId: currentTurn, text: "Describe", images: [{ artifact: reference, mediaType: "image/png",
        width: 1, height: 1, detail: "low" }] } });
    const segmentPath = threadJournalSegmentPath(stateRoot, THREAD_ID, "0000000000000001");
    let upgraded = false;
    try {
      const result = await exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: outPath,
        stateDirectoryHooks: { platform: "win32", ensureWindowsAcl(target) {
          if (target === segmentPath && !upgraded) {
            upgraded = true;
            expect(writer.append(imageRecord)).toEqual({ recordSequence: 3 });
            expect(writer.barrier({ throughRecordSequence: 3 })).toEqual({ highestDurableRecordSequence: 3 });
          }
        } } });
      expect(upgraded).toBe(true);
      expect(result.recordCount).toBe(2);
      expect(JSON.parse(readFileSync(threadJournalManifestPath(stateRoot, THREAD_ID), "utf8"))).toMatchObject({
        schemaVersion: 2, highestDurableRecordSequence: 3 });
      expect(await writer.readAll()).toHaveLength(3);
    } finally {
      await writer.close();
      await artifacts.journal.close();
    }
  });

  it("fails closed rather than reading a legacy journal owned by an active writer", async () => {
    const { stateRoot, outPath } = await seedThread({ journalLayout: "legacy-jsonl" });
    const storage = createProductionThreadStorage({ stateRoot, threadId: THREAD_ID, ownerLabel: "legacy-writer",
      durabilityHooks: testDurabilityHooks, stateDirectoryHooks: testStateDirectoryHooks });
    try {
      await storage.journal.readAll();
      const before = readFileSync(threadJournalPath(stateRoot, THREAD_ID));
      await expect(exportThread({ stateRoot, threadId: THREAD_ID, outDirectory: outPath })).rejects.toMatchObject({ code: "export_thread_locked" });
      expect(readFileSync(threadJournalPath(stateRoot, THREAD_ID))).toEqual(before);
      expect(existsSync(outPath)).toBe(false);
    } finally {
      await storage.journal.close();
    }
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
