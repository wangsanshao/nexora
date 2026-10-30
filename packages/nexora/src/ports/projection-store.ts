import type {
  IsoTimestamp,
  ModelItemId,
  ThreadId,
  ThreadLifecycle,
  ThreadState,
  TurnId,
} from "../domain/model.js";
import type { ThreadRecord } from "../domain/records.js";
import type { Awaitable } from "./thread-journal.js";

export interface ThreadProjectionSnapshot {
  readonly threadId: ThreadId;
  readonly watermark: number;
  readonly state: ThreadState;
}

/** Bounded Thread metadata for list surfaces; never includes model content. */
export interface ThreadProjectionSummary {
  readonly threadId: ThreadId;
  readonly watermark: number;
  readonly updatedAtMs: number;
  readonly lifecycle: ThreadLifecycle;
  readonly activeTurnId: TurnId | null;
  readonly createdAt: IsoTimestamp;
  readonly archivedAt: IsoTimestamp | null;
}

export interface ListThreadsOptions {
  readonly limit?: number;
}

export interface ThreadSearchMatch {
  readonly itemId: ModelItemId;
  readonly itemType: string;
  readonly turnId: TurnId;
  readonly snippet: string;
}

export interface ThreadSearchResult {
  readonly threadId: ThreadId;
  readonly watermark: number;
  readonly matchCount: number;
  readonly matches: readonly ThreadSearchMatch[];
}

export interface SearchThreadsOptions {
  readonly query: string;
  readonly limit?: number;
  readonly maxMatchesPerThread?: number;
}

export interface ThreadSearchResponse {
  readonly results: readonly ThreadSearchResult[];
  readonly truncated: boolean;
}

export interface ProjectionStore {
  getWatermark(threadId: ThreadId): Awaitable<number>;
  applyConfirmed(
    records: readonly ThreadRecord[],
    confirmedThrough: number,
  ): Awaitable<void>;
  /**
   * Discards the current projection for the Thread and replays the supplied
   * journal records. Used when the projection lags or the database was lost.
   */
  rebuild(threadId: ThreadId, records: readonly ThreadRecord[]): Awaitable<void>;
  readThread(threadId: ThreadId): Awaitable<ThreadProjectionSnapshot | null>;
  /** Removes every projection row for the Thread; returns true when rows existed. */
  deleteThread(threadId: ThreadId): Awaitable<boolean>;
  listThreads(options?: ListThreadsOptions): Awaitable<readonly ThreadProjectionSummary[]>;
  searchThreads(options: SearchThreadsOptions): Awaitable<ThreadSearchResponse>;
}
