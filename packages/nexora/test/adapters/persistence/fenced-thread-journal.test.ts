import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { FencedThreadJournal, createFencedJsonlThreadJournal } from "../../../src/adapters/persistence/fenced-thread-journal.js";
import { commandId, threadId } from "../../../src/domain/model.js";
import type { ThreadRecord } from "../../../src/domain/records.js";
import { ThreadOwnershipLostError, type ThreadLockHandle, type ThreadLockManager, type ThreadLockOwnerRecord } from "../../../src/ports/thread-lock.js";
import { ThreadJournalTerminalFailureError, type JournalAppendAck, type JournalBarrierAck, type JournalBarrierRequest, type JournalCloseAck, type ThreadJournal } from "../../../src/ports/thread-journal.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../../domain/record-fixture.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "./test-state-directory-hooks.js";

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
    if (this.lost) throw new ThreadOwnershipLostError();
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
  closeCalls = 0;
  readAll(): readonly ThreadRecord[] { return [...this.records]; }
  append(record: ThreadRecord): JournalAppendAck {
    this.records.push(record);
    return { recordSequence: record.recordSequence };
  }
  barrier(request: JournalBarrierRequest): JournalBarrierAck {
    return { highestDurableRecordSequence: request.throughRecordSequence };
  }
  findByRecordId(): ThreadRecord | null { return null; }
  findByCommandId(): ThreadRecord | null { return null; }
  close(): JournalCloseAck {
    this.closeCalls += 1;
    return { status: "closed", closedRecordSequence: this.records.length, highestDurableRecordSequence: this.records.length };
  }
}

function fenced(delegate: ThreadJournal, manager = new FakeLockManager()): FencedThreadJournal {
  return new FencedThreadJournal({
    threadId: FIXTURE_THREAD_ID,
    threadDirectory: "/thread",
    ownerLabel: "test",
    lockManager: manager,
    createJournal: () => delegate,
  });
}

describe("FencedThreadJournal", () => {
  it("factory rejects unsafe state paths and invokes an explicit fake Windows ACL hook", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "nexora-fenced-factory-"));
    const state = path.join(parent, "state");
    const link = path.join(parent, "state-link");
    symlinkSync(parent, link, "dir");
    expect(() => createFencedJsonlThreadJournal({
      threadId: FIXTURE_THREAD_ID,
      stateRoot: link,
      ownerLabel: "test",
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
    })).toThrow("State directory must not be a symlink");
    let aclPath = "";
    const journal = createFencedJsonlThreadJournal({
      threadId: FIXTURE_THREAD_ID,
      stateRoot: state,
      ownerLabel: "test",
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: { ...testStateDirectoryHooks, platform: "win32", ensureWindowsAcl: (target) => { aclPath = target; } },
    });
    expect(journal).toBeInstanceOf(FencedThreadJournal);
    expect(aclPath).toBe(path.join(path.resolve(state), "threads", encodeURIComponent(FIXTURE_THREAD_ID)));
  });

  it("factory rejects symlink thread roots", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "nexora-fenced-factory-"));
    const state = path.join(parent, "state");
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-fenced-outside-"));
    createFencedJsonlThreadJournal({
      threadId: threadId("setup"),
      stateRoot: state,
      ownerLabel: "setup",
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
    });
    rmSync(path.join(state, "threads"), { recursive: true, force: true });
    symlinkSync(outside, path.join(state, "threads"), "dir");
    expect(() => createFencedJsonlThreadJournal({
      threadId: FIXTURE_THREAD_ID,
      stateRoot: state,
      ownerLabel: "test",
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
    })).toThrow("Thread root must not be a symlink");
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

  it("waits for asynchronous acquisition before construction and shares one acquisition", async () => {
    const handle = new FakeLockHandle();
    let resolveLock!: (lock: ThreadLockHandle) => void;
    const pending = new Promise<ThreadLockHandle>((resolve) => { resolveLock = resolve; });
    let acquisitions = 0;
    let constructions = 0;
    const journal = new FencedThreadJournal({
      threadId: FIXTURE_THREAD_ID, threadDirectory: "/thread", ownerLabel: "test",
      lockManager: { acquire() { acquisitions += 1; return pending; } },
      createJournal() { constructions += 1; return new FakeJournal(); },
    });
    const first = journal.readAll();
    const second = journal.readAll();
    expect(constructions).toBe(0);
    expect(acquisitions).toBe(1);
    resolveLock(handle);
    await expect(first).resolves.toEqual([]);
    await expect(second).resolves.toEqual([]);
    expect(constructions).toBe(1);
  });

  it("makes asynchronous acquisition rejection sticky without constructing a journal", async () => {
    let constructed = false;
    const journal = new FencedThreadJournal({
      threadId: FIXTURE_THREAD_ID, threadDirectory: "/thread", ownerLabel: "test",
      lockManager: { acquire: () => Promise.reject(new Error("lock rejected")) },
      createJournal() { constructed = true; return new FakeJournal(); },
    });
    await expect(journal.readAll()).rejects.toBeInstanceOf(ThreadJournalTerminalFailureError);
    expect(() => journal.readAll()).toThrow(ThreadJournalTerminalFailureError);
    expect(constructed).toBe(false);
  });

  it("guards append and barrier with ownership checks", () => {
    const manager = new FakeLockManager();
    const journal = fenced(new FakeJournal(), manager);
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    expect(journal.append(record)).toEqual({ recordSequence: 1 });
    expect(journal.barrier({ throughRecordSequence: 1 })).toEqual({ highestDurableRecordSequence: 1 });
    expect(manager.handle.assertions).toBeGreaterThanOrEqual(4);
  });

  it("turns ownership loss into sticky terminal journal failure", () => {
    const manager = new FakeLockManager();
    const journal = fenced(new FakeJournal(), manager);
    journal.readAll();
    manager.handle.lost = true;
    expect(() => journal.append(createRecordFactory().record({ type: "thread.created", configRevision: "config-1" }))).toThrow(ThreadJournalTerminalFailureError);
    expect(() => journal.readAll()).toThrow(ThreadJournalTerminalFailureError);
  });

  it.each(["readAll", "append", "barrier", "findByRecordId", "findByCommandId"] as const)("makes asynchronous %s rejection sticky", async (method) => {
    const delegate: ThreadJournal = new FakeJournal();
    Object.assign(delegate, { [method]: () => Promise.reject(new Error("async failure")) });
    const manager = new FakeLockManager();
    const journal = fenced(delegate, manager);
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    const result = method === "append" ? journal.append(record) : method === "barrier" ? journal.barrier({ throughRecordSequence: 1 }) :
      method === "findByRecordId" ? journal.findByRecordId(record.recordId) : method === "findByCommandId" ? journal.findByCommandId(commandId("test-command")) : journal.readAll();
    let failure: unknown;
    try { await result; } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(ThreadJournalTerminalFailureError);
    expect(() => journal.readAll()).toThrow(failure as Error);
    await expect(journal.close()).rejects.toBe(failure);
    expect(manager.handle.released).toBe(false);
  });

  it("makes a synchronous delegate throw sticky", () => {
    const delegate = new FakeJournal();
    delegate.readAll = () => { throw new Error("sync failure"); };
    const journal = fenced(delegate);
    expect(() => journal.readAll()).toThrow(ThreadJournalTerminalFailureError);
    expect(() => journal.barrier({ throughRecordSequence: 0 })).toThrow(ThreadJournalTerminalFailureError);
  });

  it("makes failed asynchronous close sticky without releasing ownership", async () => {
    const delegate: ThreadJournal = new FakeJournal();
    delegate.close = () => Promise.reject(new Error("close failed"));
    const manager = new FakeLockManager();
    const journal = fenced(delegate, manager);
    journal.readAll();
    await expect(journal.close()).rejects.toBeInstanceOf(ThreadJournalTerminalFailureError);
    expect(() => journal.readAll()).toThrow(ThreadJournalTerminalFailureError);
    expect(manager.handle.released).toBe(false);
  });

  it("does not run delegate close after ownership is lost", async () => {
    const manager = new FakeLockManager();
    const delegate = new FakeJournal();
    const journal = fenced(delegate, manager);
    journal.readAll();
    manager.handle.lost = true;

    await expect(journal.close()).rejects.toBeInstanceOf(ThreadJournalTerminalFailureError);
    expect(delegate.closeCalls).toBe(0);
    expect(manager.handle.released).toBe(false);
  });

  it("releases lock on clean close but not after terminal failure", async () => {
    const manager = new FakeLockManager();
    const journal = fenced(new FakeJournal(), manager);
    journal.readAll();
    await journal.close();
    expect(manager.handle.released).toBe(true);
    const failedManager = new FakeLockManager();
    const failed = fenced(new FakeJournal(), failedManager);
    failed.readAll();
    failedManager.handle.lost = true;
    expect(() => failed.append(createRecordFactory().record({ type: "thread.created", configRevision: "config-1" }))).toThrow(ThreadJournalTerminalFailureError);
    await expect(failed.close()).rejects.toThrow(ThreadJournalTerminalFailureError);
    expect(failedManager.handle.released).toBe(false);
  });
});
