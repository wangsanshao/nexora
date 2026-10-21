import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { FencedThreadJournal, createFencedJsonlThreadJournal } from "../../../src/adapters/persistence/fenced-thread-journal.js";
import { threadId } from "../../../src/domain/model.js";
import type { ThreadRecord } from "../../../src/domain/records.js";
import { ThreadOwnershipLostError, type ThreadLockHandle, type ThreadLockManager, type ThreadLockOwnerRecord } from "../../../src/ports/thread-lock.js";
import { ThreadJournalTerminalFailureError, type JournalAppendAck, type JournalBarrierAck, type JournalBarrierRequest, type ThreadJournal } from "../../../src/ports/thread-journal.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../../domain/record-fixture.js";

class FakeLockHandle implements ThreadLockHandle {
  readonly owner: ThreadLockOwnerRecord = {
    schemaVersion: 1,
    threadId: FIXTURE_THREAD_ID,
    ownerToken: "owner-token",
    ownerLabel: "test",
    generation: 1,
    pid: process.pid,
    acquiredAt: "2026-01-01T00:00:00.000Z",
  };
  readonly threadDirectory = "/thread";
  readonly directorySyncSupported = true;
  released = false;
  lost = false;
  assertions = 0;

  assertOwned(): void {
    this.assertions += 1;
    if (this.lost) {
      throw new ThreadOwnershipLostError();
    }
  }

  withMutation<T>(operation: () => T): T {
    this.assertOwned();
    const result = operation();
    this.assertOwned();
    return result;
  }

  release(): void {
    this.assertOwned();
    this.released = true;
  }
}

class FakeLockManager implements ThreadLockManager {
  readonly handle = new FakeLockHandle();
  acquisitions = 0;

  acquire(): ThreadLockHandle {
    this.acquisitions += 1;
    return this.handle;
  }
}

class FakeJournal implements ThreadJournal {
  readonly records: ThreadRecord[] = [];

  readAll(): readonly ThreadRecord[] {
    return [...this.records];
  }

  append(record: ThreadRecord): JournalAppendAck {
    this.records.push(record);
    return { recordSequence: record.recordSequence };
  }

  barrier(request: JournalBarrierRequest): JournalBarrierAck {
    return { highestDurableRecordSequence: request.throughRecordSequence };
  }

  findByRecordId(): ThreadRecord | null {
    return null;
  }

  findByCommandId(): ThreadRecord | null {
    return null;
  }
}

describe("FencedThreadJournal", () => {
  it("factory rejects unsafe state paths and invokes Windows ACL hook", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "nexora-fenced-factory-"));
    const state = path.join(parent, "state");
    const link = path.join(parent, "state-link");
    symlinkSync(parent, link, "dir");
    expect(() =>
      createFencedJsonlThreadJournal({ threadId: FIXTURE_THREAD_ID, stateRoot: link, ownerLabel: "test" }),
    ).toThrow("State directory must not be a symlink");

    let aclPath = "";
    const journal = createFencedJsonlThreadJournal({
      threadId: FIXTURE_THREAD_ID,
      stateRoot: state,
      ownerLabel: "test",
      stateDirectoryHooks: { platform: "win32", ensureWindowsAcl: (target) => { aclPath = target; } },
    });
    expect(journal).toBeInstanceOf(FencedThreadJournal);
    expect(aclPath).toBe(path.resolve(state));
  });

  it("factory rejects symlink thread roots", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "nexora-fenced-factory-"));
    const state = path.join(parent, "state");
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-fenced-outside-"));
    createFencedJsonlThreadJournal({ threadId: threadId("setup"), stateRoot: state, ownerLabel: "setup" });
    rmSync(path.join(state, "threads"), { recursive: true, force: true });
    symlinkSync(outside, path.join(state, "threads"), "dir");

    expect(() =>
      createFencedJsonlThreadJournal({ threadId: FIXTURE_THREAD_ID, stateRoot: state, ownerLabel: "test" }),
    ).toThrow("Thread root must not be a symlink");
  });

  it("acquires the lock before constructing the underlying journal", () => {
    const manager = new FakeLockManager();
    let constructedAfterAcquire = false;
    const journal = new FencedThreadJournal({
      threadId: FIXTURE_THREAD_ID,
      threadDirectory: mkdtempSync(path.join(tmpdir(), "nexora-fenced-")),
      ownerLabel: "test",
      lockManager: manager,
      createJournal: () => {
        constructedAfterAcquire = manager.acquisitions === 1;
        return new FakeJournal();
      },
    });

    expect(journal.readAll()).toEqual([]);
    expect(constructedAfterAcquire).toBe(true);
  });

  it("guards append and barrier with ownership checks", () => {
    const manager = new FakeLockManager();
    const delegate = new FakeJournal();
    const journal = new FencedThreadJournal({
      threadId: FIXTURE_THREAD_ID,
      threadDirectory: "/thread",
      ownerLabel: "test",
      lockManager: manager,
      createJournal: () => delegate,
    });
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });

    expect(journal.append(record)).toEqual({ recordSequence: 1 });
    expect(journal.barrier({ throughRecordSequence: 1 })).toEqual({ highestDurableRecordSequence: 1 });
    expect(manager.handle.assertions).toBeGreaterThanOrEqual(4);
  });

  it("turns ownership loss into sticky terminal journal failure", () => {
    const manager = new FakeLockManager();
    const journal = new FencedThreadJournal({
      threadId: FIXTURE_THREAD_ID,
      threadDirectory: "/thread",
      ownerLabel: "test",
      lockManager: manager,
      createJournal: () => new FakeJournal(),
    });
    journal.readAll();
    manager.handle.lost = true;

    expect(() => journal.append(createRecordFactory().record({ type: "thread.created", configRevision: "config-1" }))).toThrow(
      ThreadJournalTerminalFailureError,
    );
    expect(() => journal.readAll()).toThrow(ThreadJournalTerminalFailureError);
  });

  it("releases lock on clean close but not after terminal failure", async () => {
    const manager = new FakeLockManager();
    const journal = new FencedThreadJournal({
      threadId: FIXTURE_THREAD_ID,
      threadDirectory: "/thread",
      ownerLabel: "test",
      lockManager: manager,
      createJournal: () => new FakeJournal(),
    });
    journal.readAll();
    await journal.close();
    expect(manager.handle.released).toBe(true);

    const failedManager = new FakeLockManager();
    const failed = new FencedThreadJournal({
      threadId: threadId("failed-thread"),
      threadDirectory: "/thread-failed",
      ownerLabel: "test",
      lockManager: failedManager,
      createJournal: () => new FakeJournal(),
    });
    failed.readAll();
    failedManager.handle.lost = true;
    await expect(
      Promise.resolve().then(() =>
        failed.append(
          createRecordFactory({ thread: threadId("failed-thread") }).record({
            type: "thread.created",
            configRevision: "config-1",
          }),
        ),
      ),
    ).rejects.toThrow(ThreadJournalTerminalFailureError);
    await expect(failed.close()).rejects.toThrow(ThreadJournalTerminalFailureError);
    expect(failedManager.handle.released).toBe(false);
  });
});
