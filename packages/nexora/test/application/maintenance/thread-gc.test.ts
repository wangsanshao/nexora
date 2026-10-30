import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { InMemoryProjectionStore } from "../../../src/adapters/persistence/in-memory-projection-store.js";
import { createProductionThreadStorage } from "../../../src/adapters/persistence/production-thread-storage.js";
import {
  threadArtifactDirectoryPath,
  threadDirectoryPath,
  threadLockRepairEvidenceDirectoryPath,
} from "../../../src/adapters/persistence/state-directory.js";
import { runThreadGc } from "../../../src/application/maintenance/thread-gc.js";
import { threadId } from "../../../src/domain/model.js";
import type { ThreadRecord } from "../../../src/domain/records.js";
import { createRecordFactory } from "../../domain/record-fixture.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../../adapters/persistence/test-state-directory-hooks.js";

const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const day = 24 * 60 * 60 * 1000;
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
  if (options.orphanArtifact) {
    const directory = path.join(threadArtifactDirectoryPath(stateRoot, id), "sha256", "ab");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const orphan = path.join(directory, `${"ab".repeat(32)}.bin`);
    writeFileSync(orphan, "orphan", { mode: 0o600 });
    const old = new Date(NOW - 10 * day);
    utimesSync(orphan, old, old);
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
    const orphan = path.join(artifactDirectory, "sha256", "ab", `${"ab".repeat(32)}.bin`);
    const kept = path.join(artifactDirectory, `sha256/${String(artifactHash).slice(7, 9)}/${String(artifactHash).slice(7)}.bin`);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(kept)).toBe(true);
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
