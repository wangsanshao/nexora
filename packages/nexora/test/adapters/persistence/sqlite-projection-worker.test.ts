import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { JsonlThreadJournal } from "../../../src/adapters/persistence/jsonl-thread-journal.js";
import { SqliteProjectionStore } from "../../../src/adapters/persistence/sqlite-projection-store.js";
import { ThreadProjectionSync } from "../../../src/application/projection/thread-projection-sync.js";
import { replayThread } from "../../../src/domain/reducer.js";
import { turnId } from "../../../src/domain/model.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../../domain/record-fixture.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "./test-state-directory-hooks.js";

const workerUrl = new URL("../../../dist/adapters/persistence/sqlite-projection-worker.js", import.meta.url);
const workerBuilt = existsSync(workerUrl);

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-projection-worker-"));
  roots.push(root);
  return root;
}

function databasePath(): string {
  return path.join(tempRoot(), "projection.sqlite");
}

function records() {
  const factory = createRecordFactory();
  const current = turnId("turn-1");
  return [
    factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "turn.queued", turnId: current }),
    factory.record({ type: "turn.phaseChanged", turnId: current, from: "queued", to: "preparing" }),
  ];
}

describe.runIf(workerBuilt)("SqliteProjectionStore worker boundary", () => {
  it("projects through a dedicated worker and persists across worker restarts", async () => {
    const file = databasePath();
    const batch = records();
    const store = await SqliteProjectionStore.open({ databasePath: file, workerUrl, shutdownTimeoutMs: 1_000 });
    try {
      expect(await store.diagnostics()).toEqual({ schemaVersion: 1, journalMode: "wal" });
      await store.applyConfirmed(batch, batch.length);

      expect(await store.getWatermark(FIXTURE_THREAD_ID)).toBe(3);
      expect((await store.readThread(FIXTURE_THREAD_ID))?.state).toEqual(replayThread(batch));
    } finally {
      await store.close();
    }

    const reopened = await SqliteProjectionStore.open({ databasePath: file, workerUrl, shutdownTimeoutMs: 1_000 });
    try {
      expect(await reopened.getWatermark(FIXTURE_THREAD_ID)).toBe(3);
      await reopened.rebuild(FIXTURE_THREAD_ID, batch.slice(0, 1));
      expect(await reopened.getWatermark(FIXTURE_THREAD_ID)).toBe(1);
    } finally {
      await reopened.close();
    }
  });

  it("never projects records beyond the journal barrier acknowledgement", async () => {
    const root = tempRoot();
    const journal = new JsonlThreadJournal(FIXTURE_THREAD_ID, path.join(root, "journal.jsonl"), {
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
    });
    const batch = records();
    for (const record of batch.slice(0, 2)) {
      journal.append(record);
    }
    const ack = journal.barrier({ throughRecordSequence: 2 });
    expect(ack.highestDurableRecordSequence).toBe(2);

    const store = await SqliteProjectionStore.open({ databasePath: path.join(root, "projection.sqlite"), workerUrl, shutdownTimeoutMs: 1_000 });
    try {
      await expect(store.applyConfirmed(batch, ack.highestDurableRecordSequence)).rejects.toThrow("cannot advance beyond confirmedThrough");
      expect(await store.getWatermark(FIXTURE_THREAD_ID)).toBe(0);

      journal.append(batch[2]!);
      const confirmed = journal.barrier({ throughRecordSequence: 3 }).highestDurableRecordSequence;
      await store.applyConfirmed(batch, confirmed);
      expect(await store.getWatermark(FIXTURE_THREAD_ID)).toBe(3);
      expect(await store.readThread(FIXTURE_THREAD_ID)).toMatchObject({ watermark: 3 });
    } finally {
      await store.close();
    }
  });

  it("catches a journal lagging projection up through ThreadProjectionSync", async () => {
    const root = tempRoot();
    const journal = new JsonlThreadJournal(FIXTURE_THREAD_ID, path.join(root, "journal.jsonl"), {
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
    });
    const batch = records();
    for (const record of batch.slice(0, 2)) {
      journal.append(record);
    }
    journal.barrier({ throughRecordSequence: 2 });

    const store = await SqliteProjectionStore.open({ databasePath: path.join(root, "projection.sqlite"), workerUrl, shutdownTimeoutMs: 1_000 });
    try {
      const sync = new ThreadProjectionSync({ journal, projectionStore: store });
      await expect(sync.sync(FIXTURE_THREAD_ID)).resolves.toEqual({ outcome: "applied", watermark: 2, appliedRecords: 2 });
      await expect(sync.sync(FIXTURE_THREAD_ID)).resolves.toEqual({ outcome: "current", watermark: 2, appliedRecords: 0 });

      journal.append(batch[2]!);
      journal.barrier({ throughRecordSequence: 3 });
      await expect(sync.sync(FIXTURE_THREAD_ID)).resolves.toEqual({ outcome: "applied", watermark: 3, appliedRecords: 1 });
      expect((await store.readThread(FIXTURE_THREAD_ID))?.state.thread.lastRecordSequence).toBe(3);
    } finally {
      await store.close();
    }
  });

  it("rejects calls after a clean worker shutdown", async () => {
    const store = await SqliteProjectionStore.open({ databasePath: databasePath(), workerUrl, shutdownTimeoutMs: 1_000 });
    await store.close();

    await expect(store.getWatermark(FIXTURE_THREAD_ID)).rejects.toThrow("closed");
  });
});
