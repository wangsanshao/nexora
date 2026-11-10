import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { homedir, tmpdir } from "node:os";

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
import { ImageFileError, readImageFiles, type ReadImageFile } from "../adapters/images/node-image-file-reader.js";
import { copyImageInputs } from "../application/agent/image-input.js";
import { createNodeApplyPatchTool } from "../adapters/tools/node-apply-patch-tool.js";
import { createNodeListFilesTool } from "../adapters/tools/node-list-files-tool.js";
import { createNodeReadFileTool } from "../adapters/tools/node-read-file-tool.js";
import { createNodeSearchTextTool } from "../adapters/tools/node-search-text-tool.js";
import type { ApprovalResolver } from "../application/tools/approval-resolver.js";
import { createFakeReadFileTool } from "../application/tools/fake-tools.js";
import { PolicyEngine } from "../application/tools/policy-engine.js";
import { AgentClient } from "../application/client/agent-client.js";
import { createWriteToolGate } from "../application/tools/side-effect-safety-gate.js";
import { McpConfigError, hasNetworkTransport, readMcpConfigFile } from "../application/tools/mcp-config.js";
import { createCliApprovalResolver } from "./approval-policy.js";
import { McpStartError, openMcpTools, type McpToolSource } from "../adapters/mcp/stdio-mcp-tool-source.js";
import { builtinProviders, providerKindCapabilities } from "../application/model/provider-registry.js";
import { SafeCredentialProvider } from "../adapters/credentials/safe-credential-provider.js";
import { KeychainCredentialSource } from "../adapters/credentials/keychain-credential-source.js";
import type { TuiModelOption } from "../tui/session.js";
import type { ToolDefinition } from "../application/tools/tool-registry.js";
import { ToolRegistry } from "../application/tools/tool-registry.js";
import type { StepSnapshotMaterialSource } from "../application/actor/step-snapshot-capture.js";
import type { StepSnapshotLimits } from "../domain/step-snapshot.js";
import { ThreadActor } from "../application/actor/thread-actor.js";
import { cloneJsonValue, type JsonValue } from "../domain/json-value.js";
import { assertNoCredentialFields } from "../domain/credential-fields.js";
import { commandId, correlationId, modelItemId, threadId, turnId, type ModelItem, type ThreadId } from "../domain/model.js";
import type { ModelRequest, ModelRequestLimits, ModelStreamEvent, ModelProvider, ResolvedModel } from "../ports/model-provider.js";
import type { ThreadCommand } from "../application/actor/thread-command.js";
import { ThreadProjectionSync } from "../application/projection/thread-projection-sync.js";
import type { ThreadProjectionSnapshot, ThreadProjectionSummary } from "../ports/projection-store.js";
import { CliInterruptedError, CliInterruptCoordinator, type CliSignalSource } from "./interrupt-coordinator.js";
import { InProcessTransport } from "../transports/in-process/in-process-transport.js";
import { createJsonlV1Result, encodeJsonlV1Event, projectTransportEventToJsonlV1 } from "../protocol/jsonl/v1/index.js";
import { createScriptedChatProvider } from "./scripted-chat-provider.js";
import { runTui } from "../tui/index.js";
import { InProcessApprovalController } from "../tui/approval-controller.js";
import { toThreadSummary, type ThreadCatalog } from "../tui/catalog.js";
import { ApprovalQueue } from "../application/approval/approval-queue.js";
import { AppServer, type AppServerThreadSummary } from "../app-server/server.js";
import { runAuthCommand } from "./commands/auth.js";
import { runConfigCommand } from "./commands/config.js";
import { runProtocolCommand } from "./commands/protocol.js";
import { runMcpCommand } from "./commands/mcp.js";
import { runDoctorCommand } from "./commands/doctor.js";
import { readCliConfiguration, requireRunnableConfiguration, configFailureMessage, type CliConfigurationOptions } from "./configuration.js";
import type { ResolvedConfig } from "../application/config/resolver.js";
import { createProviderRuntime, type ProviderRuntimeOverrides } from "./provider-runtime.js";
import { createFileLogger, defaultLogDirectory, parseLogLevel } from "../adapters/logging/ndjson-file-logger.js";
import type { Logger } from "../ports/logger.js";
import type { Telemetry } from "../ports/telemetry.js";
import { createOtlpExporter } from "../adapters/telemetry/otlp-http-exporter.js";
import { createTelemetryRuntime } from "../application/observability/telemetry-runtime.js";
import { ModelProviderError } from "../ports/model-provider.js";

export interface CliIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  /** Used by interactive surfaces; defaults to the process stdin. */
  stdin?: NodeJS.ReadStream;
}

export interface CliRunOptions {
  readonly signals?: CliSignalSource;
  readonly shutdownTimeoutMs?: number;
  readonly configuration?: CliConfigurationOptions;
  /** Resolved once per invocation, never re-read during a Turn. */
  readonly resolvedConfig?: ResolvedConfig;
  readonly allowModelNetwork?: boolean;
  /** Internal composition seam for offline loopback tests, not a CLI endpoint option. */
  readonly providerRuntime?: ProviderRuntimeOverrides;
  /** Set by the invocation wrapper; a caller may inject one for in-process tests. */
  readonly logger?: Logger;
  /** Opt-in OTLP telemetry; absent unless the endpoint environment variable is set. */
  readonly telemetry?: Telemetry;
  /** Per-invocation acknowledgement of the process-crash durability tier. */
  readonly durabilityAcceptance?: boolean;
  /** Per-invocation acknowledgement that file metadata may change. */
  readonly metadataLossAcceptance?: boolean;
  /** Explicit MCP server configuration; never read from project configuration. */
  readonly mcpConfigPath?: string;
  /** Per-invocation consent for MCP servers reached over the network. */
  readonly allowMcpNetwork?: boolean;
  /** Set by the invocation wrapper for MCP client identity. */
  readonly version?: string;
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
  nexora exec --provider openai --model <id> --allow-model-network [--workspace <path>] <task>
  nexora exec --provider openai --model <id> --allow-model-network --image <path> [--image <path>] [<task>]
  nexora tui --provider openai --model <id> --allow-model-network [--workspace <path>]
  nexora app-server --provider openai --model <id> --allow-model-network [--workspace <path>]
  nexora exec [--workspace <path>] [--cwd <path>] [--state-dir <path>] <path>
  nexora exec --allow-apply-patch --scripted-tool-call <json> [--workspace <path>] [--cwd <path>] [--state-dir <path>]
  nexora tui [--workspace <path>] [--cwd <path>] [--state-dir <path>] [--thread <id>]
  nexora app-server [--workspace <path>] [--cwd <path>] [--state-dir <path>] [--thread <id>]

Options:
  -h, --help      Show help
  -v, --version   Show version
  --provider <scripted|openai>  Select the provider (default scripted)
  --model <name>  Select an explicit model ID for the chosen provider
  --allow-model-network  Permit model data transfer and billing (or persist allowModelNetwork: true in the user config)
  --temperature <n>  Override sampling temperature
  --max-output-tokens <n>  Override the model output token limit
  --retry-attempts <n>  Override the bounded model request attempt budget
  --context-window-tokens <n>  Override the context window budget
  --image <path>  Attach a bounded PNG/JPEG/WebP file to this Turn (repeatable, OpenAI only)
  --allow-apply-patch  Register the apply_patch tool (requires --accept-process-crash-durability)
  --accept-process-crash-durability  Acknowledge that only process crashes are covered, not OS crashes or power loss
  --accept-metadata-loss  Acknowledge that file ACL/xattr/timestamps may change when applying a patch
  --allow-mcp-network  Permit MCP servers reached over HTTP(S) (or persist network_access: true in the user config)

Config:
  The user config (~/.nexora/config.jsonc) may persist invocation consent
  (allowModelNetwork, allowMcpNetwork / network_access) and the Codex-named
  policy aliases (sandbox_mode for permissionProfile, approval_policy for
  approvalMode). A project config never grants network consent.

Commands:
  exec --jsonl    Stream stable-candidate jsonl/v1 lines before the final result line
  exec --fake     Run the side-effect-free fake exec preview
  exec            Run scripted read-only workspace exec preview (not a live model)
  tui             Start the interactive surface (requires a TTY; scripted echo model)
  app-server      Serve the experimental JSON-RPC/NDJSON app-server over stdio
  doctor          Check node, state directory, projection and TUI runtime [--state-dir <path>]
  config [read]   Print layered configuration, origins and project trust [--workspace <path>] [--state-dir <path>]
  config schema   Print the strict JSONC configuration schema
  protocol schema [jsonl|all]  Print the frozen public protocol schema
  mcp status --config <path>  Inspect configured MCP servers without starting them
  config trust    Trust the inspected project config --workspace <path> --hash <sha256>
  config revoke   Revoke project config trust --workspace <path>
  auth status     Report local credential status, never the value or remote validity
  thread list     List projected Threads [--state-dir <path>] [--limit <n>]
  thread search   Search projected Thread text and tool names <query> [--state-dir <path>] [--limit <n>]
  thread show     Show one projected Thread summary <threadId> [--state-dir <path>]
  thread resume   Reopen a persisted Thread, recover uncertain work and report its state <threadId> [--state-dir <path>]
  thread archive  Mark a persisted Thread archived so it only accepts reads <threadId> [--state-dir <path>]
  thread delete   Permanently remove a Thread, its artifacts and projection <threadId> [--state-dir <path>] --yes
  thread export   Export one Thread snapshot <threadId> --out <path> [--include-artifacts] [--state-dir <path>]
  gc              Run the bounded retention sweep [--dry-run] [--state-dir <path>]
  --allow-apply-patch with --scripted-tool-call previews apply_patch and fails closed without verified durability

Exit codes (candidate until 1.0):
  0    success
  1    runtime failure (tool, projection or storage)
  2    usage or validation error
  130  interrupted by Ctrl+C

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
  maxInputItems: 512,
  maxInputBytes: 1_048_576,
  inputJson: { maxDepth: 32, maxArrayItems: 1_024, maxObjectEntries: 1_024, maxStringBytes: 1_048_576, maxNodes: 65_536, maxTotalBytes: 4_194_304 },
  outputJson: { maxDepth: 32, maxArrayItems: 1_024, maxObjectEntries: 1_024, maxStringBytes: 262_144, maxNodes: 65_536, maxTotalBytes: 262_144 },
  maxEvents: 10_000, maxEventBytes: 524_288, maxResponseBytes: 8_388_608, maxTextBytes: 1_048_576,
  maxReasoningSummaryBytes: 262_144, maxToolCalls: 64, maxToolArgumentsBytes: 262_144,
  maxOpaqueStateItems: 32, maxOpaqueStateBytes: 262_144, maxTotalOpaqueStateBytes: 4_194_304,
  maxImages: 4, maxImageBytes: 524_288, maxTotalImageBytes: 1_048_576, maxEncodedImageBytes: 1_398_112,
};

const cliStepSnapshotLimits: StepSnapshotLimits = Object.freeze({
  maxTools: 8, maxContextItems: 64, maxContextFragments: 8, maxFragmentBytes: 4_096,
  maxTotalFragmentBytes: 8_192, maxParametersBytes: 1_024, maxToolSchemaBytes: 4_096,
  maxTotalToolSchemaBytes: 8_192, maxEstimatedTokens: 100_000,
  jsonValue: Object.freeze({ ...requestLimits.inputJson, maxArrayItems: 64, maxObjectEntries: 64, maxStringBytes: 4_096, maxTotalBytes: 8_192, maxNodes: 512 }),
});

/**
 * One invocation, one bounded log sink. Logging is opt-in through
 * `NEXORA_LOG_LEVEL`; project configuration cannot enable or redirect it, and a
 * sink failure only disables logging.
 */
export async function runCli(args: readonly string[], io: CliIo, version: string, options: CliRunOptions = {}): Promise<number> {
  const startedAt = Date.now();
  const environment = options.configuration?.environment ?? process.env;
  const sink = createFileLogger({
    directory: defaultLogDirectory(options.configuration?.homeDirectory ?? homedir()),
    invocationId: `inv-${process.pid}-${Date.now().toString(36)}`,
    level: parseLogLevel(environment.NEXORA_LOG_LEVEL),
  });
  const logger = sink.logger;
  const mode = args[0] ?? "help";
  logger.debug("invocation.started", { mode });
  const telemetry = createInvocationTelemetry(environment, version);
  try {
    const code = await runCliInner(args, io, version, { ...options, logger, version, ...(telemetry ? { telemetry } : {}) });
    logger.debug("invocation.completed", { mode, code, durationMs: Date.now() - startedAt });
    const diagnostics = sink.diagnostics();
    if (diagnostics.droppedForCap > 0) {
      logger.warn("log.cap_reached", { mode, droppedCount: diagnostics.droppedForCap });
    }
    return code;
  } catch (error) {
    logger.error("invocation.failed", { mode, durationMs: Date.now() - startedAt }, error);
    throw error;
  } finally {
    if (telemetry !== null) {
      // Bounded: a slow or dead collector must not hold the CLI open.
      await Promise.race([telemetry.flush().catch(() => undefined), delay(1_500)]);
    }
    sink.close();
  }
}

/** OTLP export is opt-in and never inferred from project configuration. */
function createInvocationTelemetry(environment: Readonly<Record<string, string | undefined>>, version: string): ReturnType<typeof createTelemetryRuntime> | null {
  const endpoint = environment.NEXORA_OTEL_EXPORTER_OTLP_ENDPOINT;
  if (endpoint === undefined || endpoint.length === 0) return null;
  const serviceName = environment.NEXORA_OTEL_SERVICE_NAME;
  return createTelemetryRuntime({
    exporter: createOtlpExporter({ endpoint, version, ...(serviceName === undefined || serviceName.length === 0 ? {} : { serviceName }) }),
  });
}

/** True when either the user config or an explicit file names MCP servers. */
function hasConfiguredMcp(runOptions: CliRunOptions): boolean {
  return runOptions.mcpConfigPath !== undefined || runOptions.resolvedConfig?.config.mcp !== undefined;
}

async function openInvocationMcp(
  runOptions: CliRunOptions,
  io: CliIo,
): Promise<{ readonly source: McpToolSource | null } | { readonly code: string; readonly exitCode: number }> {
  const explicitPath = runOptions.mcpConfigPath;
  const layered = runOptions.resolvedConfig?.config.mcp;
  if (explicitPath === undefined && layered === undefined) return { source: null };
  try {
    // The explicit document wins: a per-invocation file replaces the user
    // layer instead of being merged into it, so what runs is what it says.
    const config = explicitPath === undefined ? layered! : readMcpConfigFile(explicitPath, (filePath) => {
      const stat = statSync(filePath);
      if (!stat.isFile()) throw new Error("not a regular file");
      return { size: stat.size, text: readFileSync(filePath, "utf8") };
    });
    if (hasNetworkTransport(config) && runOptions.allowMcpNetwork !== true) {
      io.stderr.write("mcp_network_not_allowed\n");
      return { code: "mcp_network_not_allowed", exitCode: 2 };
    }
    const source = await openMcpTools(config, { version: runOptions.version ?? "0.0.0" });
    runOptions.logger?.info("mcp.servers.started", {
      count: source.servers.length,
      toolCount: source.tools.length,
    });
    // One record per server: comparing two invocations' records shows a changed
    // catalog, and the revision is what approvals were bound to. `server` is not
    // a telemetry attribute key, so it stays in the local log.
    for (const server of source.servers) {
      runOptions.logger?.info("mcp.server.catalog", {
        server: server.name,
        toolCount: server.toolCount,
        skippedCount: server.skippedCount,
        catalogRevision: server.catalogRevision,
      });
    }
    return { source };
  } catch (error) {
    if (error instanceof McpConfigError) {
      io.stderr.write(`${error.code}\n`);
      return { code: error.code, exitCode: 2 };
    }
    if (error instanceof McpStartError) {
      io.stderr.write(`${error.code}\n`);
      return { code: error.code, exitCode: 1 };
    }
    throw error;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function runCliInner(args: readonly string[], io: CliIo, version: string, options: CliRunOptions = {}): Promise<number> {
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
  if (args[0] === "tui" || args[0] === "app-server" || args[0] === "exec") {
    try {
      const mode = args[0];
      const configuration = readCliConfiguration(args.slice(1), mode, options.configuration);
      requireRunnableConfiguration(configuration, mode);
      args = [mode, ...configuration.args];
      options = {
        ...options,
        resolvedConfig: configuration,
        // A caller-provided override (an embedding host or a test) wins; the
        // layered configuration (CLI flag or user config consent) fills the gap.
        allowModelNetwork: options.allowModelNetwork === true || configuration.allowModelNetwork,
        durabilityAcceptance: configuration.durabilityAcceptance,
        metadataLossAcceptance: configuration.metadataLossAcceptance,
        ...(configuration.mcpConfigPath ? { mcpConfigPath: configuration.mcpConfigPath } : {}),
        allowMcpNetwork: options.allowMcpNetwork === true || configuration.allowMcpNetwork,
      };
    } catch (error) {
      io.stderr.write(`${configFailureMessage(error)}\n`);
      return 2;
    }
  }
  if (args[0] === "thread" || args[0] === "gc") {
    try {
      const configuration = readCliConfiguration(args.slice(1), "config", options.configuration);
      if (!args.includes("--state-dir")) args = [...args, "--state-dir", configuration.config.stateDir];
      options = { ...options, resolvedConfig: configuration };
    } catch (error) {
      io.stderr.write(`${configFailureMessage(error)}\n`);
      return 2;
    }
  }
  if (args[0] === "thread") {
    return runThreadCommand(args.slice(1), io, options);
  }
  if (args[0] === "gc") {
    return runGcCommand(args.slice(1), io, options);
  }
  if (args[0] === "tui") {
    return runTuiCommand(args.slice(1), io, options);
  }
  if (args[0] === "app-server") {
    return runAppServerCommand(args.slice(1), io, options);
  }
  if (args[0] === "doctor") {
    return runDoctorCommand(args.slice(1), io, {
      ...(options.configuration?.homeDirectory ? { homeDirectory: options.configuration.homeDirectory } : {}),
      ...(options.configuration?.environment ? { environment: options.configuration.environment } : {}),
      version,
    });
  }
  if (args[0] === "config") {
    return runConfigCommand(args.slice(1), io, process.cwd(), options.configuration);
  }
  if (args[0] === "protocol") {
    return runProtocolCommand(args.slice(1), io);
  }
  if (args[0] === "mcp") {
    return runMcpCommand(args.slice(1), io);
  }
  if (args[0] === "auth") {
    // `auth` is a read-only probe, so a broken configuration must not hide the
    // credential status: fall back to the default provider list instead.
    let resolved = options.resolvedConfig;
    if (resolved === undefined) {
      try {
        resolved = readCliConfiguration([], "config", options.configuration);
      } catch {
        resolved = undefined;
      }
    }
    return runAuthCommand(
      args.slice(1),
      io,
      options.configuration?.environment,
      authProviders(resolved),
    );
  }
  if (args[0] !== "exec") {
    io.stderr.write("Unknown argument. Run 'nexora --help' for usage.\n");
    return 2;
  }
  const jsonlRequested = args[0] === "exec" && args.includes("--jsonl");
  const commandArgs = jsonlRequested ? args.filter((arg) => arg !== "--jsonl") : args;
  if (commandArgs.includes("--fake")) {
    if (options.mcpConfigPath) { io.stderr.write("Fake exec does not accept MCP servers\n"); return 2; }
    const promptParts: string[] = [];
    for (let index = 1; index < commandArgs.length; index += 1) {
      const arg = commandArgs[index]!;
      if (arg === "--workspace" || arg === "--state-dir") { index += 1; continue; }
      if (arg === "--image") { io.stderr.write("Fake exec does not accept images\n"); return 2; }
      if (arg === "--allow-apply-patch") { io.stderr.write("Fake exec does not accept apply_patch\n"); return 2; }
      if (arg !== "--fake") promptParts.push(arg);
    }
    const prompt = promptParts.join(" ");
    if (!prompt || promptParts.some((part) => part.startsWith("--"))) { io.stderr.write("Fake exec requires a prompt and supported options\n"); return 2; }
    if (Buffer.byteLength(prompt) > requestLimits.maxTextBytes) {
      io.stderr.write("Fake prompt exceeds the configured byte limit\n");
      return 2;
    }
    return runExecPreview(prompt, null, io, options, jsonlRequested);
  }
  const parsed = parseReadonlyExecArgs(commandArgs.slice(1));
  if (!parsed.ok) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  return runExecPreview(parsed.prompt, parsed, io, options, jsonlRequested);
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

interface SurfaceCommandArgs {
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly stateRoot: string;
  readonly thread: ThreadId | null;
  readonly allowApplyPatch: boolean;
}

function parseSurfaceArgs(
  args: readonly string[],
  command: "tui" | "app-server",
  configuredStateRoot?: string,
): SurfaceCommandArgs | { readonly ok: false; readonly error: string } {
  let workspaceRoot = process.cwd();
  let cwd = ".";
  let stateRoot = configuredStateRoot ?? process.env.NEXORA_STATE_DIR ?? path.join(tmpdir(), `nexora-${command}-state`);
  let thread: ThreadId | null = null;
  let allowApplyPatch = false;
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
    } else if (arg === "--allow-apply-patch") {
      allowApplyPatch = true;
    } else {
      return { ok: false, error: `Unknown ${command} option` };
    }
  }
  return { workspaceRoot: path.resolve(workspaceRoot), cwd, stateRoot: path.resolve(stateRoot), thread, allowApplyPatch };
}

/**
 * Provider-neutral surface composition: only read tools, one approval queue per process.
 */
async function surfaceOptions(
  parsed: SurfaceCommandArgs,
  approvals: ApprovalQueue,
  options: CliRunOptions,
  idPrefix: string,
  onProjectionUnavailable: () => void,
  signal: AbortSignal,
  mcpTools: readonly ToolDefinition[] = [],
) {
  const effective = options.resolvedConfig!;
  const runtime = await createProviderRuntime({
    config: effective, allowModelNetwork: options.allowModelNetwork === true,
    workspaceRoot: parsed.workspaceRoot, cwd: parsed.cwd,
    scriptedProvider: createScriptedChatProvider, signal,
    allowWriteTools: parsed.allowApplyPatch && options.durabilityAcceptance === true,
    ...(mcpTools.length === 0 ? {} : { extraTools: mcpTools }),
    ...(options.configuration?.environment ? { environment: options.configuration.environment } : {}),
    ...(options.providerRuntime ? { overrides: options.providerRuntime } : {}),
  });
  return {
    stateRoot: parsed.stateRoot,
    workspaceRoot: parsed.workspaceRoot,
    cwd: parsed.cwd,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.telemetry ? { telemetry: options.telemetry } : {}),
    ...runtime,
    approvalResolver: approvals.resolver,
    configRevision: effective.revision,
    requestLimits,
    maxSamplingSteps: 4,
    mailboxCapacity: 64,
    idPrefix,
    enableProjection: options.projection?.enabled !== false,
    onProjectionUnavailable,
  };
}

/**
 * Flattens the configured providers into the rows `/model` shows. A provider
 * without a declared model list still contributes its selected model, so the
 * picker can always show what is running.
 */
/** Providers an `auth status` report covers: configured ones, else the default. */
function authProviders(config: ResolvedConfig | undefined): Array<{ provider: string; env?: string }> {
  const registry = config?.config.providers;
  if (registry === undefined) return [];
  return Object.entries(registry).map(([provider, entry]) => ({
    provider,
    ...(entry.credential?.env === undefined ? {} : { env: entry.credential.env }),
  }));
}

/**
 * Whether `/model` should let the operator pick a provider. Only definitely
 * missing credentials mark a row unavailable: the keychain is reported through
 * status() without reading the item, and an unprobed source is not a "no".
 */
function tuiCredentialStatus(options: CliRunOptions): (provider: string) => boolean {
  const environment = options.configuration?.environment ?? process.env;
  const envNames: Record<string, string> = {};
  for (const [provider, entry] of Object.entries(options.resolvedConfig?.config.providers ?? {})) {
    if (entry.credential?.env !== undefined) envNames[provider] = entry.credential.env;
  }
  const source = new SafeCredentialProvider({
    env: environment,
    envNames,
    fallback: new KeychainCredentialSource({ env: environment }),
  });
  return (provider) => {
    if (provider === "scripted") return true;
    const status = source.status(provider).status;
    return status !== "missing" && status !== "invalid";
  };
}

function buildTuiModels(
  config: ResolvedConfig | undefined,
  isAvailable: (provider: string) => boolean,
): {
  readonly current: { readonly provider: string; readonly id: string };
  readonly options: readonly TuiModelOption[];
} | null {
  if (config === undefined) return null;
  const effective = config.config;
  const registry = effective.providers ?? builtinProviders;
  const current = effective.model ?? { provider: effective.provider, id: effective.modelName };
  const options: TuiModelOption[] = [];
  for (const [provider, entry] of Object.entries(registry)) {
    const capabilities = providerKindCapabilities[entry.kind];
    const notes = [
      ...(capabilities.imageInput ? [] : ["no images"]),
      ...(capabilities.structuredOutput ? [] : ["no schema"]),
    ];
    const ids = entry.models.length > 0
      ? entry.models.map((model) => model.id)
      : provider === current.provider ? [current.id] : [];
    for (const id of ids) {
      options.push({
        provider,
        id,
        kind: entry.kind,
        available: isAvailable(provider),
        note: notes.length === 0 ? null : notes.join(", "),
      });
    }
  }
  if (!options.some((option) => option.provider === current.provider && option.id === current.id)) {
    options.unshift({
      provider: current.provider,
      id: current.id,
      kind: registry[current.provider]?.kind ?? "openai-responses",
      available: isAvailable(current.provider),
      note: null,
    });
  }
  return { current, options };
}

async function runTuiCommand(args: readonly string[], io: CliIo, options: CliRunOptions): Promise<number> {
  const parsed = parseSurfaceArgs(args, "tui", options.resolvedConfig?.config.stateDir);
  if ("ok" in parsed) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const stdin = io.stdin ?? process.stdin;
  if (!stdin.isTTY) {
    io.stderr.write("tui_requires_tty: run 'nexora exec --jsonl' for non-interactive use\n");
    return 2;
  }
  const thread = parsed.thread ?? threadId(`thread-tui-${process.pid}-${Date.now()}`);
  let projectionAvailable = options.projection?.enabled !== false;
  let client: AgentClient | null = null;
  let mcp: McpToolSource | null = null;
  const approvals = new InProcessApprovalController();
  const startup = new CliInterruptCoordinator(options.signals, io.stderr, options.shutdownTimeoutMs);
  try {
    reportModelNetwork(options, io);
    const opened = await openInvocationMcp(options, io);
    if ("code" in opened) return opened.exitCode;
    mcp = opened.source;
    const sharedOptions = await surfaceOptions(parsed, approvals, options, "cli-tui", () => {
      projectionAvailable = false;
    }, startup.signal, mcp?.tools ?? []);
    startup.throwIfInterrupted();
    const openThread = (threadId: ThreadId): Promise<AgentClient> => AgentClient.open({ ...sharedOptions, threadId });
    client = await AgentClient.open({ ...sharedOptions, threadId: thread, signal: startup.signal });
    startup.throwIfInterrupted();
    const credentialStatus = tuiCredentialStatus(options);
    const models = buildTuiModels(options.resolvedConfig, (provider) => credentialStatus(provider));
    return await runTui({
      startupSignal: startup.signal,
      onReady: () => startup.dispose(),
      client,
      projection: projectionAvailable,
      approval: approvals,
      catalog: createCliThreadCatalog(parsed.stateRoot, io, options),
      openThread,
      ...(models === null ? {} : { models }),
      ...(options.resolvedConfig?.config.tui?.statusLine === undefined
        ? {}
        : { statusLine: options.resolvedConfig.config.tui.statusLine }),
      stdin,
    });
  } catch (error) {
    if (startup.interrupted) return 130;
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  } finally {
    startup.dispose();
    approvals.close();
    await client?.close().catch(() => undefined);
    await mcp?.close().catch(() => undefined);
  }
}

function createCliThreadCatalog(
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

async function runAppServerCommand(args: readonly string[], io: CliIo, options: CliRunOptions): Promise<number> {
  const parsed = parseSurfaceArgs(args, "app-server", options.resolvedConfig?.config.stateDir);
  if ("ok" in parsed) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const stdin = io.stdin;
  if (!stdin) {
    io.stderr.write("app_server_requires_stdio: connect stdin to run the app-server\n");
    return 2;
  }
  const thread = parsed.thread ?? threadId(`thread-app-server-${process.pid}-${Date.now()}`);
  let projectionAvailable = options.projection?.enabled !== false;
  let client: AgentClient | null = null;
  let mcp: McpToolSource | null = null;
  const approvals = new ApprovalQueue();
  const startup = new CliInterruptCoordinator(options.signals, io.stderr, options.shutdownTimeoutMs);
  try {
    reportModelNetwork(options, io);
    const opened = await openInvocationMcp(options, io);
    if ("code" in opened) return opened.exitCode;
    mcp = opened.source;
    const sharedOptions = await surfaceOptions(parsed, approvals, options, "cli-app-server", () => {
      projectionAvailable = false;
    }, startup.signal, mcp?.tools ?? []);
    startup.throwIfInterrupted();
    const openThread = (threadId: ThreadId): Promise<AgentClient> => AgentClient.open({ ...sharedOptions, threadId });
    client = await AgentClient.open({ ...sharedOptions, threadId: thread, signal: startup.signal });
    startup.throwIfInterrupted();
    startup.dispose();
    const catalog = createCliThreadCatalog(parsed.stateRoot, io, options);
    const server = new AppServer({
      client,
      openThread,
      approval: approvals,
      listThreads: (limit) => catalog.listAll(limit),
      stdin,
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr,
    });
    return await server.run();
  } catch (error) {
    if (startup.interrupted) return 130;
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  } finally {
    startup.dispose();
    approvals.close();
    await client?.close().catch(() => undefined);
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
  readonly imagePaths: readonly string[];
}

function parseReadonlyExecArgs(args: readonly string[]): ReadonlyExecArgs | { readonly ok: false; readonly error: string } {
  let workspaceRoot = process.cwd();
  let cwd = ".";
  let stateRoot: string | null = null;
  let allowApplyPatch = false;
  let scriptedToolCall: ScriptedToolCall | null = null;
  const promptParts: string[] = [];
  const imagePaths: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--workspace" || arg === "--cwd" || arg === "--state-dir") {
      const value = args[++index];
      if (!value || value.includes("\0")) return { ok: false, error: `${arg} requires a valid path` };
      if (arg === "--workspace") workspaceRoot = value;
      else if (arg === "--cwd") cwd = value;
      else stateRoot = value;
    } else if (arg === "--image") {
      const value = args[++index];
      if (!value || value.includes("\0")) return { ok: false, error: "--image requires a valid path" };
      imagePaths.push(value);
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
  if (scriptedToolCall && imagePaths.length > 0) return { ok: false, error: "--image cannot be combined with --scripted-tool-call" };
  if (!prompt && !scriptedToolCall && imagePaths.length === 0) {
    return { ok: false, error: "nexora exec requires a path, --fake <prompt>, --image <path>, or --scripted-tool-call JSON" };
  }
  // An image-only Turn has no prompt; a scripted tool call keeps its placeholder.
  const effectivePrompt = prompt || (scriptedToolCall ? "apply_patch scripted call" : "");
  return { ok: true, prompt: effectivePrompt, workspaceRoot: path.resolve(workspaceRoot), cwd, stateRoot, allowApplyPatch, scriptedToolCall, imagePaths };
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

async function runExecPreview(prompt: string, options: ReadonlyExecArgs | null, io: CliIo, runOptions: CliRunOptions, jsonl = false): Promise<number> {
  let client: AgentClient | null = null;
  let transport: InProcessTransport | null = null;
  let jsonlStream: Promise<JsonlStreamOutcome> | null = null;
  let cleanupError: unknown;
  let exitCode = 1;
  let summary: { status: string; threadId: string; turnId: string } | null = null;
  let finalText: string | null = null;
  const openai = runOptions.resolvedConfig?.config.provider === "openai";
  // Image bytes are owned before any asynchronous preparation so a later Turn
  // cannot observe a different file than the one the user named.
  let images: readonly ReadImageFile[] = [];
  if (options && options.imagePaths.length > 0) {
    if (!openai) {
      io.stderr.write("--image requires an image-capable provider (--provider openai)\n");
      return 2;
    }
    try {
      // Structure is validated before storage exists, so an unsupported or
      // animated image never creates a Thread or reaches the network.
      const read = readImageFiles(options.imagePaths, { cwd: path.resolve(options.workspaceRoot, options.cwd) });
      copyImageInputs(read);
      // The turn option owns bytes only; metadata is derived again inside the
      // client from the same bytes.
      images = read.map((file) => Object.freeze({ content: file.content }));
    } catch (error) {
      if (error instanceof ImageFileError) {
        io.stderr.write(`${error.code}\n`);
        return 2;
      }
      if (error instanceof ModelProviderError) {
        const code = "code" in error.failure ? error.failure.code : null;
        if (typeof code === "string" && /^image_[a-z_]{1,64}$|^invalid_image_input$|^unsupported_image_format$/.test(code)) {
          io.stderr.write(`${code}\n`);
          return 2;
        }
      }
      throw error;
    }
  }
  let mcpSource: McpToolSource | null = null;
  if (hasConfiguredMcp(runOptions) && options !== null) {
    if (!openai) {
      io.stderr.write("MCP servers require --provider openai\n");
      return 2;
    }
    const opened = await openInvocationMcp(runOptions, io);
    if ("code" in opened) return opened.exitCode;
    mcpSource = opened.source;
  }
  const lifecycle = new CliInterruptCoordinator(runOptions.signals, io.stderr, runOptions.shutdownTimeoutMs);
  try {
    lifecycle.throwIfInterrupted();
    const runId = process.env.NEXORA_FAKE_THREAD_ID ?? `${process.pid}-${Date.now()}`;
    const kind = openai ? "openai" : options ? "readonly" : "fake";
    const thread = threadId(`thread-${kind}-exec-${runId}`);
    const turn = turnId(`turn-${kind}-exec-${runId}`);
    const correlation = correlationId(`correlation-${kind}-exec-${runId}`);
    const workspaceRoot = options?.workspaceRoot ?? "/fake";
    const registry = new ToolRegistry();
    if (openai) {
      reportModelNetwork(runOptions, io);
    } else if (options) {
      registry.register(createNodeReadFileTool({ workspaceRoot, cwd: options.cwd }));
      registry.register(createNodeListFilesTool({ workspaceRoot, cwd: options.cwd }));
      registry.register(createNodeSearchTextTool({ workspaceRoot, cwd: options.cwd }));
      if (options.allowApplyPatch) registry.register(createNodeApplyPatchTool({ workspaceRoot, cwd: options.cwd }));
      io.stderr.write("Execution backend: file (scripted preview)\nOS isolation: unavailable\nPolicy and approval are active, but this is not an OS sandbox.\n");
    } else {
      registry.register(createFakeReadFileTool({ files: { "prompt.txt": prompt } }));
    }
    const effective = runOptions.resolvedConfig;
    const stateRoot = effective?.config.stateDir ?? options?.stateRoot ?? process.env.NEXORA_STATE_DIR ?? path.join(tmpdir(), options ? "nexora-readonly-state" : "nexora-stage2-state");
    const runtime = openai ? await createProviderRuntime({
      config: effective!, allowModelNetwork: runOptions.allowModelNetwork === true,
      workspaceRoot, cwd: options?.cwd ?? ".", signal: lifecycle.signal,
      scriptedProvider: () => createFakeExecProvider(),
      allowWriteTools: options?.allowApplyPatch === true && runOptions.durabilityAcceptance === true,
      ...(mcpSource === null ? {} : { extraTools: mcpSource.tools }),
      ...(runOptions.configuration?.environment ? { environment: runOptions.configuration.environment } : {}),
      ...(runOptions.providerRuntime ? { overrides: runOptions.providerRuntime } : {}),
    }) : null;
    lifecycle.throwIfInterrupted();
    client = await AgentClient.open({
      signal: lifecycle.signal,
      ...(runOptions.logger ? { logger: runOptions.logger } : {}),
      ...(runOptions.telemetry ? { telemetry: runOptions.telemetry } : {}),
      stateRoot,
      threadId: thread,
      workspaceRoot,
      ...(options ? { cwd: options.cwd } : {}),
      provider: createFakeExecProvider(options ? prompt : "prompt.txt", options?.scriptedToolCall ?? null),
      tools: registry,
      modelName: "fake-exec-model",
      modelParameters: { ...effective?.config.modelParameters },
      configRevision: effective?.revision ?? "config-1",
      policyRevision: effective?.revision ?? "policy-1",
      ...(effective ? { retryPolicy: effective.config.retryPolicy } : {}),
      contextBudget: effective ? { estimator: tokenEstimator, ...effective.config.contextBudget } : cliContextBudget,
      requestLimits,
      maxSamplingSteps: 4,
      mailboxCapacity: 64,
      idPrefix: `cli-${kind}`,
      enableProjection: runOptions.projection?.enabled !== false,
      onProjectionUnavailable: () => io.stderr.write("Projection: unavailable (sqlite_projection_unavailable)\n"),
      toolPolicy: new PolicyEngine({ policyRevision: effective?.revision ?? "policy-1", permissionProfile: effective?.config.permissionProfile ?? (options?.allowApplyPatch ? "workspace-write" : "untrusted"), approvalMode: effective?.config.approvalMode ?? "on-risk" }),
      ...(openai && runtime ? {
        ...runtime,
        approvalResolver: createCliApprovalResolver({
          allowApplyPatch: options?.allowApplyPatch === true,
          allowMetadataLoss: runOptions.metadataLossAcceptance === true,
        }),
      } : options ? {
        approvalResolver: createCliApprovalResolver({
          allowApplyPatch: options.allowApplyPatch,
          allowMetadataLoss: runOptions.metadataLossAcceptance === true,
        }),
        sideEffectSafetyGate: createWriteToolGate({
          accepted: runOptions.durabilityAcceptance === true,
          allowedWriteTools: ["apply_patch"],
        }),
      } : {}),
    });
    transport = new InProcessTransport(client);
    if (jsonl) {
      jsonlStream = pumpJsonlStream(transport, io);
    }
    lifecycle.attach(client.interruptTarget(), { commandId: commandId("cli-user-interrupt"), turnId: turn, reason: "user", correlationId: correlation });
    lifecycle.markRunning();
    const result = await transport.runTurn(prompt, {
      turnId: turn,
      correlationId: correlation,
      ...(images.length > 0 ? { images } : {}),
    });
    const state = client.snapshot();
    const failure = findToolOutputFailure(state?.modelItems ?? []);
    if (failure) io.stderr.write(`${failure}\n`);
    if (openai) {
      finalText = (state?.modelItems ?? []).filter((item) => item.type === "assistant_message" && item.turnId === turn)
        .map((item) => item.type === "assistant_message" ? item.text : "").join("\n");
      if (result.failure) io.stderr.write("model_turn_failed\n");
    }
    summary = { status: result.status, threadId: thread, turnId: turn };
    exitCode = result.status === "interrupted" && lifecycle.interrupted ? 130 : result.status === "completed" && !failure ? 0 : 1;
  } catch (error) {
    if (error instanceof CliInterruptedError || lifecycle.interrupted) exitCode = 130;
    else io.stderr.write(`${formatCliError(error)}\n`);
  } finally {
    await mcpSource?.close().catch(() => undefined);
    try { await lifecycle.stop(); }
    catch (error) { cleanupError = error; }
    try {
      if (transport) await transport.close();
      else await client?.close();
    } catch (error) { cleanupError ??= error; }
    lifecycle.dispose();
  }
  let streamed: JsonlStreamOutcome | null = null;
  if (jsonlStream) {
    try { streamed = await jsonlStream; }
    catch (error) {
      io.stderr.write(`${formatCliError(error)}\n`);
      exitCode = 1;
    }
  }
  if (streamed?.faulted) {
    io.stderr.write("JSONL stream faulted (backpressure_overflow); resync from storage before continuing\n");
    exitCode = 1;
  }
  if (cleanupError) {
    io.stderr.write(`${formatCliError(cleanupError)}\n`);
    exitCode = 1;
  }
  if (summary && jsonl && !streamed?.faulted) {
    const result = createJsonlV1Result({
      seq: (streamed?.sequence ?? 0) + 1,
      status: jsonlResultStatus(summary.status),
      threadId: summary.threadId,
      turnId: summary.turnId,
    });
    io.stdout.write(`${encodeJsonlV1Event(result)}\n`);
  } else if (summary && !jsonl) {
    if (openai) {
      if (finalText) io.stdout.write(`${finalText}\n`);
    } else io.stdout.write(`${JSON.stringify({ protocol: "nexora.public.draft", version: 0, type: "turn", ...summary })}\n`);
  }
  return exitCode;
}

interface JsonlStreamOutcome {
  readonly sequence: number;
  readonly faulted: boolean;
}

async function pumpJsonlStream(transport: InProcessTransport, io: CliIo): Promise<JsonlStreamOutcome> {
  let sequence = 0;
  let faulted = false;
  for await (const item of transport.events()) {
    const encoded = projectTransportEventToJsonlV1(item, sequence + 1);
    if (!encoded) continue;
    sequence += 1;
    if (encoded.type === "fault") faulted = true;
    io.stdout.write(`${encodeJsonlV1Event(encoded)}\n`);
  }
  return { sequence, faulted };
}

function jsonlResultStatus(status: string): "completed" | "interrupted" | "failed" | "unknown" {
  return status === "completed" || status === "interrupted" || status === "failed" ? status : "unknown";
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
  if (error instanceof ModelProviderError) {
    const code = "code" in error.failure ? error.failure.code : error.failure.kind;
    return typeof code === "string" && /^(?:credential_(?:missing|unavailable|interaction_required|denied|timeout|invalid|candidate_failure)|model_network_not_allowed|openai_model_required|provider_runtime_unavailable|aborted)$/.test(code)
      ? code : "model_request_failed";
  }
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

function reportModelNetwork(options: CliRunOptions, io: CliIo): void {
  if (options.resolvedConfig?.config.provider !== "openai") return;
  io.stderr.write("Model network: explicitly enabled; prompts, history and read workspace content may be sent to OpenAI and incur charges.\nExecution backend: file (read-only)\nOS isolation: unavailable; policy and approval are not an OS sandbox.\n");
}

function createFakeExecProvider(toolPath = "prompt.txt", scriptedToolCall: ScriptedToolCall | null = null): ModelProvider {
  let callCount = 0;
  return {
    id: "scripted",
    async resolveModel(): Promise<ResolvedModel> {
      return {
        provider: "scripted", model: "fake-exec-model",
        capabilities: { toolCalls: true, parallelToolCalls: true, reasoningSummaries: true, providerOpaqueState: false, structuredOutput: false, imageInput: false },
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
