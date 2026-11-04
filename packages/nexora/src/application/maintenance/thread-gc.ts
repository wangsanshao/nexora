import { existsSync, lstatSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";

import type { ThreadId } from "../../domain/model.js";
import { artifactReferencesInRecords } from "../../domain/artifact-reference-extractor.js";
import type { ProjectionStore } from "../../ports/projection-store.js";
import { ThreadLockHeldError } from "../../ports/thread-lock.js";
import {
  deleteThreadStorage,
  readThreadDeletionMarker,
  type DeleteThreadStorageResult,
} from "../../adapters/persistence/delete-thread-storage.js";
import { DirectoryThreadLockManager } from "../../adapters/persistence/directory-thread-lock.js";
import type { DurabilitySyncHooks } from "../../adapters/persistence/durability-sync.js";
import { JsonlThreadJournal } from "../../adapters/persistence/jsonl-thread-journal.js";
import { SegmentedThreadJournal } from "../../adapters/persistence/segmented-thread-journal.js";
import {
  assertNonSymlinkDirectory,
  assertRegularFileIfExists,
  threadArtifactDirectoryPath,
  threadDirectoryPath,
  threadJournalManifestPath,
  threadJournalPath,
  threadLockDirectoryPath,
  threadLockRepairEvidenceDirectoryPath,
  threadsRootPath,
  type StateDirectoryPlatformHooks,
} from "../../adapters/persistence/state-directory.js";

export interface RetentionPolicy {
  readonly archivedTtlMs: number;
  readonly orphanArtifactGraceMs: number;
  readonly lockEvidenceTtlMs: number;
  readonly maxThreadsPerSweep: number;
  readonly maxBytesPerSweep: number;
}

export const defaultRetentionPolicy: RetentionPolicy = Object.freeze({
  archivedTtlMs: 30 * 24 * 60 * 60 * 1000,
  orphanArtifactGraceMs: 24 * 60 * 60 * 1000,
  lockEvidenceTtlMs: 7 * 24 * 60 * 60 * 1000,
  maxThreadsPerSweep: 64,
  maxBytesPerSweep: 2 * 1024 * 1024 * 1024,
});

export interface ThreadGcOptions {
  readonly stateRoot: string;
  readonly projectionStore: ProjectionStore;
  readonly dryRun?: boolean;
  readonly policy?: Partial<RetentionPolicy>;
  readonly stateDirectoryHooks?: StateDirectoryPlatformHooks;
  readonly durabilityHooks?: DurabilitySyncHooks;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  readonly deleteThread?: (threadId: ThreadId) => Promise<DeleteThreadStorageResult>;
}

export interface ThreadGcReport {
  readonly dryRun: boolean;
  readonly truncated: boolean;
  readonly threadsScanned: number;
  readonly threadsDeleted: readonly ThreadId[];
  readonly projectionRowsReconciled: number;
  readonly skippedLocked: readonly ThreadId[];
  readonly artifactsDeleted: number;
  readonly artifactBytesReclaimed: number;
  readonly lockEvidenceRemoved: number;
}

/**
 * Bounded retention sweep (ADR-0038). Only an explicit caller runs this; it
 * never triggers from normal CLI startup.
 */
export async function runThreadGc(options: ThreadGcOptions): Promise<ThreadGcReport> {
  const stateRoot = path.resolve(options.stateRoot);
  const policy = { ...defaultRetentionPolicy, ...options.policy };
  for (const [label, value] of Object.entries(policy)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`Retention ${label} must be a non-negative safe integer`);
    }
  }
  const now = options.now ?? Date.now;
  const dryRun = options.dryRun === true;
  const hooks = options.stateDirectoryHooks ?? {};
  const threadsRoot = threadsRootPath(stateRoot);
  if (existsSync(threadsRoot)) assertNonSymlinkDirectory(threadsRoot, "Thread root", hooks);
  const threadsDeleted: ThreadId[] = [];
  const skippedLocked: ThreadId[] = [];
  let projectionRowsReconciled = 0;
  let artifactsDeleted = 0;
  let artifactBytesReclaimed = 0;
  let lockEvidenceRemoved = 0;
  let truncated = false;
  let budgetBytes = 0;
  const deletedSet = new Set<string>();

  const deleteThread = options.deleteThread ?? (async (threadId: ThreadId) => {
    return deleteThreadStorage({
      stateRoot,
      threadId,
      ownerLabel: "nexora-gc",
      reason: "retention",
      ...(options.stateDirectoryHooks ? { stateDirectoryHooks: options.stateDirectoryHooks } : {}),
      ...(options.durabilityHooks ? { durabilityHooks: options.durabilityHooks } : {}),
      purgeProjection: async (value) => {
        await options.projectionStore.deleteThread(value);
      },
    });
  });

  const removeThread = async (threadId: ThreadId): Promise<boolean> => {
    if (threadsDeleted.length >= policy.maxThreadsPerSweep) {
      truncated = true;
      return false;
    }
    if (dryRun) {
      if (existsSync(threadLockDirectoryPath(stateRoot, threadId))) {
        if (!skippedLocked.includes(threadId)) skippedLocked.push(threadId);
        return false;
      }
      threadsDeleted.push(threadId);
      deletedSet.add(threadId);
      return true;
    }
    try {
      const result = await deleteThread(threadId);
      threadsDeleted.push(threadId);
      deletedSet.add(threadId);
      budgetBytes += result.removedBytes;
      if (budgetBytes >= policy.maxBytesPerSweep) {
        truncated = true;
      }
      return true;
    } catch (error) {
      if (error instanceof ThreadLockHeldError) {
        if (!skippedLocked.includes(threadId)) skippedLocked.push(threadId);
        return false;
      }
      throw error;
    }
  };

  // 1. Reconcile journal-less projection rows and finish interrupted deletes.
  const summaries = await options.projectionStore.listThreads({ limit: 500 });
  for (const summary of summaries) {
    options.signal?.throwIfAborted();
    if (truncated) break;
    const threadDirectory = threadDirectoryPath(stateRoot, summary.threadId);
    if (!existsSync(threadDirectory)) {
      if (dryRun) {
        projectionRowsReconciled += 1;
      } else {
        await options.projectionStore.deleteThread(summary.threadId);
        projectionRowsReconciled += 1;
      }
      continue;
    }
    if (readThreadDeletionMarker(stateRoot, summary.threadId, hooks).present) {
      await removeThread(summary.threadId);
    }
  }

  // 2. Archived Threads past their TTL.
  const archivedCutoff = now() - policy.archivedTtlMs;
  for (const summary of summaries) {
    options.signal?.throwIfAborted();
    if (truncated) break;
    if (deletedSet.has(summary.threadId) || summary.lifecycle !== "archived" || summary.archivedAt === null) {
      continue;
    }
    const archivedAt = Date.parse(summary.archivedAt);
    if (!Number.isFinite(archivedAt) || archivedAt > archivedCutoff) {
      continue;
    }
    await removeThread(summary.threadId);
  }

  // 3. Orphan artifacts and stale lock evidence for the Threads that remain.
  const remaining = existsSync(threadsRoot)
    ? readdirSync(threadsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    : [];
  const orphanCutoff = now() - policy.orphanArtifactGraceMs;
  const lockEvidenceCutoff = now() - policy.lockEvidenceTtlMs;
  for (const directoryName of remaining) {
    options.signal?.throwIfAborted();
    if (truncated) break;
    const threadId = decodeURIComponent(directoryName) as ThreadId;
    const threadDirectory = threadDirectoryPath(stateRoot, threadId);
    if (threadDirectory !== path.join(threadsRoot, directoryName) || !existsSync(threadDirectory)) continue;
    if (deletedSet.has(threadId) || skippedLocked.includes(threadId)) {
      continue;
    }
    const sweep = () => {
      const artifacts = collectOrphanArtifacts(stateRoot, threadId, orphanCutoff, options);
      if (dryRun) {
        artifactsDeleted += artifacts.files.length;
        artifactBytesReclaimed += artifacts.bytes;
      } else {
        for (const file of artifacts.files) {
          options.signal?.throwIfAborted();
          unlinkSync(file.path);
          artifactsDeleted += 1;
          artifactBytesReclaimed += file.sizeBytes;
          budgetBytes += file.sizeBytes;
        }
      }
      const evidence = threadLockRepairEvidenceDirectoryPath(stateRoot, threadId);
      if (existsSync(evidence)) {
        assertNonSymlinkDirectory(evidence, "Thread lock repair evidence directory", hooks);
        if (statSync(evidence).mtimeMs < lockEvidenceCutoff) {
          if (!dryRun) rmSync(evidence, { recursive: true, force: true });
          lockEvidenceRemoved += 1;
        }
      }
    };
    try {
      if (dryRun) {
        if (existsSync(threadLockDirectoryPath(stateRoot, threadId))) {
          skippedLocked.push(threadId);
          continue;
        }
        sweep();
      } else {
        const lock = new DirectoryThreadLockManager(hooks).acquire({
          threadId,
          threadDirectory,
          ownerLabel: "nexora-gc",
        }, options.signal);
        try {
          await lock.withMutation(sweep, options.signal);
        } finally {
          await lock.release();
        }
      }
    } catch (error) {
      if (error instanceof ThreadLockHeldError) {
        skippedLocked.push(threadId);
        continue;
      }
      throw error;
    }
    if (budgetBytes >= policy.maxBytesPerSweep) {
      truncated = true;
    }
  }

  return {
    dryRun,
    truncated,
    threadsScanned: remaining.length,
    threadsDeleted,
    projectionRowsReconciled,
    skippedLocked,
    artifactsDeleted,
    artifactBytesReclaimed,
    lockEvidenceRemoved,
  };
}

function collectOrphanArtifacts(
  stateRoot: string,
  threadId: ThreadId,
  cutoffMs: number,
  options: ThreadGcOptions,
): { files: readonly { path: string; sizeBytes: number }[]; bytes: number } {
  const directory = threadArtifactDirectoryPath(stateRoot, threadId);
  if (!existsSync(directory)) {
    return { files: [], bytes: 0 };
  }
  let referenced: ReadonlySet<string>;
  try {
    assertNonSymlinkDirectory(directory, "Thread artifacts directory", options.stateDirectoryHooks ?? {});
    referenced = referencedArtifactHashes(stateRoot, threadId, options);
  } catch {
    // Unreadable journals must not turn an orphan sweep into data loss.
    return { files: [], bytes: 0 };
  }
  const files: { path: string; sizeBytes: number }[] = [];
  let bytes = 0;
  const stack = [directory];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".bin")) {
        continue;
      }
      const hash = `sha256:${entry.name.slice(0, -4)}`;
      if (referenced.has(hash)) {
        continue;
      }
      let stat;
      try {
        assertRegularFileIfExists(entryPath, "Thread artifact", options.stateDirectoryHooks ?? {});
        stat = lstatSync(entryPath);
      } catch {
        continue;
      }
      if (stat.mtimeMs >= cutoffMs) {
        continue;
      }
      files.push({ path: entryPath, sizeBytes: stat.size });
      bytes += stat.size;
    }
  }
  return { files, bytes };
}

function referencedArtifactHashes(stateRoot: string, threadId: ThreadId, options: ThreadGcOptions): ReadonlySet<string> {
  const hooks = options.stateDirectoryHooks ? { stateDirectoryHooks: options.stateDirectoryHooks } : {};
  const records = existsSync(threadJournalManifestPath(stateRoot, threadId))
    ? SegmentedThreadJournal.readRecords(threadId, stateRoot, hooks)
    : JsonlThreadJournal.readRecords(threadId, threadJournalPath(stateRoot, threadId), hooks);
  return new Set(artifactReferencesInRecords(records).map((reference) => reference.hash));
}
