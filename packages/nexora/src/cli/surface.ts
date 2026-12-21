import path from "node:path";
import { homedir, tmpdir } from "node:os";

import { openProductionThreadProjection } from "../adapters/persistence/production-thread-storage.js";
import type { SqliteProjectionStore } from "../adapters/persistence/sqlite-projection-store.js";
import type { AppServerThreadSummary } from "../app-server/server.js";
import type { ApprovalQueue } from "../application/approval/approval-queue.js";
import { createAutoApproveResolver } from "../application/tools/auto-approve-resolver.js";
import type { BypassApprovalSwitch } from "../application/tools/bypass-approval-switch.js";
import type { ToolDefinition } from "../application/tools/tool-registry.js";
import { threadId, type ThreadId } from "../domain/model.js";
import { toThreadSummary, type ThreadCatalog } from "../tui/catalog.js";
import { requestLimits } from "./limits.js";
import { createProviderRuntime } from "./provider-runtime.js";
import { createScriptedChatProvider } from "./scripted-chat-provider.js";
import type { CliIo, CliRunOptions } from "./types.js";

export function openCliProjection(stateRoot: string, io: CliIo, options: CliRunOptions): Promise<SqliteProjectionStore> {
  return openProductionThreadProjection({
    stateRoot,
    ...(options.projection?.workerUrl ? { workerUrl: options.projection.workerUrl } : {}),
    onRecovered: () => io.stderr.write("Projection: recreated after corruption\n"),
  });
}

export interface SurfaceCommandArgs {
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly stateRoot: string;
  readonly thread: ThreadId | null;
  readonly allowApplyPatch: boolean;
  readonly allowNodeExec: boolean;
  /** Startup images (`--image`, repeatable) in caller order; only `tui` accepts it. */
  readonly imagePaths: readonly string[];
}

export function parseSurfaceArgs(
  args: readonly string[],
  command: "tui" | "app-server",
  configuredStateRoot?: string,
): SurfaceCommandArgs | { readonly ok: false; readonly error: string } {
  let workspaceRoot = process.cwd();
  let cwd = ".";
  let stateRoot = configuredStateRoot ?? process.env.NEXORA_STATE_DIR ?? path.join(tmpdir(), `nexora-${command}-state`);
  let thread: ThreadId | null = null;
  let allowApplyPatch = false;
  let allowNodeExec = false;
  const imagePaths: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--workspace" || arg === "--cwd" || arg === "--state-dir" || arg === "--thread") {
      const value = args[++index];
      if (!value || value.includes("\0")) return { ok: false, error: `${arg} requires a valid value` };
      if (arg === "--workspace") workspaceRoot = value;
      else if (arg === "--cwd") cwd = value;
      else if (arg === "--state-dir") stateRoot = value;
      else {
        if (!/^[A-Za-z0-9._:-]{1,128}$/.test(value)) return { ok: false, error: "--thread requires a valid Thread ID" };
        thread = threadId(value);
      }
    } else if (arg === "--image" && command === "tui") {
      const value = args[++index];
      if (!value || value.includes("\0")) return { ok: false, error: "--image requires a valid path" };
      imagePaths.push(value);
    } else if (arg === "--allow-apply-patch") {
      allowApplyPatch = true;
    } else if (arg === "--allow-node-exec") {
      allowNodeExec = true;
    } else {
      return { ok: false, error: `Unknown ${command} option` };
    }
  }
  return { workspaceRoot: path.resolve(workspaceRoot), cwd, stateRoot: path.resolve(stateRoot), thread, allowApplyPatch, allowNodeExec, imagePaths };
}

/**
 * Provider-neutral surface composition: only read tools, one approval queue per process.
 */
export async function surfaceOptions(
  parsed: SurfaceCommandArgs,
  approvals: ApprovalQueue,
  options: CliRunOptions,
  idPrefix: string,
  onProjectionUnavailable: () => void,
  signal: AbortSignal,
  mcpTools: readonly ToolDefinition[] = [],
  bypassSwitch?: BypassApprovalSwitch,
) {
  const effective = options.resolvedConfig!;
  const bypassApprovals = options.dangerouslyBypassApprovals === true;
  const runtime = await createProviderRuntime({
    config: effective, allowModelNetwork: options.allowModelNetwork === true,
    workspaceRoot: parsed.workspaceRoot, cwd: parsed.cwd,
    homeDirectory: options.configuration?.homeDirectory ?? homedir(),
    scriptedProvider: createScriptedChatProvider, signal,
    allowWriteTools: parsed.allowApplyPatch && options.durabilityAcceptance === true,
    dangerouslyBypassApprovals: bypassApprovals,
    // A runtime toggle needs the dangerous profile fixed at startup so risky
    // tools reach the (switchable) approval resolver; the resolver below still
    // starts interactive unless `--dangerously-bypass-approvals` was passed.
    ...(bypassSwitch ? { forceDangerousPolicy: true } : {}),
    allowNodeExec: parsed.allowNodeExec,
    allowWebSearch: options.allowWebSearch === true,
    ...(mcpTools.length === 0 ? {} : { extraTools: mcpTools }),
    ...(options.configuration?.environment ? { environment: options.configuration.environment } : {}),
    ...(options.providerRuntime ? { overrides: options.providerRuntime } : {}),
  });
  return {
    stateRoot: parsed.stateRoot,
    workspaceRoot: parsed.workspaceRoot,
    cwd: parsed.cwd,
    // User-layer rules are read from `<home>/.nexora/AGENTS.md` (ADR-0051).
    homeDirectory: options.configuration?.homeDirectory ?? homedir(),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.telemetry ? { telemetry: options.telemetry } : {}),
    ...runtime,
    // `--dangerously-bypass-approvals` replaces the interactive queue with an
    // auto-approve resolver so TUI/app-server never queue a request. A runtime
    // `bypassSwitch` (TUI Shift+Tab) exposes the same resolver behind a toggle;
    // it starts in the state its `initial` option requested.
    approvalResolver: bypassSwitch ? bypassSwitch.resolver : bypassApprovals ? createAutoApproveResolver() : approvals.resolver,
    configRevision: effective.revision,
    requestLimits,
    maxSamplingSteps: effective.config.maxSamplingSteps,
    mailboxCapacity: 64,
    idPrefix,
    enableProjection: options.projection?.enabled !== false,
    onProjectionUnavailable,
  };
}

export function createCliThreadCatalog(
  stateRoot: string,
  io: CliIo,
  options: CliRunOptions,
): ThreadCatalog & { listAll(limit: number): Promise<readonly AppServerThreadSummary[]> } {
  return {
    async list() {
      const projection = await openCliProjection(stateRoot, io, options);
      try {
        const summaries = await projection.listThreads({ limit: 20 });
        return summaries.map(toThreadSummary);
      } finally {
        await projection.close().catch(() => undefined);
      }
    },
    async listAll(limit: number): Promise<readonly AppServerThreadSummary[]> {
      const projection = await openCliProjection(stateRoot, io, options);
      try {
        const summaries = await projection.listThreads({ limit });
        return summaries.map((summary) => ({
          threadId: String(summary.threadId),
          lifecycle: String(summary.lifecycle),
          updatedAtMs: summary.updatedAtMs,
          activeTurnId: summary.activeTurnId,
        }));
      } finally {
        await projection.close().catch(() => undefined);
      }
    },
  };
}
