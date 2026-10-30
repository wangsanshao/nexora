import { existsSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

import { deleteThreadStorage } from "../adapters/persistence/delete-thread-storage.js";
import { exportThreadStorage } from "../adapters/persistence/export-thread-storage.js";
import { runThreadGc } from "../application/maintenance/thread-gc.js";
import { JsonlThreadJournal } from "../adapters/persistence/jsonl-thread-journal.js";
import { createProductionThreadStorage, openProductionThreadProjection } from "../adapters/persistence/production-thread-storage.js";
import { SegmentedThreadJournal } from "../adapters/persistence/segmented-thread-journal.js";
import { assertStateDirectory, threadJournalManifestPath, threadJournalPath } from "../adapters/persistence/state-directory.js";
import type { SqliteProjectionStore } from "../adapters/persistence/sqlite-projection-store.js";
import { ensureStateDirectory } from "../adapters/persistence/state-directory.js";
import { HeuristicTokenEstimator } from "../adapters/model/heuristic-token-estimator.js";
import { createNodeApplyPatchTool } from "../adapters/tools/node-apply-patch-tool.js";
import { createNodeListFilesTool } from "../adapters/tools/node-list-files-tool.js";
import { createNodeReadFileTool } from "../adapters/tools/node-read-file-tool.js";
import { createNodeSearchTextTool } from "../adapters/tools/node-search-text-tool.js";
import { AgentTurnRunner } from "../application/agent/agent-turn-runner.js";
import { ContextManager } from "../application/agent/context-manager.js";
import { ArtifactReferenceProtocol } from "../application/artifacts/artifact-reference-protocol.js";
import type { ApprovalResolver } from "../application/tools/approval-resolver.js";
import { createFakeReadFileTool } from "../application/tools/fake-tools.js";
import { PolicyEngine } from "../application/tools/policy-engine.js";
import { ProductionSideEffectSafetyGate } from "../application/tools/side-effect-safety-gate.js";
import { ToolRegistry } from "../application/tools/tool-registry.js";
import type { StepSnapshotMaterialSource } from "../application/actor/step-snapshot-capture.js";
import type { StepSnapshotLimits } from "../domain/step-snapshot.js";
import { ThreadActor } from "../application/actor/thread-actor.js";
import { cloneJsonValue, type JsonValue } from "../domain/json-value.js";
import { assertNoCredentialFields } from "../domain/credential-fields.js";
import { commandId, correlationId, modelItemId, threadId, turnId, type ModelItem } from "../domain/model.js";
import type { ModelRequest, ModelRequestLimits, ModelStreamEvent, ModelProvider, ResolvedModel } from "../ports/model-provider.js";
import type { ThreadCommand } from "../application/actor/thread-command.js";
import { ThreadProjectionSync } from "../application/projection/thread-projection-sync.js";
import type { ThreadProjectionSnapshot, ThreadProjectionSummary } from "../ports/projection-store.js";
import { CliInterruptedError, CliInterruptCoordinator, type CliSignalSource } from "./interrupt-coordinator.js";

export interface CliIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

export interface CliRunOptions {
  readonly signals?: CliSignalSource;
  readonly shutdownTimeoutMs?: number;
  /** SQLite projection is rebuildable; disabling it keeps the journal-only path. */
  readonly projection?: {
    readonly enabled?: boolean;
    readonly workerUrl?: URL;
  };
}

const HELP_TEXT = `Nexora Code

Usage:
  nexora [options]
  nexora exec --fake <prompt>
  nexora exec [--workspace <path>] [--cwd <path>] [--state-dir <path>] <path>
  nexora exec --allow-apply-patch --scripted-tool-call <json> [--workspace <path>] [--cwd <path>] [--state-dir <path>]

Options:
  -h, --help      Show help
  -v, --version   Show version

Commands:
  exec --fake     Run the side-effect-free fake exec preview
  exec            Run scripted read-only workspace exec preview (not a live model)
  thread list     List projected Threads [--state-dir <path>] [--limit <n>]
  thread search   Search projected Thread text and tool names <query> [--state-dir <path>] [--limit <n>]
  thread show     Show one projected Thread summary <threadId> [--state-dir <path>]
  thread resume   Reopen a persisted Thread, recover uncertain work and report its state <threadId> [--state-dir <path>]
  thread archive  Mark a persisted Thread archived so it only accepts reads <threadId> [--state-dir <path>]
  thread delete   Permanently remove a Thread, its artifacts and projection <threadId> [--state-dir <path>] --yes
  thread export   Export one Thread snapshot <threadId> --out <path> [--include-artifacts] [--state-dir <path>]
  gc              Run the bounded retention sweep [--dry-run] [--state-dir <path>]
  --allow-apply-patch with --scripted-tool-call previews apply_patch and fails closed without verified durability

File policy is not an OS sandbox. Host process execution is not exposed.
Persistent state requires private permissions; Windows requires verified ACL enforcement.
Ctrl+C interrupts the current Turn; a second Ctrl+C requests resource shutdown.
`;

class CliIdSource {
  #index = 1;
  constructor(readonly prefix: string) {}
  next(): string { return `${this.prefix}-${this.#index++}`; }
}

const fixedClock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
const tokenEstimator = new HeuristicTokenEstimator();
// The scripted preview has no provider window metadata; keep a conservative budget.
const cliContextBudget = Object.freeze({
  estimator: tokenEstimator,
  contextWindowTokens: 128_000,
  reserveOutputTokens: 8_192,
  compactAtRatio: 0.8,
});
const requestLimits: ModelRequestLimits = {
  maxInputItems: 32,
  maxInputBytes: 16_384,
  inputJson: { maxDepth: 12, maxArrayItems: 64, maxObjectEntries: 64, maxStringBytes: 4_096, maxNodes: 512, maxTotalBytes: 8_192 },
  outputJson: { maxDepth: 8, maxArrayItems: 32, maxObjectEntries: 32, maxStringBytes: 1_024, maxNodes: 256, maxTotalBytes: 4_096 },
  maxEvents: 100, maxEventBytes: 4_096, maxResponseBytes: 16_384, maxTextBytes: 4_096,
  maxReasoningSummaryBytes: 2_048, maxToolCalls: 8, maxToolArgumentsBytes: 2_048,
  maxOpaqueStateItems: 4, maxOpaqueStateBytes: 4_096, maxTotalOpaqueStateBytes: 8_192,
};

const cliStepSnapshotLimits: StepSnapshotLimits = Object.freeze({
  maxTools: 8, maxContextItems: 64, maxContextFragments: 8, maxFragmentBytes: 4_096,
  maxTotalFragmentBytes: 8_192, maxParametersBytes: 1_024, maxToolSchemaBytes: 4_096,
  maxTotalToolSchemaBytes: 8_192, maxEstimatedTokens: 100_000,
  jsonValue: Object.freeze({ ...requestLimits.inputJson, maxArrayItems: 64, maxObjectEntries: 64, maxStringBytes: 4_096, maxTotalBytes: 8_192, maxNodes: 512 }),
});

export async function runCli(args: readonly string[], io: CliIo, version: string, options: CliRunOptions = {}): Promise<number> {
  if (args.length > 256 || args.reduce((bytes, arg) => bytes + Buffer.byteLength(arg, "utf8"), 0) > 64 * 1024) {
    io.stderr.write("CLI arguments exceed the configured limit\n");
    return 2;
  }
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    io.stdout.write(HELP_TEXT);
    return 0;
  }
  if (args.includes("--version") || args.includes("-v")) {
    io.stdout.write(`${version}\n`);
    return 0;
  }
  if (args[0] === "thread") {
    return runThreadCommand(args.slice(1), io, options);
  }
  if (args[0] === "gc") {
    return runGcCommand(args.slice(1), io, options);
  }
  if (args[0] !== "exec") {
    io.stderr.write("Unknown argument. Run 'nexora --help' for usage.\n");
    return 2;
  }
  if (args[1] === "--fake" && typeof args[2] === "string" && args[2].length > 0) {
    const prompt = args.slice(2).join(" ");
    if (Buffer.byteLength(prompt) > requestLimits.maxTextBytes) {
      io.stderr.write("Fake prompt exceeds the configured byte limit\n");
      return 2;
    }
    return runExecPreview(prompt, null, io, options);
  }
  const parsed = parseReadonlyExecArgs(args.slice(1));
  if (!parsed.ok) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  return runExecPreview(parsed.prompt, parsed, io, options);
}

function openCliProjection(stateRoot: string, io: CliIo, options: CliRunOptions): Promise<SqliteProjectionStore> {
  return openProductionThreadProjection({
    stateRoot,
    ...(options.projection?.workerUrl ? { workerUrl: options.projection.workerUrl } : {}),
    onRecovered: () => io.stderr.write("Projection: recreated after corruption\n"),
  });
}

async function runGcCommand(args: readonly string[], io: CliIo, options: CliRunOptions): Promise<number> {
  let stateRoot = process.env.NEXORA_STATE_DIR ?? path.join(tmpdir(), "nexora-stage2-state");
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--state-dir") {
      const value = args[++index];
      if (!value || value.includes("\0")) {
        io.stderr.write("--state-dir requires a valid path\n");
        return 2;
      }
      stateRoot = path.resolve(value);
    } else {
      io.stderr.write("Unknown gc option\n");
      return 2;
    }
  }
  if (!existsSync(stateRoot)) {
    io.stdout.write(`${gcReport({ dryRun, truncated: false, threadsScanned: 0, threadsDeleted: [], projectionRowsReconciled: 0, skippedLocked: [], artifactsDeleted: 0, artifactBytesReclaimed: 0, lockEvidenceRemoved: 0 })}\n`);
    return 0;
  }
  try {
    assertStateDirectory(stateRoot);
  } catch (error) {
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  let projection: SqliteProjectionStore | null = null;
  try {
    projection = await openCliProjection(stateRoot, io, options);
  } catch {
    io.stderr.write("Projection: unavailable (sqlite_projection_unavailable)\n");
    return 1;
  }
  try {
    const report = await runThreadGc({ stateRoot, projectionStore: projection, dryRun });
    io.stdout.write(`${gcReport(report)}\n`);
    return 0;
  } catch (error) {
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  } finally {
    await projection.close().catch(() => undefined);
  }
}

function gcReport(report: {
  readonly dryRun: boolean;
  readonly truncated: boolean;
  readonly threadsScanned: number;
  readonly threadsDeleted: readonly string[];
  readonly projectionRowsReconciled: number;
  readonly skippedLocked: readonly string[];
  readonly artifactsDeleted: number;
  readonly artifactBytesReclaimed: number;
  readonly lockEvidenceRemoved: number;
}): string {
  return JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "gc",
    ...report,
  });
}

interface ThreadCommandArgs {
  readonly command: "list" | "show" | "resume" | "archive" | "delete" | "export" | "search";
  readonly query: string | null;
  readonly threadId: string | null;
  readonly stateRoot: string;
  readonly limit: number;
  readonly confirmed: boolean;
  readonly outPath: string | null;
  readonly includeArtifacts: boolean;
}

const defaultThreadListLimit = 50;
const maxThreadListLimit = 500;
const maxShownTurns = 100;

function parseThreadArgs(args: readonly string[]): ThreadCommandArgs | { readonly error: string } {
  const [command, ...rest] = args;
  if (command !== "list" && command !== "show" && command !== "resume" && command !== "archive" && command !== "delete" && command !== "export" && command !== "search") {
    return { error: "thread requires list, show, search, resume, archive, delete or export" };
  }
  let stateRoot = process.env.NEXORA_STATE_DIR ?? path.join(tmpdir(), "nexora-stage2-state");
  let limit = defaultThreadListLimit;
  let requestedThreadId: string | null = null;
  let confirmed = false;
  let outPath: string | null = null;
  let includeArtifacts = false;
  let query: string | null = null;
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
    } else if (!arg.startsWith("--") && command === "search" && query === null) {
      query = arg;
    } else if (!arg.startsWith("--") && command !== "list" && command !== "search" && requestedThreadId === null) {
      requestedThreadId = arg;
    } else {
      return { error: "Unknown thread option" };
    }
  }
  if (command !== "list" && command !== "search" && requestedThreadId === null) return { error: `thread ${command} requires a thread ID` };
  if (command === "search" && (query === null || query.length > 256 || query.includes("\0"))) {
    return { error: "thread search requires a query of at most 256 characters" };
  }
  if (command === "delete" && !confirmed) return { error: "thread delete requires --yes" };
  if (command === "export" && outPath === null) return { error: "thread export requires --out" };
  if (requestedThreadId !== null && (requestedThreadId.length > 512 || requestedThreadId.includes("\0") || requestedThreadId === "." || requestedThreadId === "..")) {
    return { error: "thread ID is invalid" };
  }
  return { command, query, threadId: requestedThreadId, stateRoot, limit, confirmed, outPath, includeArtifacts };
}

async function runThreadCommand(args: readonly string[], io: CliIo, options: CliRunOptions): Promise<number> {
  const parsed = parseThreadArgs(args);
  if ("error" in parsed) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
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

interface ScriptedToolCall {
  readonly name: "apply_patch";
  readonly arguments: JsonValue;
}

interface ReadonlyExecArgs {
  readonly ok: true;
  readonly prompt: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly stateRoot: string | null;
  readonly allowApplyPatch: boolean;
  readonly scriptedToolCall: ScriptedToolCall | null;
}

function parseReadonlyExecArgs(args: readonly string[]): ReadonlyExecArgs | { readonly ok: false; readonly error: string } {
  let workspaceRoot = process.cwd();
  let cwd = ".";
  let stateRoot: string | null = null;
  let allowApplyPatch = false;
  let scriptedToolCall: ScriptedToolCall | null = null;
  const promptParts: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--workspace" || arg === "--cwd" || arg === "--state-dir") {
      const value = args[++index];
      if (!value || value.includes("\0")) return { ok: false, error: `${arg} requires a valid path` };
      if (arg === "--workspace") workspaceRoot = value;
      else if (arg === "--cwd") cwd = value;
      else stateRoot = value;
    } else if (arg === "--allow-apply-patch") {
      allowApplyPatch = true;
    } else if (arg === "--scripted-tool-call") {
      const value = args[++index];
      if (!value) return { ok: false, error: "--scripted-tool-call requires JSON" };
      const parsed = parseScriptedToolCall(value);
      if (!parsed.ok) return parsed;
      scriptedToolCall = parsed.call;
    } else if (arg.startsWith("--")) {
      return { ok: false, error: "Unknown exec option" };
    } else {
      promptParts.push(arg);
    }
  }
  const prompt = promptParts.join(" ");
  if (Buffer.byteLength(prompt) > requestLimits.maxToolArgumentsBytes || prompt.includes("\0")) {
    return { ok: false, error: "Workspace path exceeds the configured input limit" };
  }
  if (scriptedToolCall && !allowApplyPatch) return { ok: false, error: "--scripted-tool-call requires --allow-apply-patch" };
  if (!prompt && !scriptedToolCall) return { ok: false, error: "nexora exec requires a path, --fake <prompt>, or --scripted-tool-call JSON" };
  return { ok: true, prompt: prompt || "apply_patch scripted call", workspaceRoot: path.resolve(workspaceRoot), cwd, stateRoot, allowApplyPatch, scriptedToolCall };
}

function parseScriptedToolCall(value: string): { readonly ok: true; readonly call: ScriptedToolCall } | { readonly ok: false; readonly error: string } {
  if (Buffer.byteLength(value) > requestLimits.maxToolArgumentsBytes + 256) {
    return { ok: false, error: "--scripted-tool-call exceeds the configured byte limit" };
  }
  try {
    const parsed = cloneJsonValue(JSON.parse(value), requestLimits.inputJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "--scripted-tool-call must be a JSON object" };
    }
    if (Object.keys(parsed).some((key) => key !== "name" && key !== "arguments") || !("arguments" in parsed)) {
      return { ok: false, error: "--scripted-tool-call requires only name and arguments" };
    }
    if (parsed.name !== "apply_patch") return { ok: false, error: "--scripted-tool-call only supports apply_patch" };
    assertNoCredentialFields(parsed.arguments, "tool arguments");
    return { ok: true, call: { name: "apply_patch", arguments: parsed.arguments } };
  } catch {
    return { ok: false, error: "Invalid --scripted-tool-call JSON or unsafe credential fields" };
  }
}

async function runExecPreview(prompt: string, options: ReadonlyExecArgs | null, io: CliIo, runOptions: CliRunOptions): Promise<number> {
  const lifecycle = new CliInterruptCoordinator(runOptions.signals, io.stderr, runOptions.shutdownTimeoutMs);
  let actor: ThreadActor | null = null;
  let projectionStore: SqliteProjectionStore | null = null;
  let cleanupError: unknown;
  let exitCode = 1;
  let summary: { status: string; threadId: string; turnId: string } | null = null;
  try {
    lifecycle.throwIfInterrupted();
    const runId = process.env.NEXORA_FAKE_THREAD_ID ?? `${process.pid}-${Date.now()}`;
    const kind = options ? "readonly" : "fake";
    const thread = threadId(`thread-${kind}-exec-${runId}`);
    const turn = turnId(`turn-${kind}-exec-${runId}`);
    const correlation = correlationId(`correlation-${kind}-exec-${runId}`);
    const workspaceRoot = options?.workspaceRoot ?? "/fake";
    const cwd = options ? path.resolve(workspaceRoot, options.cwd) : "/fake";
    const registry = new ToolRegistry();
    if (options) {
      registry.register(createNodeReadFileTool({ workspaceRoot, cwd: options.cwd }));
      registry.register(createNodeListFilesTool({ workspaceRoot, cwd: options.cwd }));
      registry.register(createNodeSearchTextTool({ workspaceRoot, cwd: options.cwd }));
      if (options.allowApplyPatch) registry.register(createNodeApplyPatchTool({ workspaceRoot, cwd: options.cwd }));
      io.stderr.write("Execution backend: file (scripted preview)\nOS isolation: unavailable\nPolicy and approval are active, but this is not an OS sandbox.\n");
    } else {
      registry.register(createFakeReadFileTool({ files: { "prompt.txt": prompt } }));
    }
    const router = registry.snapshot();
    const stateRoot = options?.stateRoot ?? process.env.NEXORA_STATE_DIR ?? path.join(tmpdir(), options ? "nexora-readonly-state" : "nexora-stage2-state");
    ensureStateDirectory(stateRoot);
    if (runOptions.projection?.enabled !== false) {
      try {
        projectionStore = await openCliProjection(stateRoot, io, runOptions);
      } catch {
        // The projection is rebuildable; the journal remains the only source of truth.
        io.stderr.write("Projection: unavailable (sqlite_projection_unavailable)\n");
      }
    }
    // Retention/deletion belongs to an explicit session lifecycle, not startup of an unrelated Turn.
    const storage = createProductionThreadStorage({
      threadId: thread,
      stateRoot,
      ownerLabel: `nexora-cli:${process.pid}`,
      ...(projectionStore ? { projectionStore } : {}),
    });
    actor = new ThreadActor({
      threadId: thread, mailboxCapacity: 64, completedResultCapacity: 64, journal: storage.journal,
      ...(storage.projectionSync ? { projectionSync: storage.projectionSync } : {}),
      clock: fixedClock, recordIds: new CliIdSource("record"), internalCommandIds: new CliIdSource("internal-command"),
      stepSnapshotMaterialSource: createMaterialSource(router, { provider: "scripted", model: `${kind}-exec-model`, cwd, workspaceRoots: [workspaceRoot] }),
      contextBudget: cliContextBudget,
      stepSnapshotLimits: cliStepSnapshotLimits,
      maxPendingSteerItems: 8, maxPendingSteerBytes: 4_096, maxSteerItemBytes: 4_096,
    });
    lifecycle.attach(actor, { commandId: commandId("cli-user-interrupt"), turnId: turn, reason: "user", correlationId: correlation });
    await actor.start();
    const send = async (id: string, command: ThreadCommand) => {
      lifecycle.throwIfInterrupted();
      await actor!.submit({ commandId: commandId(id), causationId: null, correlationId: correlation, command });
    };
    await send("create", { type: "thread.create", configRevision: "config-1" });
    await send("queue", { type: "turn.queue", turnId: turn });
    await send("steer", { type: "turn.steer", turnId: turn, item: { itemType: "user_message", itemId: modelItemId("user-1"), threadId: thread, turnId: turn, text: prompt } });
    await send("prepare", { type: "turn.changePhase", turnId: turn, from: "queued", to: "preparing" });
    await send("sampling", { type: "turn.changePhase", turnId: turn, from: "preparing", to: "sampling" });
    lifecycle.throwIfInterrupted();
    const artifacts = new ArtifactReferenceProtocol({ actor, artifactStore: storage.artifactStore });
    const artifactIds = new CliIdSource("artifact-command");
    await actor.startTurnTask(turn, correlation, new AgentTurnRunner({
      threadId: thread, actor,
      provider: createFakeExecProvider(options ? prompt : "prompt.txt", options?.scriptedToolCall ?? null),
      contextManager: new ContextManager({ limits: requestLimits }), toolRouter: router,
      ...(options ? {
        toolPolicy: new PolicyEngine({ policyRevision: "policy-1", permissionProfile: options.allowApplyPatch ? "workspace-write" : "untrusted", approvalMode: "on-risk" }),
        approvalResolver: createCliApprovalResolver({ allowApplyPatch: options.allowApplyPatch }),
        sideEffectSafetyGate: new ProductionSideEffectSafetyGate({ durability: storage.durability, allowedWriteTools: ["apply_patch"] }),
      } : {}),
      commitArtifact: async (content, signal) => (await artifacts.commit({ threadId: thread, content, commandId: commandId(artifactIds.next()), correlationId: correlation, signal })).reference,
      ids: {
        samplingStepIds: new CliIdSource("step"), commandIds: new CliIdSource("command"), modelItemIds: new CliIdSource("model"),
        agentItemIds: new CliIdSource("agent"), toolCallIds: new CliIdSource("call"), approvalIds: new CliIdSource("approval"),
      },
      correlationId: correlation, maxSamplingSteps: 4,
    }));
    lifecycle.markRunning();
    await actor.waitForTurnTask();
    const state = actor.state();
    const status = state?.turns.at(-1)?.status ?? "unknown";
    summary = { status, threadId: thread, turnId: turn };
    const failure = findToolOutputFailure(state?.modelItems ?? []);
    if (failure) io.stderr.write(`${failure}\n`);
    exitCode = status === "interrupted" && lifecycle.interrupted ? 130 : status === "completed" && !failure ? 0 : 1;
  } catch (error) {
    if (error instanceof CliInterruptedError) exitCode = 130;
    else io.stderr.write(`${formatCliError(error)}\n`);
  } finally {
    try { await lifecycle.stop(); }
    catch (error) { cleanupError = error; }
    try { await projectionStore?.close(); }
    catch (error) { cleanupError ??= error; }
    lifecycle.dispose();
  }
  if (cleanupError) {
    io.stderr.write(`${formatCliError(cleanupError)}\n`);
    exitCode = 1;
  }
  if (summary) io.stdout.write(`${JSON.stringify({ protocol: "nexora.public.draft", version: 0, type: "turn", ...summary })}\n`);
  return exitCode;
}

function createCliApprovalResolver(options: { readonly allowApplyPatch: boolean }): ApprovalResolver {
  const readonlyTools = new Set(["read_file", "list_files", "search_text"]);
  return {
    async resolve({ intent, decision, signal, purpose }) {
      if (signal.aborted) return { status: "cancelled", reason: "approval_wait_cancelled" };
      if (purpose === "metadata-loss") return { status: "denied", reason: "cli_metadata_loss_denied" };
      if (decision.risk === "read" && readonlyTools.has(intent.tool.name)) return { status: "approved" };
      if (options.allowApplyPatch && intent.tool.name === "apply_patch" && decision.risk === "write" && intent.backend.kind === "file" && intent.backend.revision === "node-file-patch:v2") {
        return { status: "approved" };
      }
      return { status: "denied", reason: "cli_exec_denied" };
    },
  };
}

function findToolOutputFailure(items: readonly ModelItem[]): string | null {
  for (const item of items) {
    if (item.type !== "tool_output" || item.status === "ok") continue;
    const output = item.output;
    if (typeof output === "object" && output !== null && "error" in output) {
      const error = output.error;
      if (typeof error === "object" && error !== null && !Array.isArray(error)) {
        const code = "reasonCode" in error ? error.reasonCode : "code" in error ? error.code : undefined;
        if (typeof code === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(code)) return code;
      }
    }
    return `tool_${item.status}`;
  }
  return null;
}

function formatCliError(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<Error>();
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error && !seen.has(current); depth += 1) {
    seen.add(current);
    const message = current.message.replaceAll(/[\x00-\x1f\x7f]/g, " ").slice(0, 256);
    // Only boundary-owned messages are diagnostic content; arbitrary tool/SDK errors are not copied.
    if (/^(State |Thread |JSONL |Journal |Artifact |Export |CLI |shutdown_|production_|tool_|Workspace |Windows |POSIX )/.test(message)) messages.push(message);
    current = current.cause;
  }
  return messages.length ? messages.join(": ") : "CLI execution failed; no sensitive error content was emitted";
}

function createMaterialSource(router: ReturnType<ToolRegistry["snapshot"]>, environment: { readonly provider: string; readonly model: string; readonly cwd: string; readonly workspaceRoots: readonly string[] }): StepSnapshotMaterialSource {
  return ({ state, stepId }) => ({
    model: {
      provider: environment.provider, model: environment.model,
      capabilities: { toolCalls: true, parallelToolCalls: true, reasoningSummaries: true, providerOpaqueState: false, structuredOutput: false },
      opaqueStateCompatibilityKey: null, parameters: {}, outputSchema: null,
    },
    tools: { catalogRevision: router.catalogRevision, visibleSpecsHash: router.visibleSpecsHash, entries: router.entries, visibleSpecs: router.visibleSpecs },
    environment: { cwd: environment.cwd, workspaceRoots: environment.workspaceRoots, platform: process.platform, shell: process.env.SHELL ?? "sh", gitHead: null },
    context: {
      windowId: `window-${stepId}`,
      itemIds: state.modelItems.map(({ id }) => id),
      fragments: [],
      estimatedTokens: 0,
      compactionCheckpointId: null,
    },
    policyRevision: "policy-1",
  });
}

function createFakeExecProvider(toolPath = "prompt.txt", scriptedToolCall: ScriptedToolCall | null = null): ModelProvider {
  let callCount = 0;
  return {
    id: "scripted",
    async resolveModel(): Promise<ResolvedModel> {
      return {
        provider: "scripted", model: "fake-exec-model",
        capabilities: { toolCalls: true, parallelToolCalls: true, reasoningSummaries: true, providerOpaqueState: false, structuredOutput: false },
        opaqueStateCompatibilityKey: null,
      };
    },
    sample(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      callCount += 1;
      const events = callCount === 1 ? firstFakeExecResponse(toolPath, scriptedToolCall) : finalFakeExecResponse(request);
      return { async *[Symbol.asyncIterator]() { for (const event of events) yield event; } };
    },
  };
}

function firstFakeExecResponse(toolPath: string, scriptedToolCall: ScriptedToolCall | null): readonly ModelStreamEvent[] {
  const name = scriptedToolCall?.name ?? "read_file";
  const argumentsJson = JSON.stringify(scriptedToolCall?.arguments ?? { path: toolPath });
  return [
    { type: "response.started", responseId: "response-1", requestId: "request-1" },
    { type: "tool_call.started", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name },
    { type: "tool_call.done", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name, argumentsJson },
    { type: "response.completed", responseId: "response-1" },
  ];
}

function finalFakeExecResponse(request: ModelRequest): readonly ModelStreamEvent[] {
  const output = request.input.find((item) => item.type === "tool_output")?.output;
  const content = typeof output === "object" && output !== null && "content" in output && typeof output.content === "string" ? output.content : "";
  return [
    { type: "response.started", responseId: "response-2", requestId: "request-2" },
    { type: "output_text.done", providerItemId: "text-1", text: `fake final: ${content}` },
    { type: "response.completed", responseId: "response-2" },
  ];
}
