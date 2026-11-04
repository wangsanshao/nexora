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
import {
  assertStateDirectory,
  projectionBackupDirectoryPath,
  projectionDatabasePath,
  threadJournalManifestPath,
  threadJournalPath,
  type StateDirectoryPlatformHooks,
} from "./state-directory.js";
import {
  backupProjectionDatabase,
  removeProjectionDatabaseFiles,
  type ProjectionBackupInfo,
} from "./projection-backup.js";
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
  readonly supportsImageInput: boolean;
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
    supportsImageInput: layout === "manifested-segments",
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
  /** Back up and recreate a corrupt database instead of failing closed. */
  readonly recoverCorrupt?: boolean;
  readonly backupDirectory?: string;
  readonly maxBackups?: number;
  readonly onRecovered?: (info: ProjectionBackupInfo) => void;
  /** Windows ACL and POSIX mode/ownership verification for the state directory. */
  readonly stateDirectoryHooks?: StateDirectoryPlatformHooks;
}

/**
 * Opens the rebuildable SQLite projection that lives beside the journal.
 *
 * A corrupt database is backed up (bounded, private) and recreated from the
 * journal by the caller's existing sync path; any other startup failure,
 * including a newer schema, still fails closed.
 */
export async function openProductionThreadProjection(options: OpenProductionThreadProjectionOptions): Promise<SqliteProjectionStore> {
  // The projection lives inside the state directory and inherits its privacy boundary.
  assertStateDirectory(options.stateRoot, options.stateDirectoryHooks ?? {});
  const databasePath = projectionDatabasePath(options.stateRoot);
  const open = () =>
    SqliteProjectionStore.open({
      databasePath,
      ...(options.workerUrl ? { workerUrl: options.workerUrl } : {}),
      ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
      ...(options.queueCapacity === undefined ? {} : { queueCapacity: options.queueCapacity }),
      ...(options.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: options.startupTimeoutMs }),
      ...(options.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: options.shutdownTimeoutMs }),
    });
  try {
    return await open();
  } catch (error) {
    if (options.recoverCorrupt === false || !isProjectionCorruption(error)) {
      throw error;
    }
    const backup = backupProjectionDatabase({
      databasePath,
      backupDirectory: options.backupDirectory ?? projectionBackupDirectoryPath(options.stateRoot),
      ...(options.maxBackups === undefined ? {} : { maxBackups: options.maxBackups }),
    });
    removeProjectionDatabaseFiles(databasePath);
    const store = await open();
    options.onRecovered?.(backup);
    return store;
  }
}

export function isProjectionCorruption(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error && !seen.has(current); depth += 1) {
    seen.add(current);
    if (/not a database|database disk image is malformed|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(current.message)) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
