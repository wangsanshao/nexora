import type { CommandId, RecordId, ThreadId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import {
  ThreadJournalClosedError,
  type JournalAppendAck,
  type JournalBarrierAck,
  type JournalBarrierRequest,
  type JournalCloseAck,
  type ThreadJournal,
} from "../../ports/thread-journal.js";

export class InMemoryThreadJournal implements ThreadJournal {
  readonly #threadId: ThreadId;
  readonly #records: ThreadRecord[] = [];
  readonly #recordsById = new Map<RecordId, ThreadRecord>();
  readonly #recordsByCommandId = new Map<CommandId, ThreadRecord>();
  #closedAck: JournalCloseAck | null = null;
  #highestDurableRecordSequence = 0;

  constructor(threadId: ThreadId, records: readonly ThreadRecord[] = []) {
    this.#threadId = threadId;
    for (const record of records) {
      this.append(record);
    }
  }

  append(record: ThreadRecord, signal?: AbortSignal): JournalAppendAck | PromiseLike<JournalAppendAck> {
    this.#assertOpen();
    signal?.throwIfAborted();
    const snapshot = structuredClone(record) as ThreadRecord;
    if (snapshot.threadId !== this.#threadId) {
      throw new Error("ThreadRecord belongs to another Thread journal");
    }
    const expectedSequence = this.#records.length + 1;
    if (snapshot.recordSequence !== expectedSequence) {
      throw new Error(
        `recordSequence must be ${expectedSequence}; received ${snapshot.recordSequence}`,
      );
    }
    if (this.#recordsById.has(snapshot.recordId)) {
      throw new Error(`Duplicate recordId: ${snapshot.recordId}`);
    }
    if (
      snapshot.causationId.type === "command" &&
      this.#recordsByCommandId.has(snapshot.causationId.id)
    ) {
      throw new Error(`Duplicate commandId: ${snapshot.causationId.id}`);
    }

    this.#records.push(snapshot);
    this.#recordsById.set(snapshot.recordId, snapshot);
    if (snapshot.causationId.type === "command") {
      this.#recordsByCommandId.set(snapshot.causationId.id, snapshot);
    }
    return { recordSequence: snapshot.recordSequence };
  }

  barrier(request: JournalBarrierRequest, signal?: AbortSignal): JournalBarrierAck | PromiseLike<JournalBarrierAck> {
    return this.#barrierSync(request, signal);
  }

  readAll(signal?: AbortSignal): readonly ThreadRecord[] {
    this.#assertOpen();
    signal?.throwIfAborted();
    return this.#records.map((record) => structuredClone(record) as ThreadRecord);
  }

  findByRecordId(recordId: RecordId, signal?: AbortSignal): ThreadRecord | null {
    this.#assertOpen();
    signal?.throwIfAborted();
    const record = this.#recordsById.get(recordId);
    return record ? (structuredClone(record) as ThreadRecord) : null;
  }

  findByCommandId(commandId: CommandId, signal?: AbortSignal): ThreadRecord | null {
    this.#assertOpen();
    signal?.throwIfAborted();
    const record = this.#recordsByCommandId.get(commandId);
    return record ? (structuredClone(record) as ThreadRecord) : null;
  }

  #barrierSync(request: JournalBarrierRequest, signal?: AbortSignal): JournalBarrierAck {
    this.#assertOpen();
    signal?.throwIfAborted();
    if (
      !Number.isSafeInteger(request.throughRecordSequence) ||
      request.throughRecordSequence < 0 ||
      request.throughRecordSequence > this.#records.length
    ) {
      throw new Error("Cannot barrier beyond appended records");
    }
    this.#highestDurableRecordSequence = Math.max(
      this.#highestDurableRecordSequence,
      request.throughRecordSequence,
    );
    return { highestDurableRecordSequence: this.#highestDurableRecordSequence };
  }

  close(signal?: AbortSignal): JournalCloseAck {
    signal?.throwIfAborted();
    const barrier = this.#barrierSync({ throughRecordSequence: this.#records.length }, signal);
    return {
      status: "closed",
      closedRecordSequence: this.#records.length,
      highestDurableRecordSequence: barrier.highestDurableRecordSequence,
    };
  }

  #assertOpen(): void {
    if (this.#closedAck) {
      throw new ThreadJournalClosedError();
    }
  }
}
