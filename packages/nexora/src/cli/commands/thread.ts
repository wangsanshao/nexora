import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

import { deleteThreadStorage } from "../../adapters/persistence/delete-thread-storage.js";
import { DirectoryThreadLockManager, inspectThreadLockOwner } from "../../adapters/persistence/directory-thread-lock.js";
import { exportThreadStorage } from "../../adapters/persistence/export-thread-storage.js";
import { JsonlThreadJournal } from "../../adapters/persistence/jsonl-thread-journal.js";
import { createProductionThreadStorage } from "../../adapters/persistence/production-thread-storage.js";
import { SegmentedThreadJournal } from "../../adapters/persistence/segmented-thread-journal.js";
import type { SqliteProjectionStore } from "../../adapters/persistence/sqlite-projection-store.js";
import { assertStateDirectory, threadDirectoryPath, threadJournalManifestPath, threadJournalPath, threadLockDirectoryPath, threadsRootPath } from "../../adapters/persistence/state-directory.js";
import type { StepSnapshotMaterialSource } from "../../application/actor/step-snapshot-capture.js";
import { ThreadActor } from "../../application/actor/thread-actor.js";
import { ThreadProjectionSync } from "../../application/projection/thread-projection-sync.js";
import { commandId, correlationId, threadId } from "../../domain/model.js";
import type { ThreadProjectionSnapshot, ThreadProjectionSummary } from "../../ports/projection-store.js";
import { CliIdSource, cliStepSnapshotLimits, fixedClock } from "../limits.js";
import { formatCliError } from "../output.js";
import { openCliProjection } from "../surface.js";
import type { CliIo, CliRunOptions } from "../types.js";

interface ThreadCommandArgs {
  readonly command: "list" | "show" | "resume" | "archive" | "delete" | "export" | "search" | "repair";
  readonly query: string | null;
  readonly threadId: string | null;
  readonly stateRoot: string;
  readonly limit: number;
  readonly confirmed: boolean;
  readonly outPath: string | null;
  readonly includeArtifacts: boolean;
  readonly listLocks: boolean;
}

const defaultThreadListLimit = 50;
const maxThreadListLimit = 500;
const maxShownTurns = 100;

function parseThreadArgs(args: readonly string[]): ThreadCommandArgs | { readonly error: string } {
  const [command, ...rest] = args;
  if (command !== "list" && command !== "show" && command !== "resume" && command !== "archive" && command !== "delete" && command !== "export" && command !== "search" && command !== "repair") {
    return { error: "thread requires list, show, search, resume, archive, delete, export or repair" };
  }
  let stateRoot = process.env.NEXORA_STATE_DIR ?? path.join(tmpdir(), "nexora-stage2-state");
  let limit = defaultThreadListLimit;
  let requestedThreadId: string | null = null;
  let confirmed = false;
  let outPath: string | null = null;
  let includeArtifacts = false;
  let query: string | null = null;
  let listLocks = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--state-dir") {
      const value = rest[++index];
      if (!value || value.includes("\0")) return { error: "--state-dir requires a valid path" };
      stateRoot = path.resolve(value);
    } else if (arg === "--limit" && (command === "list" || command === "search")) {
      const value = rest[++index];
      const parsed = value === undefined ? Number.NaN : Number(value);
      if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > maxThreadListLimit) {
        return { error: `--limit must be an integer between 1 and ${maxThreadListLimit}` };
      }
      limit = parsed;
    } else if (arg === "--yes" && command === "delete") {
      confirmed = true;
    } else if (arg === "--out" && command === "export") {
      const value = rest[++index];
      if (!value || value.includes("\0")) return { error: "--out requires a valid path" };
      outPath = path.resolve(value);
    } else if (arg === "--include-artifacts" && command === "export") {
      includeArtifacts = true;
    } else if (arg === "--list" && command === "repair") {
      listLocks = true;
    } else if (!arg.startsWith("--") && command === "search" && query === null) {
      query = arg;
    } else if (!arg.startsWith("--") && command !== "list" && command !== "search" && requestedThreadId === null) {
      requestedThreadId = arg;
    } else {
      return { error: "Unknown thread option" };
    }
  }
  if (command !== "list" && command !== "search" && command !== "repair" && requestedThreadId === null) return { error: `thread ${command} requires a thread ID` };
  if (command === "repair" && listLocks && requestedThreadId !== null) return { error: "thread repair --list takes no thread ID" };
  if (command === "search" && (query === null || query.length > 256 || query.includes("\0"))) {
    return { error: "thread search requires a query of at most 256 characters" };
  }
  if (command === "delete" && !confirmed) return { error: "thread delete requires --yes" };
  if (command === "export" && outPath === null) return { error: "thread export requires --out" };
  if (requestedThreadId !== null && (requestedThreadId.length > 512 || requestedThreadId.includes("\0") || requestedThreadId === "." || requestedThreadId === "..")) {
    return { error: "thread ID is invalid" };
  }
  return { command, query, threadId: requestedThreadId, stateRoot, limit, confirmed, outPath, includeArtifacts, listLocks };
}

export async function runThreadCommand(args: readonly string[], io: CliIo, options: CliRunOptions): Promise<number> {
  const parsed = parseThreadArgs(args);
  if ("error" in parsed) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  if (parsed.command === "repair") {
    return repairThreadCommand(parsed.stateRoot, parsed.threadId, parsed.listLocks, io);
  }
  if (!existsSync(parsed.stateRoot)) {
    if (parsed.command === "list") {
      writeThreadList(io, []);
      return 0;
    }
    if (parsed.command === "search") {
      writeThreadSearch(io, parsed.query!, { results: [], truncated: false });
      return 0;
    }
    io.stderr.write("thread_not_found\n");
    return 1;
  }
  try {
    assertStateDirectory(parsed.stateRoot);
  } catch (error) {
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  if (parsed.command === "archive") {
    return archiveThreadCommand(parsed.stateRoot, threadId(parsed.threadId!), io, options);
  }
  if (parsed.command === "delete") {
    return deleteThreadCommand(parsed.stateRoot, threadId(parsed.threadId!), io, options);
  }
  if (parsed.command === "export") {
    return exportThreadCommand(parsed.stateRoot, threadId(parsed.threadId!), parsed.outPath!, parsed.includeArtifacts, io);
  }
  let projection: SqliteProjectionStore | null = null;
  try {
    projection = await openCliProjection(parsed.stateRoot, io, options);
  } catch {
    io.stderr.write("Projection: unavailable (sqlite_projection_unavailable)\n");
    return 1;
  }
  try {
    if (parsed.command === "list") {
      writeThreadList(io, await projection.listThreads({ limit: parsed.limit }));
      return 0;
    }
    if (parsed.command === "search") {
      const response = await projection.searchThreads({ query: parsed.query!, limit: parsed.limit });
      writeThreadSearch(io, parsed.query!, response);
      return 0;
    }
    const id = threadId(parsed.threadId!);
    if (parsed.command === "resume") {
      await projection.close().catch(() => undefined);
      projection = null;
      return await resumeThreadCommand(parsed.stateRoot, id, io, options);
    }
    let snapshot = await projection.readThread(id);
    snapshot ??= await rebuildThreadProjection(projection, parsed.stateRoot, id);
    if (!snapshot) {
      io.stderr.write("thread_not_found\n");
      return 1;
    }
    writeThreadSnapshot(io, snapshot);
    return 0;
  } catch (error) {
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  } finally {
    await projection?.close().catch(() => undefined);
  }
}

async function repairThreadCommand(
  stateRoot: string,
  id: string | null,
  listLocks: boolean,
  io: CliIo,
): Promise<number> {
  if (id === null || listLocks) {
    return listThreadLocks(stateRoot, io);
  }
  return repairThreadLock(stateRoot, threadId(id), io);
}

/**
 * Lists residual lock candidates (a lock whose recorded owner pid is gone),
 * read-only. Active locks and unreadable lock directories are skipped, never
 * cleaned: only an explicit `thread repair <threadId>` breaks a lock.
 */
function listThreadLocks(stateRoot: string, io: CliIo): number {
  const candidates: { threadId: string; pid: number; ownerLabel: string; acquiredAt: string }[] = [];
  if (existsSync(stateRoot) && existsSync(threadsRootPath(stateRoot))) {
    for (const entry of readdirSync(threadsRootPath(stateRoot), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const id = decodeURIComponent(entry.name);
        const inspection = inspectThreadLockOwner(threadDirectoryPath(stateRoot, id));
        if (inspection === null || isProcessAlive(inspection.pid)) continue;
        candidates.push({ threadId: id, pid: inspection.pid, ownerLabel: inspection.ownerLabel, acquiredAt: inspection.acquiredAt });
      } catch {
        // An unreadable lock or non-canonical directory name cannot be described
        // safely; skip rather than misreport.
        continue;
      }
    }
  }
  writeThreadRepairList(io, candidates);
  return 0;
}

async function repairThreadLock(
  stateRoot: string,
  id: ReturnType<typeof threadId>,
  io: CliIo,
): Promise<number> {
  try {
    if (!existsSync(threadLockDirectoryPath(stateRoot, id))) {
      io.stderr.write("thread_lock_not_held\n");
      return 1;
    }
    const threadDirectory = threadDirectoryPath(stateRoot, id);
    const inspection = inspectThreadLockOwner(threadDirectory);
    if (inspection === null) {
      io.stderr.write("thread_lock_not_held\n");
      return 1;
    }
    // Fail closed while the recorded owner may still be alive; the repair below
    // re-validates ownership before renaming anything.
    if (isProcessAlive(inspection.pid)) {
      io.stderr.write("thread_lock_held\n");
      return 1;
    }
    const result = await new DirectoryThreadLockManager().repairAfterConfirmedStop({
      threadDirectory,
      evidence: { kind: "recorded-owner-stopped", confirmedStoppedPid: inspection.pid },
    });
    writeThreadRepair(io, id, result.archivedLockPath);
    return 0;
  } catch (error) {
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function writeThreadRepairList(
  io: CliIo,
  candidates: readonly { readonly threadId: string; readonly pid: number; readonly ownerLabel: string; readonly acquiredAt: string }[],
): void {
  io.stdout.write(`${JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "thread.repair.list",
    candidates,
  })}\n`);
}

function writeThreadRepair(io: CliIo, id: ReturnType<typeof threadId>, archivedLockPath: string): void {
  io.stdout.write(`${JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "thread.repair",
    status: "repaired",
    threadId: id,
    archivedLockPath,
  })}\n`);
}

async function exportThreadCommand(
  stateRoot: string,
  id: ReturnType<typeof threadId>,
  outPath: string,
  includeArtifacts: boolean,
  io: CliIo,
): Promise<number> {
  if (!existsSync(threadJournalManifestPath(stateRoot, id)) && !existsSync(threadJournalPath(stateRoot, id))) {
    io.stderr.write("thread_not_found\n");
    return 1;
  }
  try {
    const result = await exportThreadStorage({
      stateRoot,
      threadId: id,
      outDirectory: outPath,
      includeArtifacts,
    });
    io.stdout.write(`${JSON.stringify({
      protocol: "nexora.public.draft",
      version: 0,
      type: "thread.export",
      status: "exported",
      threadId: result.threadId,
      out: result.outDirectory,
      recordCount: result.recordCount,
      filteredRecords: result.filteredRecords,
      canonical: result.canonical,
      artifactCount: result.artifactCount,
      artifactBytes: result.artifactBytes,
    })}\n`);
    return 0;
  } catch (error) {
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
}

async function deleteThreadCommand(
  stateRoot: string,
  id: ReturnType<typeof threadId>,
  io: CliIo,
  options: CliRunOptions,
): Promise<number> {
  let projection: SqliteProjectionStore | null = null;
  try {
    projection = await openCliProjection(stateRoot, io, options);
  } catch {
    io.stderr.write("Projection: unavailable (sqlite_projection_unavailable)\n");
  }
  try {
    const result = await deleteThreadStorage({
      stateRoot,
      threadId: id,
      ownerLabel: `nexora-cli-delete:${process.pid}`,
      reason: "user",
      ...(projection
        ? {
            purgeProjection: async (threadIdValue: ReturnType<typeof threadId>) => {
              await projection!.deleteThread(threadIdValue);
            },
          }
        : {}),
    });
    io.stdout.write(`${JSON.stringify({
      protocol: "nexora.public.draft",
      version: 0,
      type: "thread.delete",
      status: result.status,
      threadId: result.threadId,
      resumed: result.resumed,
      removedArtifacts: result.removedArtifacts,
      removedBytes: result.removedBytes,
      scanTruncated: result.scanTruncated,
    })}\n`);
    return 0;
  } catch (error) {
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  } finally {
    await projection?.close().catch(() => undefined);
  }
}

async function archiveThreadCommand(
  stateRoot: string,
  id: ReturnType<typeof threadId>,
  io: CliIo,
  options: CliRunOptions,
): Promise<number> {
  if (!existsSync(threadJournalManifestPath(stateRoot, id)) && !existsSync(threadJournalPath(stateRoot, id))) {
    io.stderr.write("thread_not_found\n");
    return 1;
  }
  let projection: SqliteProjectionStore | null = null;
  try {
    projection = await openCliProjection(stateRoot, io, options);
  } catch {
    io.stderr.write("Projection: unavailable (sqlite_projection_unavailable)\n");
  }
  if (projection) {
    const existing = await projection.readThread(id).catch(() => null);
    if (existing?.state.thread.lifecycle === "archived") {
      writeThreadArchive(io, id, existing.state.thread.archivedAt, existing.watermark, "already_archived");
      await projection.close().catch(() => undefined);
      return 0;
    }
  }
  const storage = createProductionThreadStorage({
    threadId: id,
    stateRoot,
    ownerLabel: `nexora-cli-archive:${process.pid}`,
    ...(projection ? { projectionStore: projection } : {}),
  });
  let actor: ThreadActor | null = null;
  try {
    actor = new ThreadActor({
      threadId: id,
      mailboxCapacity: 8,
      completedResultCapacity: 8,
      journal: storage.journal,
      ...(storage.projectionSync ? { projectionSync: storage.projectionSync } : {}),
      clock: fixedClock,
      recordIds: new CliIdSource("archive-record"),
      internalCommandIds: new CliIdSource("archive-internal-command"),
      stepSnapshotMaterialSource: unsupportedMaterialSource,
      stepSnapshotLimits: cliStepSnapshotLimits,
      maxPendingSteerItems: 8,
      maxPendingSteerBytes: 4_096,
      maxSteerItemBytes: 4_096,
    });
    await actor.start();
    const before = actor.state();
    if (!before) {
      io.stderr.write("thread_not_found\n");
      return 1;
    }
    if (before.thread.lifecycle === "archived") {
      writeThreadArchive(io, id, before.thread.archivedAt, before.thread.lastRecordSequence, "already_archived");
      return 0;
    }
    await actor.submit({
      commandId: commandId("cli-thread-archive"),
      causationId: null,
      correlationId: correlationId("cli-thread-archive"),
      command: { type: "thread.archive" },
    });
    const archived = actor.state();
    writeThreadArchive(io, id, archived?.thread.archivedAt ?? null, archived?.thread.lastRecordSequence ?? 0, "archived");
    return 0;
  } catch (error) {
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  } finally {
    try { await actor?.stop(); } catch { /* shutdown is best-effort after failures */ }
    try { await storage.journal.close(); } catch { /* already terminal */ }
    try { await projection?.close(); } catch { /* worker shutdown is best-effort */ }
  }
}

function writeThreadArchive(
  io: CliIo,
  threadIdValue: ReturnType<typeof threadId>,
  archivedAt: string | null,
  watermark: number,
  status: "archived" | "already_archived",
): void {
  io.stdout.write(`${JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "thread.archive",
    status,
    thread: { threadId: threadIdValue, lifecycle: "archived", archivedAt, watermark },
  })}\n`);
}

async function resumeThreadCommand(
  stateRoot: string,
  id: ReturnType<typeof threadId>,
  io: CliIo,
  options: CliRunOptions,
): Promise<number> {
  if (!existsSync(threadJournalManifestPath(stateRoot, id)) && !existsSync(threadJournalPath(stateRoot, id))) {
    io.stderr.write("thread_not_found\n");
    return 1;
  }
  let projection: SqliteProjectionStore | null = null;
  try {
    projection = await openCliProjection(stateRoot, io, options);
  } catch {
    io.stderr.write("Projection: unavailable (sqlite_projection_unavailable)\n");
  }
  const storage = createProductionThreadStorage({
    threadId: id,
    stateRoot,
    ownerLabel: `nexora-cli-resume:${process.pid}`,
    ...(projection ? { projectionStore: projection } : {}),
  });
  let actor: ThreadActor | null = null;
  try {
    const beforeWatermark = (await storage.journal.readAll()).length;
    actor = new ThreadActor({
      threadId: id,
      mailboxCapacity: 8,
      completedResultCapacity: 8,
      journal: storage.journal,
      ...(storage.projectionSync ? { projectionSync: storage.projectionSync } : {}),
      clock: fixedClock,
      recordIds: new CliIdSource("resume-record"),
      internalCommandIds: new CliIdSource("resume-internal-command"),
      stepSnapshotMaterialSource: unsupportedMaterialSource,
      stepSnapshotLimits: cliStepSnapshotLimits,
      maxPendingSteerItems: 8,
      maxPendingSteerBytes: 4_096,
      maxSteerItemBytes: 4_096,
    });
    await actor.start();
    const state = actor.state();
    if (!state) {
      io.stderr.write("thread_not_found\n");
      return 1;
    }
    if (state.thread.lifecycle === "archived") {
      io.stderr.write("thread_archived\n");
      return 1;
    }
    writeThreadResume(io, id, state.thread.lastRecordSequence, state.thread.lifecycle, state.thread.activeTurnId, state.thread.createdAt, state.thread.archivedAt, state.thread.lastRecordSequence > beforeWatermark);
    return 0;
  } catch (error) {
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  } finally {
    try { await actor?.stop(); } catch { /* shutdown is best-effort after failures */ }
    try { await storage.journal.close(); } catch { /* already terminal */ }
    try { await projection?.close(); } catch { /* worker shutdown is best-effort */ }
  }
}

const unsupportedMaterialSource: StepSnapshotMaterialSource = () => {
  throw new Error("CLI resume does not capture sampling material");
};

function writeThreadResume(
  io: CliIo,
  threadIdValue: ReturnType<typeof threadId>,
  watermark: number,
  lifecycle: string,
  activeTurnId: string | null,
  createdAt: string,
  archivedAt: string | null,
  recoveryApplied: boolean,
): void {
  io.stdout.write(`${JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "thread.resume",
    thread: { threadId: threadIdValue, watermark, lifecycle, activeTurnId, createdAt, archivedAt },
    recoveryApplied,
  })}\n`);
}

async function rebuildThreadProjection(
  projection: SqliteProjectionStore,
  stateRoot: string,
  id: ReturnType<typeof threadId>,
): Promise<ThreadProjectionSnapshot | null> {
  const journal = openThreadJournalForRead(stateRoot, id);
  if (!journal) {
    return null;
  }
  await new ThreadProjectionSync({ journal, projectionStore: projection }).sync(id);
  return projection.readThread(id);
}

function openThreadJournalForRead(
  stateRoot: string,
  id: ReturnType<typeof threadId>,
): JsonlThreadJournal | SegmentedThreadJournal | null {
  if (existsSync(threadJournalManifestPath(stateRoot, id))) {
    return new SegmentedThreadJournal(id, stateRoot);
  }
  if (existsSync(threadJournalPath(stateRoot, id))) {
    return new JsonlThreadJournal(id, threadJournalPath(stateRoot, id));
  }
  return null;
}

function writeThreadSearch(
  io: CliIo,
  query: string,
  response: { readonly results: readonly unknown[]; readonly truncated: boolean },
): void {
  io.stdout.write(`${JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "thread.search",
    query,
    truncated: response.truncated,
    results: response.results,
  })}\n`);
}

function writeThreadList(io: CliIo, threads: readonly ThreadProjectionSummary[]): void {
  io.stdout.write(`${JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "thread.list",
    threads: threads.map((thread) => ({ ...thread })),
  })}\n`);
}

function writeThreadSnapshot(io: CliIo, snapshot: ThreadProjectionSnapshot): void {
  const turns = snapshot.state.turns;
  io.stdout.write(`${JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "thread",
    thread: {
      threadId: snapshot.threadId,
      watermark: snapshot.watermark,
      lifecycle: snapshot.state.thread.lifecycle,
      activeTurnId: snapshot.state.thread.activeTurnId,
      createdAt: snapshot.state.thread.createdAt,
      archivedAt: snapshot.state.thread.archivedAt,
    },
    turnCount: turns.length,
    turnsTruncated: turns.length > maxShownTurns,
    turns: turns.slice(0, maxShownTurns).map((turn) => ({ id: turn.id, status: turn.status, updatedAt: turn.updatedAt })),
  })}\n`);
}
