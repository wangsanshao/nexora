import type { CommandId, RecordId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import { ArtifactStoreTerminalFailureError, type ArtifactStore } from "../../ports/artifact-store.js";
import type {
  Awaitable,
  JournalAppendAck,
  JournalBarrierAck,
  JournalBarrierRequest,
  ThreadJournal,
} from "../../ports/thread-journal.js";

export class ArtifactValidatingThreadJournal implements ThreadJournal {
  readonly #journal: ThreadJournal;
  readonly #artifactStore: Pick<ArtifactStore, "verify" | "scanOrphans">;

  constructor(journal: ThreadJournal, artifactStore: Pick<ArtifactStore, "verify" | "scanOrphans">) {
    this.#journal = journal;
    this.#artifactStore = artifactStore;
  }

  async readAll(signal?: AbortSignal): Promise<readonly ThreadRecord[]> {
    const records = await this.#journal.readAll(signal);
    await verifyArtifactReferencesInRecords(records, this.#artifactStore, signal);
    const report = await this.#artifactStore.scanOrphans({ referencedArtifacts: artifactReferencesInRecords(records) }, signal);
    if (report.orphanArtifacts.length > 0 || report.temporaryArtifacts.length > 0) {
      throw new ArtifactStoreTerminalFailureError("Artifact orphan scan found unreferenced or temporary artifacts");
    }
    return records;
  }

  async append(record: ThreadRecord, signal?: AbortSignal): Promise<JournalAppendAck> {
    await verifyArtifactReferencesInRecords([record], this.#artifactStore, signal);
    return this.#journal.append(record, signal);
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

  close(signal?: AbortSignal): Awaitable<void> {
    return this.#journal.close?.(signal);
  }
}

export async function verifyArtifactReferencesInRecords(
  records: readonly ThreadRecord[],
  artifactStore: Pick<ArtifactStore, "verify">,
  signal?: AbortSignal,
): Promise<void> {
  for (const record of records) {
    signal?.throwIfAborted();
    if (record.payload.type === "artifact.referenced") {
      await artifactStore.verify(record.payload.reference, signal);
    }
  }
}

function artifactReferencesInRecords(records: readonly ThreadRecord[]) {
  return records.flatMap((record) => record.payload.type === "artifact.referenced" ? [record.payload.reference] : []);
}
