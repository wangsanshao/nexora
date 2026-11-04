import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SegmentedThreadJournal, type SegmentedThreadJournalOptions } from "../../../src/adapters/persistence/segmented-thread-journal.js";
import { threadJournalManifestPath, threadJournalSegmentPath, threadJournalSegmentsDirectoryPath } from "../../../src/adapters/persistence/state-directory.js";
import type { ThreadRecordPayload } from "../../../src/domain/records.js";
import { replayThread } from "../../../src/domain/reducer.js";
import { ThreadJournalTerminalFailureError } from "../../../src/ports/thread-journal.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../../domain/record-fixture.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "./test-state-directory-hooks.js";

let tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
  tempRoots = [];
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-segmented-journal-"));
  tempRoots.push(root);
  return root;
}

function openJournal(root: string, options: SegmentedThreadJournalOptions = {}): SegmentedThreadJournal {
  return new SegmentedThreadJournal(FIXTURE_THREAD_ID, root, {
    ...options,
    durabilityHooks: { ...testDurabilityHooks, ...options.durabilityHooks },
    stateDirectoryHooks: { ...testStateDirectoryHooks, ...options.stateDirectoryHooks },
  });
}

function imagePayload(): Extract<ThreadRecordPayload, { type: "modelItem.appended" }> & {
  readonly item: Extract<Extract<ThreadRecordPayload, { type: "modelItem.appended" }>["item"], { itemType: "user_message" }>;
} {
  const hex = "a".repeat(64);
  return {
    type: "modelItem.appended",
    item: {
      itemType: "user_message", itemId: "image-item" as never, threadId: FIXTURE_THREAD_ID, turnId: "turn-1" as never, text: "Describe",
      images: [{ artifact: { schemaVersion: 1, artifactId: `sha256:${hex}`, hash: `sha256:${hex}`, threadId: FIXTURE_THREAD_ID,
        relativePath: `threads/${FIXTURE_THREAD_ID}/artifacts/sha256/aa/${hex}.bin`, sizeBytes: 1 }, mediaType: "image/png", width: 1, height: 1, detail: "low" }],
    },
  };
}

describe("SegmentedThreadJournal", () => {
  it("creates manifest and first segment for a new thread", () => {
    const root = tempRoot();
    const journal = openJournal(root);

    expect(journal.readAll()).toEqual([]);
    expect(existsSync(threadJournalManifestPath(root, FIXTURE_THREAD_ID))).toBe(true);
    expect(existsSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001"))).toBe(true);
  });

  it("appends, reopens, and finds records across segment rotation", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    const second = factory.record({ type: "turn.queued", turnId: "turn-1" as never });
    const journal = openJournal(root, { maxSegmentRecords: 1 });

    expect(journal.append(first)).toEqual({ recordSequence: 1 });
    expect(journal.append(second)).toEqual({ recordSequence: 2 });
    expect(journal.barrier({ throughRecordSequence: 2 })).toEqual({ highestDurableRecordSequence: 2 });

    const reloaded = openJournal(root, { maxSegmentRecords: 1 });
    expect(reloaded.readAll()).toEqual([first, second]);
    expect(reloaded.findByRecordId(first.recordId)).toEqual(first);
    expect(reloaded.findByCommandId(second.causationId.type === "command" ? second.causationId.id : "" as never)).toEqual(second);
    expect(existsSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000002"))).toBe(true);
  });

  it("durably publishes v2 before image bytes and preserves it through rotation, barriers and reopen", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    const events: string[] = [];
    const manifestPath = threadJournalManifestPath(root, FIXTURE_THREAD_ID);
    let upgraded = false;
    const journal = openJournal(root, {
      maxSegmentRecords: 1,
      durabilityHooks: {
        rename(from, to) {
          const manifest = JSON.parse(readFileSync(from, "utf8"));
          if (manifest.schemaVersion === 2 && !upgraded) {
            events.push("publish-v2");
            expect(readFileSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000002"), "utf8")).not.toContain("images");
            upgraded = true;
          }
          renameSync(from, to);
        },
        syncDirectory() {
          if (upgraded && !events.includes("sync-v2-directory")) {
            events.push("sync-v2-directory");
            expect(JSON.parse(readFileSync(manifestPath, "utf8")).schemaVersion).toBe(2);
            expect(existsSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000003"))).toBe(false);
          }
        },
      },
    });
    const records = [factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: "turn-1" as never }), factory.record(imagePayload())];
    journal.append(records[0]!);
    journal.append(records[1]!);
    expect(JSON.parse(readFileSync(manifestPath, "utf8")).schemaVersion).toBe(1);
    journal.append(records[2]!);
    expect(events).toEqual(["publish-v2", "sync-v2-directory"]);
    journal.barrier({ throughRecordSequence: 3 });
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.schemaVersion).toBe(2);
    expect(manifest.segments.map((segment: { schemaVersion: number }) => segment.schemaVersion)).toEqual([1, 1, 1]);
    expect(openJournal(root).readAll()).toEqual(records);

    const olderManifestParser = (value: typeof manifest) => {
      if (value.schemaVersion !== 1 || value.kind !== "nexora.threadJournal.manifest" || value.layout !== "jsonl-segments") throw new Error("Unsupported journal manifest");
    };
    expect(() => olderManifestParser(manifest)).toThrow("Unsupported journal manifest");
  });

  it.each(["file-sync", "rename", "directory-sync"])("does not append image lines when the v2 manifest upgrade fails at %s", (stage) => {
    const root = tempRoot();
    const factory = createRecordFactory();
    let failUpgrade = false;
    const journal = openJournal(root, { durabilityHooks: {
      syncFile(filePath) {
        if (failUpgrade && stage === "file-sync" && filePath.includes("journal.manifest")) throw new Error("upgrade sync failed");
      },
      rename(from, to) {
        if (failUpgrade && stage === "rename") throw new Error("upgrade rename failed");
        renameSync(from, to);
      },
      syncDirectory() {
        if (failUpgrade && stage === "directory-sync") throw new Error("upgrade directory sync failed");
      },
    } });
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    const queued = factory.record({ type: "turn.queued", turnId: "turn-1" as never });
    journal.append(first);
    journal.append(queued);
    failUpgrade = true;
    expect(() => journal.append(factory.record(imagePayload()))).toThrow(ThreadJournalTerminalFailureError);
    expect(readFileSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001"), "utf8")).not.toContain("images");
    expect(JSON.parse(readFileSync(threadJournalManifestPath(root, FIXTURE_THREAD_ID), "utf8")).schemaVersion).toBe(stage === "directory-sync" ? 2 : 1);
    expect(openJournal(root).readAll()).toEqual([first, queued]);
    expect(() => journal.readAll()).toThrow(ThreadJournalTerminalFailureError);
  });

  it("reopens a v2 text-only crash window without forcing image records", () => {
    const root = tempRoot();
    const journal = openJournal(root);
    const first = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    journal.append(first);
    const manifestPath = threadJournalManifestPath(root, FIXTURE_THREAD_ID);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, schemaVersion: 2 }));
    const reopened = openJournal(root);
    expect(reopened.readAll()).toEqual([first]);
    reopened.barrier({ throughRecordSequence: 1 });
    expect(JSON.parse(readFileSync(manifestPath, "utf8")).schemaVersion).toBe(2);
  });

  it.each([
    { type: "modelItem.appended", empty: false },
    { type: "modelItem.appended", empty: true },
    { type: "turn.steerQueued", empty: false },
    { type: "turn.steerQueued", empty: true },
  ] as const)("rejects $type image fields under v1 before modifying a recoverable segment tail (empty=$empty)", ({ type, empty }) => {
    const root = tempRoot();
    const factory = createRecordFactory();
    openJournal(root);
    const payload = imagePayload();
    const item = empty ? { ...payload.item, images: [] } : payload.item;
    const records = [factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: item.turnId }),
      factory.record(type === "turn.steerQueued" ? { type, turnId: item.turnId, item } : { type, item })];
    expect(() => replayThread(records)).not.toThrow();
    const segmentPath = threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001");
    const bytes = `${records.map((record) => JSON.stringify(record)).join("\n")}\n{partial`;
    const manifestPath = threadJournalManifestPath(root, FIXTURE_THREAD_ID);
    const manifestBytes = readFileSync(manifestPath, "utf8");
    writeFileSync(segmentPath, bytes);
    expect(() => openJournal(root)).toThrow(expect.objectContaining({
      message: "Segmented thread journal failed to load",
      cause: expect.objectContaining({ message: "Image records require journal manifest schema version 2" }),
    }));
    expect(readFileSync(segmentPath, "utf8")).toBe(bytes);
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestBytes);
  });

  it.each(["modelItem.appended", "turn.steerQueued"] as const)("upgrades to v2 for empty %s image fields and reopens them", (type) => {
    const root = tempRoot();
    const journal = openJournal(root);
    const factory = createRecordFactory();
    const item = { ...imagePayload().item, images: [] };
    const records = [factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: item.turnId }),
      factory.record(type === "turn.steerQueued" ? { type, turnId: item.turnId, item } : { type, item })];
    records.forEach((record) => journal.append(record));
    journal.barrier({ throughRecordSequence: records.length });
    expect(JSON.parse(readFileSync(threadJournalManifestPath(root, FIXTURE_THREAD_ID), "utf8")).schemaVersion).toBe(2);
    expect(openJournal(root).readAll()).toEqual(records);
  });

  it.each([
    { type: "modelItem.appended", schemaVersion: 1 },
    { type: "modelItem.appended", schemaVersion: 2 },
    { type: "turn.steerQueued", schemaVersion: 1 },
    { type: "turn.steerQueued", schemaVersion: 2 },
  ] as const)("rejects malformed $type images before writing or upgrading v$schemaVersion", ({ type, schemaVersion }) => {
    const root = tempRoot();
    const factory = createRecordFactory();
    openJournal(root);
    const manifestPath = threadJournalManifestPath(root, FIXTURE_THREAD_ID);
    if (schemaVersion === 2) {
      writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), schemaVersion }));
    }
    const journal = openJournal(root);
    journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));
    journal.append(factory.record({ type: "turn.queued", turnId: "turn-1" as never }));
    const payload = imagePayload();
    const item = { ...payload.item, images: [{ ...payload.item.images![0]!, width: 0 }] };
    const segmentPath = threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001");
    const segmentBefore = readFileSync(segmentPath);
    const manifestBefore = readFileSync(manifestPath);

    expect(() => journal.append(factory.record(type === "turn.steerQueued"
      ? { type, turnId: item.turnId, item } : { type, item }))).toThrow(expect.objectContaining({
      cause: expect.objectContaining({ message: "Invalid ArtifactReference in record" }),
    }));

    expect(readFileSync(segmentPath)).toEqual(segmentBefore);
    expect(readFileSync(manifestPath)).toEqual(manifestBefore);
  });

  it.each(["modelItem.appended", "turn.steerQueued"] as const)("rejects malformed v2 %s images before repairing a tail or readonly export", (type) => {
    const root = tempRoot();
    const factory = createRecordFactory();
    openJournal(root);
    const payload = imagePayload();
    const item = { ...payload.item, images: [{ ...payload.item.images![0]!, width: 0 }] };
    const records = [factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: item.turnId }),
      factory.record(type === "turn.steerQueued" ? { type, turnId: item.turnId, item } : { type, item })];
    const manifestPath = threadJournalManifestPath(root, FIXTURE_THREAD_ID);
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")),
      schemaVersion: 2, highestDurableRecordSequence: records.length }));
    const manifestBefore = readFileSync(manifestPath);
    const segmentPath = threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001");
    const segmentBytes = `${records.map((record) => JSON.stringify(record)).join("\n")}\n{partial`;
    writeFileSync(segmentPath, segmentBytes);
    const invalidImage = expect.objectContaining({
      cause: expect.objectContaining({ message: "Invalid ArtifactReference in record" }),
    });

    expect(() => openJournal(root)).toThrow(invalidImage);
    expect(() => SegmentedThreadJournal.readRecords(FIXTURE_THREAD_ID, root,
      { stateDirectoryHooks: testStateDirectoryHooks })).toThrow(invalidImage);
    expect(() => SegmentedThreadJournal.readRecords(FIXTURE_THREAD_ID, root,
      { durableOnly: true, stateDirectoryHooks: testStateDirectoryHooks })).toThrow(invalidImage);

    expect(readFileSync(segmentPath, "utf8")).toBe(segmentBytes);
    expect(readFileSync(manifestPath)).toEqual(manifestBefore);
  });

  it("rejects known credential fields in a stored prefix before readonly export or tail repair", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    openJournal(root);
    const created = factory.record({ type: "thread.created", configRevision: "config-1" });
    const stored = { ...created, payload: { ...created.payload, apiKey: "dummy-secret" } };
    const manifestPath = threadJournalManifestPath(root, FIXTURE_THREAD_ID);
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), highestDurableRecordSequence: 1 }));
    const manifestBefore = readFileSync(manifestPath);
    const segmentPath = threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001");
    const bytes = `${JSON.stringify(stored)}\n{partial`;
    writeFileSync(segmentPath, bytes);
    const forbidden = expect.objectContaining({ cause: expect.objectContaining({ message: expect.stringContaining("forbidden credential field") }) });
    expect(() => openJournal(root)).toThrow(forbidden);
    expect(() => SegmentedThreadJournal.readRecords(FIXTURE_THREAD_ID, root,
      { durableOnly: true, stateDirectoryHooks: testStateDirectoryHooks })).toThrow(forbidden);
    expect(readFileSync(segmentPath, "utf8")).toBe(bytes);
    expect(readFileSync(manifestPath)).toEqual(manifestBefore);
  });

  it("syncs every segment covered by a barrier", () => {
    const root = tempRoot();
    const syncFiles: string[] = [];
    const factory = createRecordFactory();
    const journal = openJournal(root, {
      durabilityHooks: {
        syncDirectory() {},
        syncFile(filePath) { syncFiles.push(path.basename(filePath)); },
      },
      maxSegmentRecords: 1,
    });
    journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));
    journal.append(factory.record({ type: "thread.archived" }));
    syncFiles.length = 0;

    expect(journal.barrier({ throughRecordSequence: 2 })).toEqual({ highestDurableRecordSequence: 2 });

    expect(syncFiles).toContain("0000000000000001.jsonl");
    expect(syncFiles).toContain("0000000000000002.jsonl");
  });

  it("recovers empty unpublished orphan segments but rejects non-empty ones", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    openJournal(root, { maxSegmentRecords: 1 });
    writeFileSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000002"), "", { mode: 0o600 });
    const journal = openJournal(root, { maxSegmentRecords: 1 });
    journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));
    expect(() => journal.append(factory.record({ type: "thread.archived" }))).not.toThrow();

    const root2 = tempRoot();
    openJournal(root2, { maxSegmentRecords: 1 });
    writeFileSync(threadJournalSegmentPath(root2, FIXTURE_THREAD_ID, "0000000000000002"), "orphan\n", { mode: 0o600 });
    const failed = openJournal(root2, { maxSegmentRecords: 1 });
    const failedFactory = createRecordFactory();
    failed.append(failedFactory.record({ type: "thread.created", configRevision: "config-1" }));
    expect(() => failed.append(failedFactory.record({ type: "thread.archived" }))).toThrow(ThreadJournalTerminalFailureError);
  });

  it("fails closed when manifest durable watermark exceeds recovered records", () => {
    const root = tempRoot();
    openJournal(root);
    const manifestPath = threadJournalManifestPath(root, FIXTURE_THREAD_ID);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, highestDurableRecordSequence: 1 }));

    expect(() => openJournal(root)).toThrow(ThreadJournalTerminalFailureError);
  });

  it("rotates when the active segment exceeds the byte limit", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    const journal = openJournal(root, { maxSegmentBytes: 10 });

    journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));
    journal.append(factory.record({ type: "thread.archived" }));

    expect(existsSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000002"))).toBe(true);
  });

  it("recovers an unterminated active segment tail", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    const second = factory.record({ type: "thread.archived" });
    const journal = openJournal(root);
    journal.append(first);
    writeFileSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001"), `${JSON.stringify(first)}\n${JSON.stringify(second).slice(0, 8)}`);

    const reloaded = openJournal(root);

    expect(reloaded.readAll()).toEqual([first]);
    expect(readFileSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001"), "utf8")).toBe(`${JSON.stringify(first)}\n`);
  });

  it("fails closed on closed segment tails and corrupt manifests", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    const journal = openJournal(root, { maxSegmentRecords: 1 });
    journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));
    journal.append(factory.record({ type: "thread.archived" }));
    writeFileSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001"), "{bad");
    expect(() => openJournal(root, { maxSegmentRecords: 1 })).toThrow(ThreadJournalTerminalFailureError);

    const root2 = tempRoot();
    openJournal(root2);
    writeFileSync(threadJournalManifestPath(root2, FIXTURE_THREAD_ID), "not-json");
    expect(() => openJournal(root2)).toThrow(ThreadJournalTerminalFailureError);
  });

  it("rejects segment symlinks and sticky-fails on barrier faults", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    let syncDirectoryCalls = 0;
    const journal = openJournal(root, {
      durabilityHooks: { syncDirectory() { if (++syncDirectoryCalls > 2) throw new Error("sync failed"); } },
    });
    const record = factory.record({ type: "thread.created", configRevision: "config-1" });
    journal.append(record);
    expect(() => journal.barrier({ throughRecordSequence: 1 })).toThrow(ThreadJournalTerminalFailureError);
    expect(() => journal.readAll()).toThrow(ThreadJournalTerminalFailureError);

    const root2 = tempRoot();
    openJournal(root2);
    rmSync(threadJournalSegmentsDirectoryPath(root2, FIXTURE_THREAD_ID), { recursive: true, force: true });
    symlinkSync(tempRoot(), threadJournalSegmentsDirectoryPath(root2, FIXTURE_THREAD_ID), "dir");
    expect(() => openJournal(root2)).toThrow(ThreadJournalTerminalFailureError);
  });
});
