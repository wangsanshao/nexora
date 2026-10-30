import { cloneThreadState, replayThread } from "../../domain/reducer.js";
import type { ThreadId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import type {
  ListThreadsOptions,
  ProjectionStore,
  SearchThreadsOptions,
  ThreadProjectionSnapshot,
  ThreadProjectionSummary,
  ThreadSearchResponse,
} from "../../ports/projection-store.js";
import { normalizeSearchOptions, searchThreadState } from "../../application/projection/thread-search.js";

interface ProjectionEntry {
  readonly records: readonly ThreadRecord[];
  readonly snapshot: ThreadProjectionSnapshot;
  readonly updatedAtMs: number;
}

const defaultListLimit = 100;
const maxListLimit = 500;

export interface InMemoryProjectionStoreOptions {
  readonly now?: () => number;
}

export class InMemoryProjectionStore implements ProjectionStore {
  readonly #entries = new Map<ThreadId, ProjectionEntry>();
  readonly #now: () => number;

  constructor(options: InMemoryProjectionStoreOptions = {}) {
    this.#now = options.now ?? Date.now;
  }

  getWatermark(threadId: ThreadId): number {
    return this.#entries.get(threadId)?.snapshot.watermark ?? 0;
  }

  applyConfirmed(records: readonly ThreadRecord[], confirmedThrough: number): void {
    if (!Number.isSafeInteger(confirmedThrough) || confirmedThrough < 0) {
      throw new RangeError("confirmedThrough must be a non-negative safe integer");
    }
    if (records.length === 0) {
      return;
    }
    const ownedRecords = structuredClone(records) as ThreadRecord[];
    const threadId = ownedRecords[0]!.threadId;
    if (ownedRecords.some((record) => record.threadId !== threadId)) {
      throw new Error("Projection batch must contain records from one Thread");
    }
    const existing = this.#entries.get(threadId);
    const expectedSequence = (existing?.snapshot.watermark ?? 0) + 1;
    ownedRecords.forEach((record, index) => {
      if (record.recordSequence !== expectedSequence + index) {
        throw new Error(
          `Projection expected recordSequence ${expectedSequence + index}; received ${record.recordSequence}`,
        );
      }
    });
    const lastRecord = ownedRecords.at(-1)!;
    if (lastRecord.recordSequence > confirmedThrough) {
      throw new Error("Projection cannot advance beyond confirmedThrough");
    }

    const allRecords = [...(existing?.records ?? []), ...ownedRecords];
    const state = replayThread(allRecords);
    const snapshot: ThreadProjectionSnapshot = {
      threadId,
      watermark: lastRecord.recordSequence,
      state,
    };
    this.#entries.set(threadId, {
      records: structuredClone(allRecords) as ThreadRecord[],
      snapshot: { ...snapshot, state: cloneThreadState(snapshot.state) },
      updatedAtMs: this.#now(),
    });
  }

  rebuild(threadId: ThreadId, records: readonly ThreadRecord[]): void {
    for (const record of records) {
      if (record.threadId !== threadId) {
        throw new Error("Rebuild records must belong to the requested Thread");
      }
    }
    this.#entries.delete(threadId);
    if (records.length === 0) {
      return;
    }
    this.applyConfirmed(records, records.at(-1)!.recordSequence);
  }

  readThread(threadId: ThreadId): ThreadProjectionSnapshot | null {
    const snapshot = this.#entries.get(threadId)?.snapshot;
    return snapshot ? { ...snapshot, state: cloneThreadState(snapshot.state) } : null;
  }

  deleteThread(threadId: ThreadId): boolean {
    return this.#entries.delete(threadId);
  }

  searchThreads(options: SearchThreadsOptions): ThreadSearchResponse {
    const { query, limit, maxMatchesPerThread } = normalizeSearchOptions(options);
    const ordered = [...this.#entries.entries()].sort(
      ([leftId, left], [rightId, right]) => right.updatedAtMs - left.updatedAtMs || leftId.localeCompare(rightId),
    );
    const results = [];
    for (const [threadId, entry] of ordered) {
      const matches = searchThreadState(entry.snapshot.state, query, maxMatchesPerThread);
      if (matches.length === 0) {
        continue;
      }
      results.push({ threadId, watermark: entry.snapshot.watermark, matchCount: matches.length, matches });
      if (results.length >= limit) {
        return { results, truncated: true };
      }
    }
    return { results, truncated: false };
  }

  listThreads(options: ListThreadsOptions = {}): readonly ThreadProjectionSummary[] {
    const limit = options.limit ?? defaultListLimit;
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > maxListLimit) {
      throw new RangeError(`limit must be a positive safe integer no greater than ${maxListLimit}`);
    }
    return [...this.#entries.entries()]
      .map(([threadId, entry]) => ({
        threadId,
        watermark: entry.snapshot.watermark,
        updatedAtMs: entry.updatedAtMs,
        lifecycle: entry.snapshot.state.thread.lifecycle,
        activeTurnId: entry.snapshot.state.thread.activeTurnId,
        createdAt: entry.snapshot.state.thread.createdAt,
        archivedAt: entry.snapshot.state.thread.archivedAt,
      }))
      .sort((left, right) => right.updatedAtMs - left.updatedAtMs || left.threadId.localeCompare(right.threadId))
      .slice(0, limit);
  }
}
