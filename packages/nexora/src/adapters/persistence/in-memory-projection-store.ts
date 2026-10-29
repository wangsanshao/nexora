import { cloneThreadState, replayThread } from "../../domain/reducer.js";
import type { ThreadId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import type {
  ProjectionStore,
  ThreadProjectionSnapshot,
} from "../../ports/projection-store.js";

interface ProjectionEntry {
  readonly records: readonly ThreadRecord[];
  readonly snapshot: ThreadProjectionSnapshot;
}

export class InMemoryProjectionStore implements ProjectionStore {
  readonly #entries = new Map<ThreadId, ProjectionEntry>();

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
}
