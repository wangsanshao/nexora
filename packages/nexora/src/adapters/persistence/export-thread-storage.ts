import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";

import type { ThreadId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import type { ArtifactReference } from "../../domain/artifacts.js";
import { artifactReferencesInRecords } from "../../domain/artifact-reference-extractor.js";
import { ThreadLockHeldError } from "../../ports/thread-lock.js";
import { DirectoryThreadLockManager } from "./directory-thread-lock.js";
import { FilesystemArtifactStore } from "./filesystem-artifact-store.js";
import type { DurabilitySyncHooks } from "./durability-sync.js";
import { JsonlThreadJournal } from "./jsonl-thread-journal.js";
import { SegmentedThreadJournal } from "./segmented-thread-journal.js";
import {
  threadArtifactPath,
  threadDirectoryPath,
  threadJournalManifestPath,
  threadJournalPath,
  type StateDirectoryPlatformHooks,
} from "./state-directory.js";

export interface ExportThreadStorageOptions {
  readonly stateRoot: string;
  readonly threadId: ThreadId;
  readonly outDirectory: string;
  readonly includeArtifacts?: boolean;
  readonly stateDirectoryHooks?: StateDirectoryPlatformHooks;
  readonly durabilityHooks?: DurabilitySyncHooks;
  readonly maxExportBytes?: number;
  readonly maxExportArtifacts?: number;
  readonly now?: () => number;
}

export interface ExportThreadStorageResult {
  readonly threadId: ThreadId;
  readonly outDirectory: string;
  readonly recordCount: number;
  readonly filteredRecords: number;
  readonly artifactCount: number;
  readonly artifactBytes: number;
  readonly canonical: boolean;
}

export class ThreadExportError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "ThreadExportError";
    this.code = code;
  }
}

const defaultMaxExportBytes = 512 * 1024 * 1024;
const defaultMaxExportArtifacts = 10_000;
const manifestFileName = "manifest.json";
const recordsFileName = "records.jsonl";

/**
 * Exports one Thread as a filtered, non-canonical snapshot (ADR-0038).
 * Records are limited to the barrier-confirmed prefix, opaque provider state is
 * dropped by default, and the result is staged in a temporary directory before
 * an atomic rename so failures never leave a partial export.
 */
export async function exportThreadStorage(options: ExportThreadStorageOptions): Promise<ExportThreadStorageResult> {
  const stateRoot = path.resolve(options.stateRoot);
  const outDirectory = path.resolve(options.outDirectory);
  const maxExportBytes = options.maxExportBytes ?? defaultMaxExportBytes;
  const maxExportArtifacts = options.maxExportArtifacts ?? defaultMaxExportArtifacts;
  for (const [label, value] of [
    ["maxExportBytes", maxExportBytes],
    ["maxExportArtifacts", maxExportArtifacts],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new ThreadExportError("export_limit_invalid", `Export ${label} must be a positive safe integer`);
    }
  }
  if (existsSync(outDirectory)) {
    throw new ThreadExportError("export_target_exists", "Export target already exists");
  }

  const records = await readConfirmedRecords(stateRoot, options);
  const filtered = records.filter(isOpaqueStateRecord);
  const exported = records.filter((record) => !isOpaqueStateRecord(record));
  const recordBytes = exported.reduce((total, record) => total + Buffer.byteLength(JSON.stringify(record), "utf8") + 1, 0);
  if (recordBytes > maxExportBytes) {
    throw new ThreadExportError("export_too_large", "Export exceeds the configured byte limit");
  }

  const references = collectArtifacts(exported, options.threadId);
  const artifacts = options.includeArtifacts ? references : [];
  if (artifacts.length > maxExportArtifacts) {
    throw new ThreadExportError("export_too_large", "Export exceeds the configured artifact limit");
  }
  let totalBytes = recordBytes;
  for (const artifact of artifacts) {
    const artifactPath = threadArtifactPath(stateRoot, options.threadId, artifact.hash);
    if (!existsSync(artifactPath)) {
      throw new ThreadExportError("export_artifact_missing", "Export artifact is missing from the state directory");
    }
    totalBytes += artifact.sizeBytes;
  }
  if (totalBytes > maxExportBytes) {
    throw new ThreadExportError("export_too_large", "Export exceeds the configured byte limit");
  }

  const parent = path.dirname(outDirectory);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const staging = path.join(parent, `.${path.basename(outDirectory)}.export-${process.pid}-${randomUUID()}`);
  mkdirSync(staging, { mode: 0o700 });
  try {
    writeFileDurable(path.join(staging, recordsFileName), `${exported.map((record) => JSON.stringify(record)).join("\n")}${exported.length > 0 ? "\n" : ""}`);
    const manifestArtifacts: Array<{ hash: string; sizeBytes: number; relativePath: string }> = [];
    const artifactStore = new FilesystemArtifactStore({
      stateRoot, maxArtifactBytes: maxExportBytes, maxTotalArtifactBytes: maxExportBytes, minFreeBytes: 0,
      ...(options.stateDirectoryHooks ? { stateDirectoryHooks: options.stateDirectoryHooks } : {}),
    });
    for (const artifact of artifacts) {
      const hex = artifact.hash.slice("sha256:".length);
      const relativePath = path.posix.join("artifacts", `${hex}.bin`);
      const target = path.join(staging, relativePath);
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      writeFileDurable(target, await artifactStore.read(artifact));
      manifestArtifacts.push({ hash: artifact.hash, sizeBytes: artifact.sizeBytes, relativePath });
    }
    writeFileDurable(path.join(staging, manifestFileName), `${JSON.stringify({
      protocol: "nexora.export",
      version: 1,
      threadId: options.threadId,
      exportedAt: new Date((options.now ?? Date.now)()).toISOString(),
      recordCount: exported.length,
      canonical: filtered.length === 0,
      selfContained: filtered.length === 0 && (references.length === 0 || options.includeArtifacts === true),
      filtered: filtered.length === 0 ? [] : ["provider_opaque_state"],
      includeArtifacts: options.includeArtifacts === true,
      artifacts: manifestArtifacts,
    }, null, 2)}\n`);
    renameSync(staging, outDirectory);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (typeof error === "object" && error !== null && "code" in error && ["EEXIST", "ENOTEMPTY"].includes(String(error.code))) {
      throw new ThreadExportError("export_target_exists", "Export target already exists", { cause: error });
    }
    if (error instanceof ThreadExportError) {
      throw error;
    }
    throw new ThreadExportError("export_failed", "Export failed", { cause: error });
  }

  return {
    threadId: options.threadId,
    outDirectory,
    recordCount: exported.length,
    filteredRecords: filtered.length,
    artifactCount: artifacts.length,
    artifactBytes: artifacts.reduce((total, artifact) => total + artifact.sizeBytes, 0),
    canonical: filtered.length === 0,
  };
}

async function readConfirmedRecords(stateRoot: string, options: ExportThreadStorageOptions): Promise<readonly ThreadRecord[]> {
  const manifestPath = threadJournalManifestPath(stateRoot, options.threadId);
  const jsonlPath = threadJournalPath(stateRoot, options.threadId);
  const hooks = options.stateDirectoryHooks ? { stateDirectoryHooks: options.stateDirectoryHooks } : {};
  try {
    if (existsSync(manifestPath)) {
      return SegmentedThreadJournal.readRecords(options.threadId, stateRoot, { ...hooks, durableOnly: true });
    }
    if (!existsSync(jsonlPath)) {
      throw new ThreadExportError("export_thread_not_found", "Export Thread journal does not exist");
    }
    // Legacy journals have no published durable watermark, so capture their
    // recoverable prefix only while no writer can append to it.
    const lock = new DirectoryThreadLockManager(options.stateDirectoryHooks).acquire({
      threadId: options.threadId,
      threadDirectory: threadDirectoryPath(stateRoot, options.threadId),
      ownerLabel: "nexora-export",
    });
    try {
      return await lock.withMutation(() => JsonlThreadJournal.readRecords(options.threadId, jsonlPath, hooks));
    } finally {
      await lock.release();
    }
  } catch (error) {
    if (error instanceof ThreadExportError) throw error;
    if (error instanceof ThreadLockHeldError) {
      throw new ThreadExportError("export_thread_locked", "Export legacy Thread journal is locked", { cause: error });
    }
    throw new ThreadExportError("export_journal_invalid", "Export Thread journal is unreadable or invalid", { cause: error });
  }
}

function isOpaqueStateRecord(record: ThreadRecord): boolean {
  return record.payload.type === "modelItem.appended" && record.payload.item.itemType === "provider_opaque_state";
}

function collectArtifacts(
  records: readonly ThreadRecord[],
  threadId: ThreadId,
): readonly ArtifactReference[] {
  let references: readonly ArtifactReference[];
  try {
    references = artifactReferencesInRecords(records);
  } catch {
    throw new ThreadExportError("export_artifact_invalid", "Export artifact references are invalid");
  }
  if (references.some((reference) => reference.threadId !== threadId)) {
    throw new ThreadExportError("export_artifact_invalid", "Export artifact belongs to another Thread");
  }
  return [...references].sort((left, right) => left.hash.localeCompare(right.hash));
}

function writeFileDurable(filePath: string, contents: string | Uint8Array): void {
  const bytes = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
  const fd = openSync(filePath, "wx", 0o600);
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
