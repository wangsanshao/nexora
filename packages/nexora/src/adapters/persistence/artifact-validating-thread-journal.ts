import { artifactReferencesInRecords } from "../../domain/artifact-reference-extractor.js";
import type { CommandId, RecordId, ThreadId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import { ArtifactStoreTerminalFailureError, type ArtifactOrphanScanReport, type ArtifactStore } from "../../ports/artifact-store.js";
import type {
  Awaitable,
  JournalAppendAck,
  JournalBarrierAck,
  JournalBarrierRequest,
  JournalCloseAck,
  ThreadJournal,
} from "../../ports/thread-journal.js";

export class ArtifactValidatingThreadJournal implements ThreadJournal {
  readonly #journal: ThreadJournal;
  readonly #artifactStore: Pick<ArtifactStore, "verify" | "scanOrphans">;
  readonly #threadId: ThreadId;
  #lastOrphanScanReport: ArtifactOrphanScanReport | null = null;

  constructor(journal: ThreadJournal, artifactStore: Pick<ArtifactStore, "verify" | "scanOrphans">, threadId: ThreadId) {
    this.#journal = journal;
    this.#artifactStore = artifactStore;
    this.#threadId = threadId;
  }

  get lastOrphanScanReport(): ArtifactOrphanScanReport | null {
    return this.#lastOrphanScanReport;
  }

  async readAll(signal?: AbortSignal): Promise<readonly ThreadRecord[]> {
    const records = await this.#journal.readAll(signal);
    this.#assertThread(records);
    await verifyArtifactReferencesInRecords(records, this.#artifactStore, signal);
    this.#lastOrphanScanReport = await this.#artifactStore.scanOrphans({
      threadId: this.#threadId,
      referencedArtifacts: artifactReferencesInRecords(records),
    }, signal);
    return records;
  }

  async append(record: ThreadRecord, signal?: AbortSignal): Promise<JournalAppendAck> {
    const snapshot = structuredClone(record) as ThreadRecord;
    this.#assertThread([snapshot]);
    await verifyArtifactReferencesInRecords([snapshot], this.#artifactStore, signal);
    return this.#journal.append(snapshot, signal);
  }

  barrier(request: JournalBarrierRequest, signal?: AbortSignal): Awaitable<JournalBarrierAck> {
    return this.#journal.barrier(request, signal);
  }

  findByRecordId(recordId: RecordId, signal?: AbortSignal): Awaitable<ThreadRecord | null> {
    return this.#journal.findByRecordId(recordId, signal);
  }

  findByCommandId(commandId: CommandId, signal?: AbortSignal): Awaitable<ThreadRecord | null> {
    return this.#journal.findByCommandId(commandId, signal);
  }

  #assertThread(records: readonly ThreadRecord[]): void {
    if (records.some((record) => record.threadId !== this.#threadId) ||
        artifactReferencesInRecords(records).some((reference) => reference.threadId !== this.#threadId)) {
      throw new ArtifactStoreTerminalFailureError("Artifact journal records and references must match their thread");
    }
  }

  close(signal?: AbortSignal): Awaitable<JournalCloseAck> {
    return this.#journal.close(signal);
  }
}

export async function verifyArtifactReferencesInRecords(
  records: readonly ThreadRecord[],
  artifactStore: Pick<ArtifactStore, "verify">,
  signal?: AbortSignal,
): Promise<void> {
  for (const reference of artifactReferencesInRecords(records)) {
    signal?.throwIfAborted();
    await artifactStore.verify(reference, signal);
  }
}
