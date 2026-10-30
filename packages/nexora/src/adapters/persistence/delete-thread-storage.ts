import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import type { ThreadId } from "../../domain/model.js";
import type { ThreadLockManager } from "../../ports/thread-lock.js";
import { DirectoryThreadLockManager } from "./directory-thread-lock.js";
import type { DurabilitySyncHooks } from "./durability-sync.js";
import { syncDirectoryStrict } from "./durability-sync.js";
import { JsonlThreadJournal } from "./jsonl-thread-journal.js";
import { SegmentedThreadJournal } from "./segmented-thread-journal.js";
import {
  assertNonSymlinkDirectory,
  assertStateDirectory,
  threadDeletionMarkerPath,
  threadDirectoryPath,
  threadJournalManifestPath,
  threadJournalPath,
  threadsRootPath,
  type StateDirectoryPlatformHooks,
} from "./state-directory.js";

export type ThreadDeletionReason = "user" | "retention";

export interface ThreadDeletionMarker {
  readonly schemaVersion: 1;
  readonly threadId: ThreadId;
  readonly requestedAt: string;
  readonly reason: ThreadDeletionReason;
}

export interface ThreadDeletionMarkerState {
  readonly present: boolean;
  /** Parsed marker, or null when the file exists but is not a valid marker. */
  readonly marker: ThreadDeletionMarker | null;
}

export interface DeleteThreadStorageOptions {
  readonly stateRoot: string;
  readonly threadId: ThreadId;
  readonly ownerLabel: string;
  readonly reason?: ThreadDeletionReason;
  readonly stateDirectoryHooks?: StateDirectoryPlatformHooks;
  readonly durabilityHooks?: DurabilitySyncHooks;
  readonly lockManager?: ThreadLockManager;
  /** Removes the projection rows for this Thread; called even when the journal is already gone. */
  readonly purgeProjection?: (threadId: ThreadId) => Promise<void>;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  /** Upper bound for the artifact accounting walk. */
  readonly maxScannedEntries?: number;
}

export interface DeleteThreadStorageResult {
  readonly threadId: ThreadId;
  readonly status: "deleted" | "already_deleted";
  /** True when a deletion marker from an earlier attempt was found. */
  readonly resumed: boolean;
  readonly removedArtifacts: number;
  readonly removedBytes: number;
  readonly scanTruncated: boolean;
}

const defaultMaxScannedEntries = 100_000;
const markerFileMode = 0o600;

/**
 * Deletes one Thread from the state directory. The durable marker makes the
 * operation re-entrant: a crash after the marker survives as a resumed delete,
 * while a missing journal is treated as already deleted and still reconciles
 * the projection.
 *
 * Ordering follows ADR-0038: exclusive lock -> marker -> release -> projection
 * purge -> directory removal -> parent directory sync.
 */
export async function deleteThreadStorage(options: DeleteThreadStorageOptions): Promise<DeleteThreadStorageResult> {
  const stateRoot = path.resolve(options.stateRoot);
  const now = options.now ?? Date.now;
  const hooks = options.stateDirectoryHooks ?? {};
  const maxScannedEntries = options.maxScannedEntries ?? defaultMaxScannedEntries;
  const threadDirectory = threadDirectoryPath(stateRoot, options.threadId);

  if (existsSync(stateRoot)) {
    assertStateDirectory(stateRoot, hooks);
  }
  if (!existsSync(threadDirectory)) {
    await options.purgeProjection?.(options.threadId);
    return {
      threadId: options.threadId,
      status: "already_deleted",
      resumed: false,
      removedArtifacts: 0,
      removedBytes: 0,
      scanTruncated: false,
    };
  }
  assertNonSymlinkDirectory(threadDirectory, "Thread directory", hooks);

  const existingMarker = readThreadDeletionMarker(stateRoot, options.threadId, hooks);
  const lockManager = options.lockManager ?? new DirectoryThreadLockManager(hooks);
  const lock = await lockManager.acquire(
    { threadId: options.threadId, threadDirectory, ownerLabel: options.ownerLabel },
    options.signal,
  );
  try {
    if (!existingMarker.present) {
      await lock.withMutation(
        () =>
          writeThreadDeletionMarker(stateRoot, options.threadId, {
            reason: options.reason ?? "user",
            now,
            hooks,
          }),
        options.signal,
      );
    }
    barrierExistingJournal(options.threadId, stateRoot, hooks, options.durabilityHooks);
  } finally {
    await lock.release(options.signal);
  }

  const accounting = accountArtifacts(path.join(threadDirectory, "artifacts"), maxScannedEntries);
  await options.purgeProjection?.(options.threadId);
  rmSync(threadDirectory, { recursive: true, force: false });
  syncDirectoryStrict(threadsRootPath(stateRoot), hooks);

  return {
    threadId: options.threadId,
    status: "deleted",
    resumed: existingMarker.present,
    removedArtifacts: accounting.files,
    removedBytes: accounting.bytes,
    scanTruncated: accounting.truncated,
  };
}

export function writeThreadDeletionMarker(
  stateRoot: string,
  threadId: ThreadId,
  options: {
    readonly reason: ThreadDeletionReason;
    readonly now?: () => number;
    readonly hooks?: StateDirectoryPlatformHooks;
  } = { reason: "user" },
): ThreadDeletionMarker {
  const marker: ThreadDeletionMarker = {
    schemaVersion: 1,
    threadId,
    requestedAt: new Date((options.now ?? Date.now)()).toISOString(),
    reason: options.reason,
  };
  const markerPath = threadDeletionMarkerPath(stateRoot, threadId);
  const bytes = Buffer.from(`${JSON.stringify(marker)}\n`, "utf8");
  const fd = openSync(markerPath, "wx", markerFileMode);
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectoryStrict(path.dirname(markerPath), options.hooks ?? {});
  return marker;
}

export function readThreadDeletionMarker(
  stateRoot: string,
  threadId: ThreadId,
  hooks: StateDirectoryPlatformHooks = {},
): ThreadDeletionMarkerState {
  const markerPath = threadDeletionMarkerPath(stateRoot, threadId);
  if (!existsSync(markerPath)) {
    return { present: false, marker: null };
  }
  const stat = lstatSync(markerPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("Thread deletion marker must be a regular file");
  }
  if ((hooks.platform ?? process.platform) !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error("Thread deletion marker must be private to the current user");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch {
    return { present: true, marker: null };
  }
  if (!isDeletionMarker(parsed) || parsed.threadId !== threadId) {
    return { present: true, marker: null };
  }
  return { present: true, marker: parsed };
}

function isDeletionMarker(value: unknown): value is ThreadDeletionMarker {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const marker = value as Record<string, unknown>;
  return (
    Object.keys(marker).sort().join(",") === "reason,requestedAt,schemaVersion,threadId" &&
    marker.schemaVersion === 1 &&
    typeof marker.threadId === "string" &&
    typeof marker.requestedAt === "string" &&
    (marker.reason === "user" || marker.reason === "retention")
  );
}

/** Best-effort barrier of the existing journal; deletion does not depend on journal integrity. */
function barrierExistingJournal(
  threadId: ThreadId,
  stateRoot: string,
  hooks: StateDirectoryPlatformHooks,
  durabilityHooks: DurabilitySyncHooks | undefined,
): void {
  const manifestPath = threadJournalManifestPath(stateRoot, threadId);
  const jsonlPath = threadJournalPath(stateRoot, threadId);
  try {
    if (existsSync(manifestPath)) {
      const journal = new SegmentedThreadJournal(threadId, stateRoot, {
        ...(durabilityHooks ? { durabilityHooks } : {}),
        stateDirectoryHooks: hooks,
      });
      barrierJournal(journal);
      return;
    }
    if (existsSync(jsonlPath)) {
      const journal = new JsonlThreadJournal(threadId, jsonlPath, {
        ...(durabilityHooks ? { durabilityHooks } : {}),
        stateDirectoryHooks: hooks,
      });
      barrierJournal(journal);
      return;
    }
  } catch {
    // A corrupt or unreadable journal is still deletable; the marker already records intent.
  }
}

function barrierJournal(journal: JsonlThreadJournal | SegmentedThreadJournal): void {
  try {
    const records = journal.readAll();
    if (records.length > 0) {
      journal.barrier({ throughRecordSequence: records.at(-1)!.recordSequence });
    }
  } finally {
    journal.close();
  }
}

function accountArtifacts(directory: string, maxEntries: number): {
  readonly files: number;
  readonly bytes: number;
  readonly truncated: boolean;
} {
  if (!existsSync(directory)) {
    return { files: 0, bytes: 0, truncated: false };
  }
  let files = 0;
  let bytes = 0;
  let visited = 0;
  const stack = [directory];
  while (stack.length > 0) {
    if (visited >= maxEntries) {
      return { files, bytes, truncated: true };
    }
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > maxEntries) {
        return { files, bytes, truncated: true };
      }
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      try {
        bytes += statSync(entryPath).size;
        files += 1;
      } catch {
        // A concurrent unlink cannot make the accounting walk fail the delete.
      }
    }
  }
  return { files, bytes, truncated: false };
}
