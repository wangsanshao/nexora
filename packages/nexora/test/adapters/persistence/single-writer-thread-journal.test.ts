import { describe, expect, it } from "vitest";

import { InMemoryThreadJournal } from "../../../src/adapters/persistence/in-memory-thread-journal.js";
import { SingleWriterThreadJournal } from "../../../src/adapters/persistence/single-writer-thread-journal.js";
import { ThreadJournalQueueFullError, type JournalBarrierRequest, type ThreadJournal } from "../../../src/ports/thread-journal.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../../domain/record-fixture.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((promiseResolve) => { resolve = promiseResolve; });
  return { promise, resolve };
}

describe("SingleWriterThreadJournal", () => {
  it("snapshots append records and barrier requests when enqueueing", async () => {
    const release = deferred<void>();
    const received: unknown[] = [];
    const delegate: ThreadJournal = {
      async append(record) {
        if (received.length === 0) await release.promise;
        received.push(record);
        return { recordSequence: record.recordSequence };
      },
      barrier(request) {
        received.push(request);
        return { highestDurableRecordSequence: request.throughRecordSequence };
      },
      close: () => ({ status: "closed", closedRecordSequence: 1, highestDurableRecordSequence: 1 }),
      findByCommandId: () => null,
      findByRecordId: () => null,
      readAll: () => [],
    };
    const journal = new SingleWriterThreadJournal(delegate, { capacity: 4 });
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    const barrierRequest: JournalBarrierRequest = { throughRecordSequence: 1 };
    const first = journal.append(record);
    const second = journal.barrier(barrierRequest);
    (record as { payload: unknown }).payload = { type: "thread.archived" };
    (barrierRequest as { throughRecordSequence: number }).throughRecordSequence = 99;

    release.resolve();
    await first;
    await second;

    expect(received[0]).toMatchObject({ payload: { type: "thread.created" } });
    expect(received[1]).toEqual({ throughRecordSequence: 1 });
  });

  it("rejects full queues without terminal-failing the writer", async () => {
    const release = deferred<void>();
    const delegate = new InMemoryThreadJournal(FIXTURE_THREAD_ID);
    const originalAppend = delegate.append.bind(delegate);
    let first = true;
    delegate.append = async (record) => {
      if (first) {
        first = false;
        await release.promise;
      }
      return originalAppend(record) as { readonly recordSequence: number };
    };
    const journal = new SingleWriterThreadJournal(delegate, { capacity: 1 });
    const factory = createRecordFactory();
    const one = journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));

    expect(() => journal.append(factory.record({ type: "thread.archived" }))).toThrow(ThreadJournalQueueFullError);
    release.resolve();
    await expect(one).resolves.toEqual({ recordSequence: 1 });
  });

  it("drains accepted work before close and rejects later operations", async () => {
    const delegate = new InMemoryThreadJournal(FIXTURE_THREAD_ID);
    const journal = new SingleWriterThreadJournal(delegate, { capacity: 4 });
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });

    await expect(journal.append(record)).resolves.toEqual({ recordSequence: 1 });
    await expect(journal.close()).resolves.toEqual({ status: "closed", closedRecordSequence: 1, highestDurableRecordSequence: 1 });
    await expect(journal.close()).resolves.toEqual({ status: "closed", closedRecordSequence: 1, highestDurableRecordSequence: 1 });
    expect(() => journal.append(createRecordFactory().record({ type: "thread.archived" }))).toThrow("closed");
  });
});
