import type { ThreadId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import type { ProjectionStore } from "../../ports/projection-store.js";
import type { ThreadJournal } from "../../ports/thread-journal.js";

export interface ProjectionSyncResult {
  readonly outcome: "current" | "applied" | "rebuilt";
  readonly watermark: number;
  readonly appliedRecords: number;
}

export interface ThreadProjectionSyncOptions {
  readonly journal: ThreadJournal;
  readonly projectionStore: ProjectionStore;
}

/**
 * Keeps the SQLite projection aligned with the canonical journal.
 *
 * The journal barrier is always the durability gate: projection batches only
 * cover the acknowledged prefix, and a lagging or ahead projection is repaired
 * by replaying journal records rather than by trusting SQLite.
 */
export class ThreadProjectionSync {
  readonly #journal: ThreadJournal;
  readonly #projectionStore: ProjectionStore;

  constructor(options: ThreadProjectionSyncOptions) {
    this.#journal = options.journal;
    this.#projectionStore = options.projectionStore;
  }

  async sync(threadId: ThreadId, signal?: AbortSignal): Promise<ProjectionSyncResult> {
    const records = await this.#journal.readAll(signal);
    if (records.length === 0) {
      return { outcome: "current", watermark: 0, appliedRecords: 0 };
    }
    if (records.some((record) => record.threadId !== threadId)) {
      throw new Error("Journal records do not belong to the requested Thread");
    }
    const barrierAck = await this.#journal.barrier(
      { throughRecordSequence: records.at(-1)!.recordSequence },
      signal,
    );
    const confirmed = records.filter(
      (record) => record.recordSequence <= barrierAck.highestDurableRecordSequence,
    );
    const watermark = await this.#projectionStore.getWatermark(threadId);
    if (watermark > confirmed.length) {
      // The projection cannot be ahead of the journal; replay the canonical prefix.
      await this.#projectionStore.rebuild(threadId, confirmed);
      return { outcome: "rebuilt", watermark: confirmed.length, appliedRecords: confirmed.length };
    }
    if (watermark === confirmed.length) {
      return { outcome: "current", watermark, appliedRecords: 0 };
    }
    const pending = confirmed.slice(watermark);
    await this.#projectionStore.applyConfirmed(pending, barrierAck.highestDurableRecordSequence);
    return { outcome: "applied", watermark: confirmed.length, appliedRecords: pending.length };
  }

  /** Projects one already barrier-confirmed record; callers decide how to surface failures. */
  async applyCommitted(record: ThreadRecord, confirmedThrough: number): Promise<void> {
    await this.#projectionStore.applyConfirmed([record], confirmedThrough);
  }
}
