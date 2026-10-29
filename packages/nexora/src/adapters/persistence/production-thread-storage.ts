import { existsSync } from "node:fs";

import { type ThreadId } from "../../domain/model.js";
import { ThreadProjectionSync } from "../../application/projection/thread-projection-sync.js";
import type { ArtifactStore } from "../../ports/artifact-store.js";
import type { ProjectionStore } from "../../ports/projection-store.js";
import type { ThreadJournal } from "../../ports/thread-journal.js";
import { ArtifactValidatingThreadJournal } from "./artifact-validating-thread-journal.js";
import type { DurabilitySyncHooks } from "./durability-sync.js";
import { createFencedJsonlThreadJournal, createFencedSegmentedThreadJournal, type CreateFencedJsonlThreadJournalOptions } from "./fenced-thread-journal.js";
import { FilesystemArtifactStore, type FilesystemArtifactStoreOptions } from "./filesystem-artifact-store.js";
import { projectionDatabasePath, threadJournalManifestPath, threadJournalPath } from "./state-directory.js";
import { SqliteProjectionStore } from "./sqlite-projection-store.js";
import { SingleWriterThreadJournal } from "./single-writer-thread-journal.js";
import { probeStateDurabilityCapability, type StateDurabilityCapability } from "./state-durability-probe.js";

export interface ProductionThreadStorageOptions {
  readonly threadId: ThreadId;
  readonly stateRoot: string;
  readonly ownerLabel: string;
  readonly artifactLimits?: Partial<Pick<FilesystemArtifactStoreOptions, "maxArtifactBytes" | "maxTotalArtifactBytes" | "minFreeBytes">>;
  readonly lockManager?: CreateFencedJsonlThreadJournalOptions["lockManager"];
  readonly stateDirectoryHooks?: CreateFencedJsonlThreadJournalOptions["stateDirectoryHooks"];
  readonly durabilityHooks?: DurabilitySyncHooks;
  readonly journalLayout?: "auto" | "legacy-jsonl" | "manifested-segments";
  readonly journalSegmentLimits?: {
    readonly maxSegmentBytes?: number;
    readonly maxSegmentRecords?: number;
  };
  readonly journalWriterQueueCapacity?: number;
  /** Optional projection store owned by the caller; enables projectionSync when provided. */
  readonly projectionStore?: ProjectionStore;
}

export interface ProductionThreadStorage {
  readonly journal: ThreadJournal;
  readonly artifactStore: ArtifactStore;
  readonly durability: StateDurabilityCapability;
  readonly projectionStore: ProjectionStore | null;
  readonly projectionSync: ThreadProjectionSync | null;
}

const defaultArtifactLimits = Object.freeze({
  maxArtifactBytes: 4 * 1024 * 1024,
  maxTotalArtifactBytes: 64 * 1024 * 1024,
  minFreeBytes: 16 * 1024 * 1024,
});

function resolveJournalLayout(options: ProductionThreadStorageOptions): "legacy-jsonl" | "manifested-segments" {
  const requested = options.journalLayout ?? "auto";
  if (requested !== "auto") return requested;
  if (existsSync(threadJournalManifestPath(options.stateRoot, options.threadId))) return "manifested-segments";
  if (existsSync(threadJournalPath(options.stateRoot, options.threadId))) return "legacy-jsonl";
  return "manifested-segments";
}

export function createProductionThreadStorage(options: ProductionThreadStorageOptions): ProductionThreadStorage {
  const limits = { ...defaultArtifactLimits, ...options.artifactLimits };
  const durability = probeStateDurabilityCapability({
    stateRoot: options.stateRoot,
    ...(options.durabilityHooks ? { hooks: options.durabilityHooks } : {}),
    ...(options.stateDirectoryHooks ? { stateDirectoryHooks: options.stateDirectoryHooks } : {}),
  });
  const artifactStore = new FilesystemArtifactStore({
    stateRoot: options.stateRoot,
    maxArtifactBytes: limits.maxArtifactBytes,
    maxTotalArtifactBytes: limits.maxTotalArtifactBytes,
    minFreeBytes: limits.minFreeBytes,
    ...(options.durabilityHooks ? { hooks: options.durabilityHooks } : {}),
    ...(options.stateDirectoryHooks ? { stateDirectoryHooks: options.stateDirectoryHooks } : {}),
  });
  const layout = resolveJournalLayout(options);
  const fencedJournal = layout === "manifested-segments"
    ? createFencedSegmentedThreadJournal({
        threadId: options.threadId,
        stateRoot: options.stateRoot,
        ownerLabel: options.ownerLabel,
        ...(options.lockManager ? { lockManager: options.lockManager } : {}),
        ...(options.stateDirectoryHooks ? { stateDirectoryHooks: options.stateDirectoryHooks } : {}),
        ...(options.durabilityHooks ? { durabilityHooks: options.durabilityHooks } : {}),
        ...(options.journalSegmentLimits ? { segmentOptions: options.journalSegmentLimits } : {}),
      })
    : createFencedJsonlThreadJournal({
        threadId: options.threadId,
        stateRoot: options.stateRoot,
        ownerLabel: options.ownerLabel,
        ...(options.lockManager ? { lockManager: options.lockManager } : {}),
        ...(options.stateDirectoryHooks ? { stateDirectoryHooks: options.stateDirectoryHooks } : {}),
        ...(options.durabilityHooks ? { durabilityHooks: options.durabilityHooks } : {}),
      });
  const validatingJournal = new ArtifactValidatingThreadJournal(fencedJournal, artifactStore, options.threadId);
  const journal = new SingleWriterThreadJournal(validatingJournal, { capacity: options.journalWriterQueueCapacity ?? 1024 });
  const projectionStore = options.projectionStore ?? null;
  return {
    artifactStore,
    durability,
    journal,
    projectionStore,
    projectionSync: projectionStore ? new ThreadProjectionSync({ journal, projectionStore }) : null,
  };
}

export interface OpenProductionThreadProjectionOptions {
  readonly stateRoot: string;
  readonly workerUrl?: URL;
  readonly busyTimeoutMs?: number;
  readonly queueCapacity?: number;
  readonly startupTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
}

/** Opens the rebuildable SQLite projection that lives beside the journal. */
export function openProductionThreadProjection(options: OpenProductionThreadProjectionOptions): Promise<SqliteProjectionStore> {
  return SqliteProjectionStore.open({
    databasePath: projectionDatabasePath(options.stateRoot),
    ...(options.workerUrl ? { workerUrl: options.workerUrl } : {}),
    ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
    ...(options.queueCapacity === undefined ? {} : { queueCapacity: options.queueCapacity }),
    ...(options.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: options.startupTimeoutMs }),
    ...(options.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: options.shutdownTimeoutMs }),
  });
}
