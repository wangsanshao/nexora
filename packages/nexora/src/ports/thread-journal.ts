import type { CommandId, RecordId } from "../domain/model.js";
import type { ThreadRecord } from "../domain/records.js";

export type Awaitable<T> = T | PromiseLike<T>;

export interface JournalAppendAck {
  readonly recordSequence: number;
}

export interface JournalBarrierRequest {
  readonly throughRecordSequence: number;
}

export interface JournalBarrierAck {
  readonly highestDurableRecordSequence: number;
}

export interface JournalCloseAck {
  readonly status: "closed";
  readonly closedRecordSequence: number;
  readonly highestDurableRecordSequence: number;
}

export class ThreadJournalClosedError extends Error {
  constructor(message = "Thread journal is closed") {
    super(message);
    this.name = "ThreadJournalClosedError";
  }
}

export class ThreadJournalQueueFullError extends Error {
  constructor(message = "Thread journal writer queue is full") {
    super(message);
    this.name = "ThreadJournalQueueFullError";
  }
}

export class ThreadJournalTerminalFailureError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "ThreadJournalTerminalFailureError";
  }
}

export interface ThreadJournal {
  readAll(signal?: AbortSignal): Awaitable<readonly ThreadRecord[]>;
  append(record: ThreadRecord, signal?: AbortSignal): Awaitable<JournalAppendAck>;
  barrier(request: JournalBarrierRequest, signal?: AbortSignal): Awaitable<JournalBarrierAck>;
  findByRecordId(recordId: RecordId, signal?: AbortSignal): Awaitable<ThreadRecord | null>;
  findByCommandId(commandId: CommandId, signal?: AbortSignal): Awaitable<ThreadRecord | null>;
  close(signal?: AbortSignal): Awaitable<JournalCloseAck>;
}
