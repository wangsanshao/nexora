import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { InMemoryProjectionStore } from "../../../src/adapters/persistence/in-memory-projection-store.js";
import { createProductionThreadStorage } from "../../../src/adapters/persistence/production-thread-storage.js";
import {
  threadArtifactDirectoryPath,
  threadDirectoryPath,
  threadFencingGenerationPath,
  threadJournalManifestPath,
  threadJournalPath,
  threadJournalSegmentPath,
  threadLockRepairEvidenceDirectoryPath,
} from "../../../src/adapters/persistence/state-directory.js";
import { runThreadGc } from "../../../src/application/maintenance/thread-gc.js";
import { modelItemId, threadId, turnId } from "../../../src/domain/model.js";
import { PNG_IMAGE } from "../../fixtures/image-input-fixture.js";
import type { ThreadRecord } from "../../../src/domain/records.js";
import { createRecordFactory } from "../../domain/record-fixture.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../../adapters/persistence/test-state-directory-hooks.js";

const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const day = 24 * 60 * 60 * 1000;
const orphanHex = createHash("sha256").update("orphan").digest("hex");
const orphanRelativePath = path.join("sha256", orphanHex.slice(0, 2), `${orphanHex}.bin`);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-gc-"));
  roots.push(root);
  return root;
}

interface SeedOptions {
  readonly archivedAt?: string;
  readonly artifact?: boolean;
  readonly orphanArtifact?: boolean;
  readonly locked?: boolean;
  readonly lockEvidenceAt?: number;
  readonly imagePayload?: "modelItem.appended" | "turn.steerQueued";
  readonly journalLayout?: "manifested-segments" | "legacy-jsonl";
}

async function seedThread(
  stateRoot: string,
  store: InMemoryProjectionStore,
  id: ReturnType<typeof threadId>,
  options: SeedOptions = {},
): Promise<{ readonly artifactHash?: string }> {
  const storage = createProductionThreadStorage({
    threadId: id,
    stateRoot,
    ownerLabel: "gc-test",
    durabilityHooks: testDurabilityHooks,
    stateDirectoryHooks: testStateDirectoryHooks,
    artifactLimits: { minFreeBytes: 0 },
    ...(options.journalLayout ? { journalLayout: options.journalLayout } : {}),
  });
  const factory = createRecordFactory({ thread: id });
  const records: ThreadRecord[] = [factory.record({ type: "thread.created", configRevision: "config-1" })];
  let artifactHash: string | undefined;
  try {
    if (options.artifact) {
      const reference = await storage.artifactStore.put({ threadId: id, content: Buffer.from("kept") });
      artifactHash = reference.hash;
      records.push(factory.record({ type: "artifact.referenced", reference }));
    }
    if (options.imagePayload) {
      const reference = await storage.artifactStore.put({ threadId: id, content: PNG_IMAGE });
      artifactHash = reference.hash;
      const currentTurn = turnId("turn-image");
      records.push(factory.record({ type: "turn.queued", turnId: currentTurn }));
      const item = { itemType: "user_message" as const, itemId: modelItemId("image-message"), threadId: id,
        turnId: currentTurn, text: "Describe", images: [{ artifact: reference, mediaType: "image/png" as const,
          width: 1, height: 1, detail: "low" as const }] };
      records.push(options.imagePayload === "modelItem.appended"
        ? factory.record({ type: "modelItem.appended", item })
        : factory.record({ type: "turn.steerQueued", turnId: currentTurn, item }));
      const old = new Date(NOW - 10 * day);
      utimesSync(path.join(stateRoot, reference.relativePath), old, old);
    }
    if (options.orphanArtifact) {
      const reference = await storage.artifactStore.put({ threadId: id, content: Buffer.from("orphan") });
      const old = new Date(NOW - 10 * day);
      utimesSync(path.join(stateRoot, reference.relativePath), old, old);
    }
    if (options.archivedAt) {
      records.push({ ...factory.record({ type: "thread.archived" }), recordedAt: options.archivedAt });
    }
    for (const record of records) {
      await storage.journal.append(record);
    }
    await storage.journal.barrier({ throughRecordSequence: records.at(-1)!.recordSequence });
  } finally {
    await storage.journal.close();
  }
  store.applyConfirmed(records, records.at(-1)!.recordSequence);

  const threadDirectory = threadDirectoryPath(stateRoot, id);
  if (options.locked) {
    mkdirSync(path.join(threadDirectory, ".nexora-lock"), { mode: 0o700 });
  }
  if (options.lockEvidenceAt !== undefined) {
    const evidence = threadLockRepairEvidenceDirectoryPath(stateRoot, id);
    mkdirSync(evidence, { recursive: true, mode: 0o700 });
    utimesSync(evidence, new Date(options.lockEvidenceAt), new Date(options.lockEvidenceAt));
  }
  return { ...(artifactHash ? { artifactHash } : {}) };
}

function gcOptions(stateRoot: string, store: InMemoryProjectionStore, overrides: Record<string, unknown> = {}) {
  return {
    stateRoot,
    projectionStore: store,
    now: () => NOW,
    stateDirectoryHooks: testStateDirectoryHooks,
    durabilityHooks: testDurabilityHooks,
    ...overrides,
  };
}

describe("runThreadGc", () => {
  it("deletes archived Threads past the TTL and skips locked ones", async () => {
    const stateRoot = tempRoot();
    const store = new InMemoryProjectionStore({ now: () => NOW });
    const old = threadId("thread-old");
    const recent = threadId("thread-recent");
    const locked = threadId("thread-locked");
    await seedThread(stateRoot, store, old, { archivedAt: new Date(NOW - 40 * day).toISOString() });
    await seedThread(stateRoot, store, recent, { archivedAt: new Date(NOW - 1 * day).toISOString() });
    await seedThread(stateRoot, store, locked, { archivedAt: new Date(NOW - 40 * day).toISOString(), locked: true });

    const report = await runThreadGc(gcOptions(stateRoot, store));

    expect(report.threadsDeleted).toEqual([old]);
    expect(report.skippedLocked).toEqual([locked]);
    expect(existsSync(threadDirectoryPath(stateRoot, old))).toBe(false);
    expect(existsSync(threadDirectoryPath(stateRoot, recent))).toBe(true);
    expect(store.listThreads().map((thread) => thread.threadId)).toEqual([locked, recent]);
  });

  it("reconciles projection rows whose journal is already gone", async () => {
    const stateRoot = tempRoot();
    const store = new InMemoryProjectionStore({ now: () => NOW });
    const orphanRow = threadId("thread-orphan-row");
    const record = createRecordFactory({ thread: orphanRow }).record({ type: "thread.created", configRevision: "config-1" });
    store.applyConfirmed([record], 1);

    const report = await runThreadGc(gcOptions(stateRoot, store));

    expect(report.projectionRowsReconciled).toBe(1);
    expect(store.listThreads()).toEqual([]);
  });

  it("removes orphan artifacts after the grace period and keeps referenced ones", async () => {
    const stateRoot = tempRoot();
    const store = new InMemoryProjectionStore({ now: () => NOW });
    const id = threadId("thread-artifacts");
    const { artifactHash } = await seedThread(stateRoot, store, id, { artifact: true, orphanArtifact: true });

    const report = await runThreadGc(gcOptions(stateRoot, store));

    expect(report.artifactsDeleted).toBe(1);
    expect(report.artifactBytesReclaimed).toBe(6);
    expect(store.listThreads()).toHaveLength(1);
    const artifactDirectory = threadArtifactDirectoryPath(stateRoot, id);
    const orphan = path.join(artifactDirectory, orphanRelativePath);
    const kept = path.join(artifactDirectory, `sha256/${String(artifactHash).slice(7, 9)}/${String(artifactHash).slice(7)}.bin`);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  });

  it.each(["modelItem.appended", "turn.steerQueued"] as const)("keeps embedded image roots from %s without artifact reference records", async (imagePayload) => {
    const stateRoot = tempRoot();
    const store = new InMemoryProjectionStore({ now: () => NOW });
    const id = threadId("thread-image-root");
    const { artifactHash } = await seedThread(stateRoot, store, id, { imagePayload, orphanArtifact: true });

    const report = await runThreadGc(gcOptions(stateRoot, store));

    expect(report.artifactsDeleted).toBe(1);
    const hex = String(artifactHash).slice(7);
    expect(existsSync(path.join(threadArtifactDirectoryPath(stateRoot, id), "sha256", hex.slice(0, 2), `${hex}.bin`))).toBe(true);
  });

  it.each(["manifested-segments", "legacy-jsonl"] as const)("does not repair or publish %s journals during dry-run", async (journalLayout) => {
    const stateRoot = tempRoot();
    const store = new InMemoryProjectionStore({ now: () => NOW });
    const id = threadId("thread-dry-tail");
    await seedThread(stateRoot, store, id, { journalLayout, orphanArtifact: true });
    const manifestPath = threadJournalManifestPath(stateRoot, id);
    const journalPath = journalLayout === "manifested-segments"
      ? threadJournalSegmentPath(stateRoot, id, "0000000000000001") : threadJournalPath(stateRoot, id);
    appendFileSync(journalPath, "{unfinished");
    const before = readFileSync(journalPath);
    const manifestBefore = existsSync(manifestPath) ? readFileSync(manifestPath) : null;
    const threadDirectory = threadDirectoryPath(stateRoot, id);
    const entriesBefore = readdirSync(threadDirectory, { recursive: true }).sort();
    const fencingPath = threadFencingGenerationPath(stateRoot, id);
    const fencingBefore = existsSync(fencingPath) ? readFileSync(fencingPath) : null;
    const orphanPath = path.join(threadArtifactDirectoryPath(stateRoot, id), orphanRelativePath);
    const orphanBefore = { bytes: readFileSync(orphanPath), mtimeMs: statSync(orphanPath).mtimeMs };

    const report = await runThreadGc(gcOptions(stateRoot, store, { dryRun: true }));

    expect(report.artifactsDeleted).toBe(1);
    expect(readdirSync(threadDirectory, { recursive: true }).sort()).toEqual(entriesBefore);
    if (fencingBefore) expect(readFileSync(fencingPath)).toEqual(fencingBefore);
    expect(readFileSync(orphanPath)).toEqual(orphanBefore.bytes);
    expect(statSync(orphanPath).mtimeMs).toBe(orphanBefore.mtimeMs);
    expect(readFileSync(journalPath)).toEqual(before);
    if (manifestBefore) expect(readFileSync(manifestPath)).toEqual(manifestBefore);
    expect(existsSync(path.join(threadArtifactDirectoryPath(stateRoot, id), orphanRelativePath))).toBe(true);
  });

  it.each(["missing", "corrupt", "corrupt-segment"] as const)("keeps artifacts when the journal is %s", async (failure) => {
    const stateRoot = tempRoot();
    const store = new InMemoryProjectionStore({ now: () => NOW });
    const id = threadId("thread-journal-unreadable");
    await seedThread(stateRoot, store, id, { orphanArtifact: true });
    const manifestPath = threadJournalManifestPath(stateRoot, id);
    if (failure === "missing") rmSync(manifestPath);
    if (failure === "corrupt") writeFileSync(manifestPath, "not json");
    if (failure === "corrupt-segment") appendFileSync(threadJournalSegmentPath(stateRoot, id, "0000000000000001"), "not json\n");

    const report = await runThreadGc(gcOptions(stateRoot, store));

    expect(report.artifactsDeleted).toBe(0);
    expect(existsSync(path.join(threadArtifactDirectoryPath(stateRoot, id), orphanRelativePath))).toBe(true);
    if (failure === "missing") expect(existsSync(manifestPath)).toBe(false);
  });

  it.each([false, true])("rejects a symlink Thread root without changing external artifacts (dry-run %s)", async (dryRun) => {
    const stateRoot = tempRoot();
    const store = new InMemoryProjectionStore({ now: () => NOW });
    const id = threadId("thread-symlink-root");
    await seedThread(stateRoot, store, id, { orphanArtifact: true });
    const externalRoot = tempRoot();
    const externalThreads = path.join(externalRoot, "threads");
    renameSync(path.join(stateRoot, "threads"), externalThreads);
    symlinkSync(externalThreads, path.join(stateRoot, "threads"), "dir");
    const orphan = path.join(externalThreads, id, "artifacts", orphanRelativePath);
    const before = readFileSync(orphan);

    await expect(runThreadGc(gcOptions(stateRoot, store, { dryRun }))).rejects.toThrow("Thread root must not be a symlink");

    expect(readFileSync(orphan)).toEqual(before);
  });

  it.each([false, true])("keeps all artifacts and malformed v2 image tails unchanged (dry-run %s)", async (dryRun) => {
    const stateRoot = tempRoot();
    const store = new InMemoryProjectionStore({ now: () => NOW });
    const id = threadId("thread-malformed-images");
    await seedThread(stateRoot, store, id, { imagePayload: "modelItem.appended", orphanArtifact: true });
    const segmentPath = threadJournalSegmentPath(stateRoot, id, "0000000000000001");
    const records = readFileSync(segmentPath, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
    records.at(-1).payload.item.images[0].width = 0;
    const bytes = `${records.map((record) => JSON.stringify(record)).join("\n")}\n{partial`;
    writeFileSync(segmentPath, bytes);
    const manifestPath = threadJournalManifestPath(stateRoot, id);
    const manifestBefore = readFileSync(manifestPath);

    const report = await runThreadGc(gcOptions(stateRoot, store, { dryRun }));

    expect(report.artifactsDeleted).toBe(0);
    expect(readFileSync(segmentPath, "utf8")).toBe(bytes);
    expect(readFileSync(manifestPath)).toEqual(manifestBefore);
    expect(existsSync(path.join(threadArtifactDirectoryPath(stateRoot, id), orphanRelativePath))).toBe(true);
  });

  it.each([false, true])("skips an active writer without changing its artifacts, evidence or manifest (dry-run %s)", async (dryRun) => {
    const stateRoot = tempRoot();
    const store = new InMemoryProjectionStore({ now: () => NOW });
    const id = threadId("thread-active-writer");
    await seedThread(stateRoot, store, id, { orphanArtifact: true, lockEvidenceAt: NOW - 30 * day });
    const storage = createProductionThreadStorage({ threadId: id, stateRoot, ownerLabel: "active-writer",
      durabilityHooks: testDurabilityHooks, stateDirectoryHooks: testStateDirectoryHooks, artifactLimits: { minFreeBytes: 0 } });
    try {
      await storage.journal.readAll();
      const manifestBefore = readFileSync(threadJournalManifestPath(stateRoot, id));
      const report = await runThreadGc(gcOptions(stateRoot, store, { dryRun }));
      expect(report.skippedLocked).toEqual([id]);
      expect(report.artifactsDeleted).toBe(0);
      expect(report.lockEvidenceRemoved).toBe(0);
      expect(readFileSync(threadJournalManifestPath(stateRoot, id))).toEqual(manifestBefore);
      expect(existsSync(path.join(threadArtifactDirectoryPath(stateRoot, id), orphanRelativePath))).toBe(true);
      expect(existsSync(threadLockRepairEvidenceDirectoryPath(stateRoot, id))).toBe(true);
    } finally {
      await storage.journal.close();
    }
  });

  it("removes stale lock repair evidence", async () => {
    const stateRoot = tempRoot();
    const store = new InMemoryProjectionStore({ now: () => NOW });
    const id = threadId("thread-evidence");
    await seedThread(stateRoot, store, id, { lockEvidenceAt: NOW - 30 * day });

    const report = await runThreadGc(gcOptions(stateRoot, store));

    expect(report.lockEvidenceRemoved).toBe(1);
    expect(existsSync(threadLockRepairEvidenceDirectoryPath(stateRoot, id))).toBe(false);
  });

  it("only reports a plan in dry-run mode", async () => {
    const stateRoot = tempRoot();
    const store = new InMemoryProjectionStore({ now: () => NOW });
    const id = threadId("thread-dry");
    await seedThread(stateRoot, store, id, { archivedAt: new Date(NOW - 40 * day).toISOString() });

    const report = await runThreadGc(gcOptions(stateRoot, store, { dryRun: true }));

    expect(report.dryRun).toBe(true);
    expect(report.threadsDeleted).toEqual([id]);
    expect(existsSync(threadDirectoryPath(stateRoot, id))).toBe(true);
    expect(store.listThreads()).toHaveLength(1);
  });

  it("stops at the Thread budget and reports truncation", async () => {
    const stateRoot = tempRoot();
    const store = new InMemoryProjectionStore({ now: () => NOW });
    const first = threadId("thread-budget-a");
    const second = threadId("thread-budget-b");
    const archivedAt = new Date(NOW - 40 * day).toISOString();
    await seedThread(stateRoot, store, first, { archivedAt });
    await seedThread(stateRoot, store, second, { archivedAt });

    const report = await runThreadGc(gcOptions(stateRoot, store, { policy: { maxThreadsPerSweep: 1 } }));

    expect(report.truncated).toBe(true);
    expect(report.threadsDeleted).toHaveLength(1);
    expect(existsSync(threadDirectoryPath(stateRoot, first))).toBe(false);
    expect(existsSync(threadDirectoryPath(stateRoot, second))).toBe(true);
  });
});
