import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SegmentedThreadJournal } from "../../../src/adapters/persistence/segmented-thread-journal.js";
import { threadJournalManifestPath, threadJournalSegmentPath, threadJournalSegmentsDirectoryPath } from "../../../src/adapters/persistence/state-directory.js";
import { ThreadJournalTerminalFailureError } from "../../../src/ports/thread-journal.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../../domain/record-fixture.js";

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

describe("SegmentedThreadJournal", () => {
  it("creates manifest and first segment for a new thread", () => {
    const root = tempRoot();
    const journal = new SegmentedThreadJournal(FIXTURE_THREAD_ID, root);

    expect(journal.readAll()).toEqual([]);
    expect(existsSync(threadJournalManifestPath(root, FIXTURE_THREAD_ID))).toBe(true);
    expect(existsSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001"))).toBe(true);
  });

  it("appends, reopens, and finds records across segment rotation", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    const second = factory.record({ type: "turn.queued", turnId: "turn-1" as never });
    const journal = new SegmentedThreadJournal(FIXTURE_THREAD_ID, root, { maxSegmentRecords: 1 });

    expect(journal.append(first)).toEqual({ recordSequence: 1 });
    expect(journal.append(second)).toEqual({ recordSequence: 2 });
    expect(journal.barrier({ throughRecordSequence: 2 })).toEqual({ highestDurableRecordSequence: 2 });

    const reloaded = new SegmentedThreadJournal(FIXTURE_THREAD_ID, root, { maxSegmentRecords: 1 });
    expect(reloaded.readAll()).toEqual([first, second]);
    expect(reloaded.findByRecordId(first.recordId)).toEqual(first);
    expect(reloaded.findByCommandId(second.causationId.type === "command" ? second.causationId.id : "" as never)).toEqual(second);
    expect(existsSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000002"))).toBe(true);
  });

  it("syncs every segment covered by a barrier", () => {
    const root = tempRoot();
    const syncFiles: string[] = [];
    const factory = createRecordFactory();
    const journal = new SegmentedThreadJournal(FIXTURE_THREAD_ID, root, {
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
    new SegmentedThreadJournal(FIXTURE_THREAD_ID, root, { maxSegmentRecords: 1 });
    writeFileSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000002"), "", { mode: 0o600 });
    const journal = new SegmentedThreadJournal(FIXTURE_THREAD_ID, root, { maxSegmentRecords: 1 });
    journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));
    expect(() => journal.append(factory.record({ type: "thread.archived" }))).not.toThrow();

    const root2 = tempRoot();
    new SegmentedThreadJournal(FIXTURE_THREAD_ID, root2, { maxSegmentRecords: 1 });
    writeFileSync(threadJournalSegmentPath(root2, FIXTURE_THREAD_ID, "0000000000000002"), "orphan\n", { mode: 0o600 });
    const failed = new SegmentedThreadJournal(FIXTURE_THREAD_ID, root2, { maxSegmentRecords: 1 });
    const failedFactory = createRecordFactory();
    failed.append(failedFactory.record({ type: "thread.created", configRevision: "config-1" }));
    expect(() => failed.append(failedFactory.record({ type: "thread.archived" }))).toThrow(ThreadJournalTerminalFailureError);
  });

  it("fails closed when manifest durable watermark exceeds recovered records", () => {
    const root = tempRoot();
    new SegmentedThreadJournal(FIXTURE_THREAD_ID, root);
    const manifestPath = threadJournalManifestPath(root, FIXTURE_THREAD_ID);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, highestDurableRecordSequence: 1 }));

    expect(() => new SegmentedThreadJournal(FIXTURE_THREAD_ID, root)).toThrow(ThreadJournalTerminalFailureError);
  });

  it("rotates when the active segment exceeds the byte limit", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    const journal = new SegmentedThreadJournal(FIXTURE_THREAD_ID, root, { maxSegmentBytes: 10 });

    journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));
    journal.append(factory.record({ type: "thread.archived" }));

    expect(existsSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000002"))).toBe(true);
  });

  it("recovers an unterminated active segment tail", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    const second = factory.record({ type: "thread.archived" });
    const journal = new SegmentedThreadJournal(FIXTURE_THREAD_ID, root);
    journal.append(first);
    writeFileSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001"), `${JSON.stringify(first)}\n${JSON.stringify(second).slice(0, 8)}`);

    const reloaded = new SegmentedThreadJournal(FIXTURE_THREAD_ID, root);

    expect(reloaded.readAll()).toEqual([first]);
    expect(readFileSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001"), "utf8")).toBe(`${JSON.stringify(first)}\n`);
  });

  it("fails closed on closed segment tails and corrupt manifests", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    const journal = new SegmentedThreadJournal(FIXTURE_THREAD_ID, root, { maxSegmentRecords: 1 });
    journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));
    journal.append(factory.record({ type: "thread.archived" }));
    writeFileSync(threadJournalSegmentPath(root, FIXTURE_THREAD_ID, "0000000000000001"), "{bad");
    expect(() => new SegmentedThreadJournal(FIXTURE_THREAD_ID, root, { maxSegmentRecords: 1 })).toThrow(ThreadJournalTerminalFailureError);

    const root2 = tempRoot();
    new SegmentedThreadJournal(FIXTURE_THREAD_ID, root2);
    writeFileSync(threadJournalManifestPath(root2, FIXTURE_THREAD_ID), "not-json");
    expect(() => new SegmentedThreadJournal(FIXTURE_THREAD_ID, root2)).toThrow(ThreadJournalTerminalFailureError);
  });

  it("rejects segment symlinks and sticky-fails on barrier faults", () => {
    const root = tempRoot();
    const factory = createRecordFactory();
    let syncDirectoryCalls = 0;
    const journal = new SegmentedThreadJournal(FIXTURE_THREAD_ID, root, {
      durabilityHooks: { syncDirectory() { if (++syncDirectoryCalls > 2) throw new Error("sync failed"); } },
    });
    const record = factory.record({ type: "thread.created", configRevision: "config-1" });
    journal.append(record);
    expect(() => journal.barrier({ throughRecordSequence: 1 })).toThrow(ThreadJournalTerminalFailureError);
    expect(() => journal.readAll()).toThrow(ThreadJournalTerminalFailureError);

    const root2 = tempRoot();
    new SegmentedThreadJournal(FIXTURE_THREAD_ID, root2);
    rmSync(threadJournalSegmentsDirectoryPath(root2, FIXTURE_THREAD_ID), { recursive: true, force: true });
    symlinkSync(tempRoot(), threadJournalSegmentsDirectoryPath(root2, FIXTURE_THREAD_ID), "dir");
    expect(() => new SegmentedThreadJournal(FIXTURE_THREAD_ID, root2)).toThrow(ThreadJournalTerminalFailureError);
  });
});
