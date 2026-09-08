import type { CommandId, RecordId } from "../domain/model.js";
import type { ThreadRecord } from "../domain/records.js";

export type Awaitable<T> = T | PromiseLike<T>;

export interface ThreadJournal {
  readAll(signal?: AbortSignal): Awaitable<readonly ThreadRecord[]>;
  append(record: ThreadRecord, signal?: AbortSignal): Awaitable<void>;
  findByRecordId(recordId: RecordId, signal?: AbortSignal): Awaitable<ThreadRecord | null>;
  findByCommandId(commandId: CommandId, signal?: AbortSignal): Awaitable<ThreadRecord | null>;
}
