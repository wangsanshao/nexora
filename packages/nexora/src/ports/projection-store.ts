import type { ThreadId, ThreadState } from "../domain/model.js";
import type { ThreadRecord } from "../domain/records.js";
import type { Awaitable } from "./thread-journal.js";

export interface ThreadProjectionSnapshot {
  readonly threadId: ThreadId;
  readonly watermark: number;
  readonly state: ThreadState;
}

export interface ProjectionStore {
  getWatermark(threadId: ThreadId): Awaitable<number>;
  applyConfirmed(
    records: readonly ThreadRecord[],
    confirmedThrough: number,
  ): Awaitable<void>;
  readThread(threadId: ThreadId): Awaitable<ThreadProjectionSnapshot | null>;
}
