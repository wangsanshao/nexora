import { describe, expect, it } from "vitest";

import { InMemoryThreadJournal } from "../../../src/adapters/persistence/in-memory-thread-journal.js";
import { InMemoryProjectionStore } from "../../../src/adapters/persistence/in-memory-projection-store.js";
import { ThreadProjectionSync } from "../../../src/application/projection/thread-projection-sync.js";
import { threadId, turnId } from "../../../src/domain/model.js";
import type { ThreadRecord } from "../../../src/domain/records.js";
import type {
  Awaitable,
  JournalAppendAck,
  JournalBarrierAck,
  JournalBarrierRequest,
  JournalCloseAck,
  ThreadJournal,
} from "../../../src/ports/thread-journal.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../../domain/record-fixture.js";

function records(): ThreadRecord[] {
  const factory = createRecordFactory();
  const current = turnId("turn-1");
  return [
    factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "turn.queued", turnId: current }),
    factory.record({ type: "turn.phaseChanged", turnId: current, from: "queued", to: "preparing" }),
  ];
}

function seededJournal(batch: readonly ThreadRecord[]): InMemoryThreadJournal {
  const journal = new InMemoryThreadJournal(FIXTURE_THREAD_ID);
  for (const record of batch) {
    journal.append(record);
  }
  return journal;
}

/** Reports only a fixed durable prefix, like a journal whose tail is not yet synced. */
class BarrierLimitedJournal implements ThreadJournal {
  constructor(
    readonly delegate: InMemoryThreadJournal,
    readonly durableThrough: number,
  ) {}

  readAll(signal?: AbortSignal): Awaitable<readonly ThreadRecord[]> {
    return this.delegate.readAll(signal);
  }

  append(record: ThreadRecord, signal?: AbortSignal): Awaitable<JournalAppendAck> {
    return this.delegate.append(record, signal);
  }

  barrier(request: JournalBarrierRequest): Awaitable<JournalBarrierAck> {
    return { highestDurableRecordSequence: Math.min(request.throughRecordSequence, this.durableThrough) };
  }

  findByRecordId(id: Parameters<ThreadJournal["findByRecordId"]>[0], signal?: AbortSignal): Awaitable<ThreadRecord | null> {
    return this.delegate.findByRecordId(id, signal);
  }

  findByCommandId(id: Parameters<ThreadJournal["findByCommandId"]>[0], signal?: AbortSignal): Awaitable<ThreadRecord | null> {
    return this.delegate.findByCommandId(id, signal);
  }

  close(): Awaitable<JournalCloseAck> {
    return this.delegate.close();
  }
}

describe("ThreadProjectionSync", () => {
  it("reports a current projection for an empty journal", async () => {
    const projection = new InMemoryProjectionStore();
    const sync = new ThreadProjectionSync({ journal: new InMemoryThreadJournal(FIXTURE_THREAD_ID), projectionStore: projection });

    await expect(sync.sync(FIXTURE_THREAD_ID)).resolves.toEqual({ outcome: "current", watermark: 0, appliedRecords: 0 });
  });

  it("projects only the barrier-confirmed prefix", async () => {
    const batch = records();
    const projection = new InMemoryProjectionStore();
    const sync = new ThreadProjectionSync({
      journal: new BarrierLimitedJournal(seededJournal(batch), 2),
      projectionStore: projection,
    });

    await expect(sync.sync(FIXTURE_THREAD_ID)).resolves.toEqual({ outcome: "applied", watermark: 2, appliedRecords: 2 });
    expect(projection.readThread(FIXTURE_THREAD_ID)).toMatchObject({ watermark: 2 });
  });

  it("applies only the missing suffix", async () => {
    const batch = records();
    const projection = new InMemoryProjectionStore();
    projection.applyConfirmed([batch[0]!], 1);
    const sync = new ThreadProjectionSync({ journal: seededJournal(batch), projectionStore: projection });

    await expect(sync.sync(FIXTURE_THREAD_ID)).resolves.toEqual({ outcome: "applied", watermark: 3, appliedRecords: 2 });
    expect(projection.readThread(FIXTURE_THREAD_ID)?.state.thread.lastRecordSequence).toBe(3);
  });

  it("rebuilds a projection that is ahead of the journal", async () => {
    const batch = records();
    const projection = new InMemoryProjectionStore();
    projection.applyConfirmed(batch, batch.length);
    const sync = new ThreadProjectionSync({ journal: seededJournal(batch.slice(0, 2)), projectionStore: projection });

    await expect(sync.sync(FIXTURE_THREAD_ID)).resolves.toEqual({ outcome: "rebuilt", watermark: 2, appliedRecords: 2 });
    expect(projection.readThread(FIXTURE_THREAD_ID)?.state.thread.lastRecordSequence).toBe(2);
  });

  it("is idempotent when the watermark already matches", async () => {
    const batch = records();
    const projection = new InMemoryProjectionStore();
    projection.applyConfirmed(batch, batch.length);
    const sync = new ThreadProjectionSync({ journal: seededJournal(batch), projectionStore: projection });

    await expect(sync.sync(FIXTURE_THREAD_ID)).resolves.toEqual({ outcome: "current", watermark: 3, appliedRecords: 0 });
  });

  it("rejects journal records from another Thread", async () => {
    const other = createRecordFactory({ thread: threadId("thread-2") }).record({ type: "thread.created", configRevision: "config-1" });
    const journal = new InMemoryThreadJournal(threadId("thread-2"));
    journal.append(other);
    const sync = new ThreadProjectionSync({ journal, projectionStore: new InMemoryProjectionStore() });

    await expect(sync.sync(FIXTURE_THREAD_ID)).rejects.toThrow("do not belong to the requested Thread");
  });

  it("projects single committed records without a journal read", async () => {
    const batch = records();
    const projection = new InMemoryProjectionStore();
    const sync = new ThreadProjectionSync({ journal: new InMemoryThreadJournal(FIXTURE_THREAD_ID), projectionStore: projection });

    await sync.applyCommitted(batch[0]!, 1);

    expect(projection.getWatermark(FIXTURE_THREAD_ID)).toBe(1);
  });
});
