import type { CommandId, RecordId, ThreadId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import type { ThreadJournal } from "../../ports/thread-journal.js";

export class InMemoryThreadJournal implements ThreadJournal {
  readonly #threadId: ThreadId;
  readonly #records: ThreadRecord[] = [];
  readonly #recordsById = new Map<RecordId, ThreadRecord>();
  readonly #recordsByCommandId = new Map<CommandId, ThreadRecord>();

  constructor(threadId: ThreadId, records: readonly ThreadRecord[] = []) {
    this.#threadId = threadId;
    for (const record of records) {
      this.append(record);
    }
  }

  append(record: ThreadRecord, signal?: AbortSignal): void {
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
  }

  readAll(signal?: AbortSignal): readonly ThreadRecord[] {
    signal?.throwIfAborted();
    return this.#records.map((record) => structuredClone(record) as ThreadRecord);
  }

  findByRecordId(recordId: RecordId, signal?: AbortSignal): ThreadRecord | null {
    signal?.throwIfAborted();
    const record = this.#recordsById.get(recordId);
    return record ? (structuredClone(record) as ThreadRecord) : null;
  }

  findByCommandId(commandId: CommandId, signal?: AbortSignal): ThreadRecord | null {
    signal?.throwIfAborted();
    const record = this.#recordsByCommandId.get(commandId);
    return record ? (structuredClone(record) as ThreadRecord) : null;
  }
}
