import { existsSync } from "node:fs";

import { type ThreadId } from "../../domain/model.js";
import type { ArtifactStore } from "../../ports/artifact-store.js";
import type { ThreadJournal } from "../../ports/thread-journal.js";
import { ArtifactValidatingThreadJournal } from "./artifact-validating-thread-journal.js";
import type { DurabilitySyncHooks } from "./durability-sync.js";
import { createFencedJsonlThreadJournal, createFencedSegmentedThreadJournal, type CreateFencedJsonlThreadJournalOptions } from "./fenced-thread-journal.js";
import { FilesystemArtifactStore, type FilesystemArtifactStoreOptions } from "./filesystem-artifact-store.js";
import { threadJournalManifestPath, threadJournalPath } from "./state-directory.js";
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
}

export interface ProductionThreadStorage {
  readonly journal: ThreadJournal;
  readonly artifactStore: ArtifactStore;
  readonly durability: StateDurabilityCapability;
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
  return {
    artifactStore,
    durability,
    journal: new SingleWriterThreadJournal(validatingJournal, { capacity: options.journalWriterQueueCapacity ?? 1024 }),
  };
}
