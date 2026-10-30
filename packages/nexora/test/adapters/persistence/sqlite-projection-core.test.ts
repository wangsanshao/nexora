import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SqliteProjectionCore } from "../../../src/adapters/persistence/sqlite-projection-core.js";
import { replayThread } from "../../../src/domain/reducer.js";
import { modelItemId, recordId, samplingStepId, threadId, turnId } from "../../../src/domain/model.js";
import { isValidatedStepSnapshot } from "../../../src/domain/step-snapshot.js";
import type { ThreadRecord } from "../../../src/domain/records.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../../domain/record-fixture.js";
import { createStepSnapshotInput } from "../../fixtures/step-snapshot-fixture.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function databasePath(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-projection-"));
  roots.push(root);
  return path.join(root, "projection.sqlite");
}

function records(count: 1 | 2 | 3): ThreadRecord[] {
  const factory = createRecordFactory();
  const current = turnId("turn-1");
  const list: ThreadRecord[] = [factory.record({ type: "thread.created", configRevision: "config-1" })];
  if (count > 1) list.push(factory.record({ type: "turn.queued", turnId: current }));
  if (count > 2) list.push(factory.record({ type: "turn.phaseChanged", turnId: current, from: "queued", to: "preparing" }));
  return list;
}

describe("SqliteProjectionCore", () => {
  it("opens with WAL, foreign keys, a busy timeout and schema v1", async () => {
    const core = await SqliteProjectionCore.open({ databasePath: databasePath(), busyTimeoutMs: 250 });
    try {
      expect(core.diagnostics()).toEqual({
        schemaVersion: 1,
        journalMode: "wal",
        foreignKeys: 1,
        busyTimeoutMs: 250,
      });
    } finally {
      core.close();
    }
  });

  it("projects confirmed batches and matches reducer replay", async () => {
    const core = await SqliteProjectionCore.open({ databasePath: databasePath() });
    const batch = records(3);
    try {
      core.applyConfirmed(batch, 3);

      expect(core.getWatermark(FIXTURE_THREAD_ID)).toBe(3);
      expect(core.readThread(FIXTURE_THREAD_ID)).toEqual({
        threadId: FIXTURE_THREAD_ID,
        watermark: 3,
        state: replayThread(batch),
      });
      expect(core.readThread(threadId("thread-unknown"))).toBeNull();
    } finally {
      core.close();
    }
  });

  it("rehydrates validated StepSnapshot identity when reading", async () => {
    const core = await SqliteProjectionCore.open({ databasePath: databasePath() });
    const factory = createRecordFactory();
    const currentTurn = turnId("turn-1");
    const currentStep = samplingStepId("step-1");
    const batch: ThreadRecord[] = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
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
    ];
    try {
      core.applyConfirmed(batch, batch.length);

      const snapshot = core.readThread(FIXTURE_THREAD_ID)!;
      expect(isValidatedStepSnapshot(snapshot.state.samplingSteps[0]?.snapshot)).toBe(true);
    } finally {
      core.close();
    }
  });

  it("deletes one Thread projection without touching other Threads", async () => {
    const core = await SqliteProjectionCore.open({ databasePath: databasePath() });
    const first = createRecordFactory({ thread: threadId("thread-a") }).record({ type: "thread.created", configRevision: "config-1" });
    const second = createRecordFactory({ thread: threadId("thread-b") }).record({ type: "thread.created", configRevision: "config-1" });
    try {
      core.applyConfirmed([first], 1);
      core.applyConfirmed([second], 1);

      expect(core.deleteThread(threadId("thread-a"))).toBe(true);
      expect(core.readThread(threadId("thread-a"))).toBeNull();
      expect(core.getWatermark(threadId("thread-a"))).toBe(0);
      expect(core.listThreads().map((thread) => thread.threadId)).toEqual(["thread-b"]);
      expect(core.deleteThread(threadId("thread-a"))).toBe(false);

      // A fresh sequence restarts at 1 for the deleted Thread.
      core.applyConfirmed([{ ...first, recordId: recordId("fresh-a"), recordSequence: 1 }], 1);
      expect(core.getWatermark(threadId("thread-a"))).toBe(1);
    } finally {
      core.close();
    }
  });

  it("searches projected Thread text case-insensitively", async () => {
    let now = 1_000;
    const core = await SqliteProjectionCore.open({ databasePath: databasePath(), now: () => now });
    const firstFactory = createRecordFactory({ thread: threadId("thread-a") });
    const secondFactory = createRecordFactory({ thread: threadId("thread-b") });
    const first = [
      firstFactory.record({ type: "thread.created", configRevision: "config-1" }),
      firstFactory.record({ type: "turn.queued", turnId: turnId("turn-1") }),
      firstFactory.record({
        type: "modelItem.appended",
        item: { itemType: "user_message", itemId: modelItemId("a-1"), threadId: threadId("thread-a"), turnId: turnId("turn-1"), text: "Hello alpha" },
      }),
    ];
    const second = [
      secondFactory.record({ type: "thread.created", configRevision: "config-1" }),
      secondFactory.record({ type: "turn.queued", turnId: turnId("turn-1") }),
      secondFactory.record({
        type: "modelItem.appended",
        item: { itemType: "user_message", itemId: modelItemId("b-1"), threadId: threadId("thread-b"), turnId: turnId("turn-1"), text: "hello beta" },
      }),
    ];
    try {
      core.applyConfirmed(first, first.length);
      now = 2_000;
      core.applyConfirmed(second, second.length);

      const response = core.searchThreads({ query: "HELLO" });

      expect(response.truncated).toBe(false);
      expect(response.results.map((result) => result.threadId)).toEqual(["thread-b", "thread-a"]);
      expect(response.results[0]?.matches[0]?.snippet).toBe("hello beta");
      expect(core.searchThreads({ query: "missing" }).results).toEqual([]);
      expect(() => core.searchThreads({ query: "" })).toThrow("Search query");
    } finally {
      core.close();
    }
  });

  it("lists projected Threads newest first within the limit", async () => {
    let now = 1_000;
    const core = await SqliteProjectionCore.open({ databasePath: databasePath(), now: () => now });
    const first = createRecordFactory({ thread: threadId("thread-a") }).record({ type: "thread.created", configRevision: "config-1" });
    const second = createRecordFactory({ thread: threadId("thread-b") }).record({ type: "thread.created", configRevision: "config-1" });
    try {
      core.applyConfirmed([first], 1);
      now = 2_000;
      core.applyConfirmed([second], 1);

      expect(core.listThreads().map((thread) => thread.threadId)).toEqual(["thread-b", "thread-a"]);
      expect(core.listThreads({ limit: 1 }).map((thread) => thread.threadId)).toEqual(["thread-b"]);
      expect(core.listThreads()[0]).toMatchObject({
        threadId: "thread-b",
        watermark: 1,
        updatedAtMs: 2_000,
        lifecycle: "active",
        activeTurnId: null,
        archivedAt: null,
      });
      expect(() => core.listThreads({ limit: 0 })).toThrow("limit");
      expect(() => core.listThreads({ limit: 501 })).toThrow("limit");
    } finally {
      core.close();
    }
  });

  it("rejects unconfirmed records without mutating the projection", async () => {
    const core = await SqliteProjectionCore.open({ databasePath: databasePath() });
    const [first, second] = records(2);
    try {
      core.applyConfirmed([first!], 1);

      expect(() => core.applyConfirmed([second!], 1)).toThrow("cannot advance beyond confirmedThrough");
      expect(core.getWatermark(FIXTURE_THREAD_ID)).toBe(1);
    } finally {
      core.close();
    }
  });

  it("rejects gaps and mixed Threads without mutating the projection", async () => {
    const core = await SqliteProjectionCore.open({ databasePath: databasePath() });
    const [first, second] = records(2);
    try {
      core.applyConfirmed([first!], 1);

      expect(() => core.applyConfirmed([{ ...second!, recordSequence: 3 }], 3)).toThrow("expected recordSequence 2");
      expect(core.getWatermark(FIXTURE_THREAD_ID)).toBe(1);
      const other = createRecordFactory({ thread: threadId("thread-2") }).record({ type: "thread.created", configRevision: "config-1" });
      expect(() => core.applyConfirmed([second!, other], 3)).toThrow("one Thread");
      expect(core.getWatermark(FIXTURE_THREAD_ID)).toBe(1);
      expect(core.readThread(threadId("thread-2"))).toBeNull();
    } finally {
      core.close();
    }
  });

  it("caps batch size and per-record bytes", async () => {
    const core = await SqliteProjectionCore.open({ databasePath: databasePath() });
    const [first] = records(1);
    try {
      expect(() => core.applyConfirmed(Array.from({ length: 4_097 }, () => first!), 1)).toThrow("record cap");
      const oversized = { ...first!, correlationId: "x".repeat(1024 * 1024) } as ThreadRecord;
      expect(() => core.applyConfirmed([oversized], 1)).toThrow("byte cap");
      expect(core.getWatermark(FIXTURE_THREAD_ID)).toBe(0);
    } finally {
      core.close();
    }
  });

  it("rebuilds a Thread from journal records and clears with an empty journal", async () => {
    const core = await SqliteProjectionCore.open({ databasePath: databasePath() });
    const batch = records(3);
    try {
      core.applyConfirmed(batch, 3);

      core.rebuild(FIXTURE_THREAD_ID, batch.slice(0, 1));
      expect(core.getWatermark(FIXTURE_THREAD_ID)).toBe(1);
      expect(core.readThread(FIXTURE_THREAD_ID)?.state).toEqual(replayThread(batch.slice(0, 1)));

      core.rebuild(FIXTURE_THREAD_ID, []);
      expect(core.getWatermark(FIXTURE_THREAD_ID)).toBe(0);
      expect(core.readThread(FIXTURE_THREAD_ID)).toBeNull();
    } finally {
      core.close();
    }
  });

  it("starts empty after the database files are deleted and rebuilds from the journal", async () => {
    const file = databasePath();
    const batch = records(2);
    const first = await SqliteProjectionCore.open({ databasePath: file });
    first.applyConfirmed(batch, 2);
    first.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${file}${suffix}`, { force: true });
    }

    const reopened = await SqliteProjectionCore.open({ databasePath: file });
    try {
      expect(reopened.getWatermark(FIXTURE_THREAD_ID)).toBe(0);
      reopened.rebuild(FIXTURE_THREAD_ID, batch);
      expect(reopened.getWatermark(FIXTURE_THREAD_ID)).toBe(2);
      expect(reopened.readThread(FIXTURE_THREAD_ID)?.state).toEqual(replayThread(batch));
    } finally {
      reopened.close();
    }
  });

  it("rejects a projection schema newer than this runtime", async () => {
    const file = databasePath();
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(file);
    database.exec("PRAGMA user_version = 2");
    database.close();

    await expect(SqliteProjectionCore.open({ databasePath: file })).rejects.toThrow("newer than this runtime");
  });

  it("rejects calls after close", async () => {
    const core = await SqliteProjectionCore.open({ databasePath: databasePath() });
    core.close();
    core.close();

    expect(() => core.getWatermark(FIXTURE_THREAD_ID)).toThrow("closed");
  });

  it.runIf(process.platform !== "win32")("restricts database files to the current user", async () => {
    const file = databasePath();
    const core = await SqliteProjectionCore.open({ databasePath: file });
    try {
      core.applyConfirmed(records(1), 1);
      for (const suffix of ["", "-wal", "-shm"]) {
        expect(statSync(`${file}${suffix}`).mode & 0o077).toBe(0);
      }
    } finally {
      core.close();
    }
  });
});
