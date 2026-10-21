import path from "node:path";
import { tmpdir } from "node:os";

import { createProductionThreadStorage } from "../adapters/persistence/production-thread-storage.js";
import { ensureStateDirectory, pruneThreadDirectories } from "../adapters/persistence/state-directory.js";
import { createNodeApplyPatchTool } from "../adapters/tools/node-apply-patch-tool.js";
import { createNodeListFilesTool } from "../adapters/tools/node-list-files-tool.js";
import { createNodeReadFileTool } from "../adapters/tools/node-read-file-tool.js";
import { createNodeSearchTextTool } from "../adapters/tools/node-search-text-tool.js";
import { AgentTurnRunner } from "../application/agent/agent-turn-runner.js";
import { ContextManager } from "../application/agent/context-manager.js";
import type { ApprovalResolver } from "../application/tools/approval-resolver.js";
import { createFakeReadFileTool } from "../application/tools/fake-tools.js";
import { PolicyEngine } from "../application/tools/policy-engine.js";
import { ProductionSideEffectSafetyGate, type ProductionDurabilityCapability, type SideEffectSafetyGate } from "../application/tools/side-effect-safety-gate.js";
import { ToolRegistry } from "../application/tools/tool-registry.js";
import type { StepSnapshotMaterialSource } from "../application/actor/step-snapshot-capture.js";
import { ThreadActor } from "../application/actor/thread-actor.js";
import type { JsonValue } from "../domain/json-value.js";
import {
  commandId,
  correlationId,
  modelItemId,
  threadId,
  turnId,
} from "../domain/model.js";
import type { ModelRequest, ModelRequestLimits, ModelStreamEvent } from "../ports/model-provider.js";
import type { ThreadCommand } from "../application/actor/thread-command.js";
import type { ModelProvider, ResolvedModel } from "../ports/model-provider.js";

export interface CliIo {
  stdout: {
    write(text: string): unknown;
  };
  stderr: {
    write(text: string): unknown;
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
  exec --fake     Run the Stage 2 side-effect-free fake exec preview
  exec            Run read-only workspace exec preview
  --allow-apply-patch with --scripted-tool-call previews apply_patch and fails closed without verified durability
`;

const EXEC_HELP = `Usage:
  nexora exec --fake <prompt>
  nexora exec [--workspace <path>] [--cwd <path>] [--state-dir <path>] <path>
  nexora exec --allow-apply-patch --scripted-tool-call <json> [--workspace <path>] [--cwd <path>] [--state-dir <path>]

Runs the fake preview, read-only workspace exec preview, or explicit apply_patch preview.
`;

class CliIdSource {
  readonly #prefix: string;
  #index = 1;

  constructor(prefix: string) {
    this.#prefix = prefix;
  }

  next(): string {
    const value = `${this.#prefix}-${this.#index}`;
    this.#index += 1;
    return value;
  }
}

const fixedClock = { now: () => new Date("2026-01-01T00:00:00.000Z") };

const requestLimits: ModelRequestLimits = {
  maxInputItems: 32,
  maxInputBytes: 16_384,
  inputJson: {
    maxDepth: 12,
    maxArrayItems: 64,
    maxObjectEntries: 64,
    maxStringBytes: 4_096,
    maxNodes: 512,
    maxTotalBytes: 8_192,
  },
  outputJson: {
    maxDepth: 8,
    maxArrayItems: 32,
    maxObjectEntries: 32,
    maxStringBytes: 1_024,
    maxNodes: 256,
    maxTotalBytes: 4_096,
  },
  maxEvents: 100,
  maxEventBytes: 4_096,
  maxResponseBytes: 16_384,
  maxTextBytes: 4_096,
  maxReasoningSummaryBytes: 2_048,
  maxToolCalls: 8,
  maxToolArgumentsBytes: 2_048,
  maxOpaqueStateItems: 4,
  maxOpaqueStateBytes: 4_096,
  maxTotalOpaqueStateBytes: 8_192,
};

export async function runCli(args: readonly string[], io: CliIo, version: string): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    io.stdout.write(HELP_TEXT);
    return 0;
  }

  if (args.includes("--version") || args.includes("-v")) {
    io.stdout.write(`${version}\n`);
    return 0;
  }

  if (args[0] === "exec") {
    if (args.includes("--help") || args.includes("-h")) {
      io.stdout.write(EXEC_HELP);
      return 0;
    }
    if (args[1] === "--fake" && typeof args[2] === "string" && args[2].length > 0) {
      return runFakeExec(args.slice(2).join(" "), io);
    }
    const parsed = parseReadonlyExecArgs(args.slice(1));
    if (!parsed.ok) {
      io.stderr.write(`${parsed.error}\n`);
      return 2;
    }
    return runReadonlyExec(parsed.prompt, parsed, io);
  }

  io.stderr.write(`Unknown argument: ${args[0]}\nRun 'nexora --help' for usage.\n`);
  return 2;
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
    if (arg === "--workspace") {
      const value = args[++index];
      if (!value) return { ok: false, error: "--workspace requires a path" };
      workspaceRoot = value;
    } else if (arg === "--cwd") {
      const value = args[++index];
      if (!value) return { ok: false, error: "--cwd requires a path" };
      cwd = value;
    } else if (arg === "--state-dir") {
      const value = args[++index];
      if (!value) return { ok: false, error: "--state-dir requires a path" };
      stateRoot = value;
    } else if (arg === "--allow-apply-patch") {
      allowApplyPatch = true;
    } else if (arg === "--scripted-tool-call") {
      const value = args[++index];
      if (!value) return { ok: false, error: "--scripted-tool-call requires JSON" };
      const parsed = parseScriptedToolCall(value);
      if (!parsed.ok) return parsed;
      scriptedToolCall = parsed.call;
    } else if (arg.startsWith("--")) {
      return { ok: false, error: `Unknown exec option: ${arg}` };
    } else {
      promptParts.push(arg);
    }
  }
  const prompt = promptParts.join(" ");
  if (scriptedToolCall && !allowApplyPatch) {
    return { ok: false, error: "--scripted-tool-call requires --allow-apply-patch" };
  }
  if (prompt.length === 0 && !scriptedToolCall) {
    return { ok: false, error: "nexora exec requires a path, --fake <prompt>, or --scripted-tool-call JSON" };
  }
  return {
    ok: true,
    prompt: prompt.length > 0 ? prompt : "apply_patch scripted call",
    workspaceRoot: path.resolve(workspaceRoot),
    cwd,
    stateRoot,
    allowApplyPatch,
    scriptedToolCall,
  };
}

function parseScriptedToolCall(value: string): { readonly ok: true; readonly call: ScriptedToolCall } | { readonly ok: false; readonly error: string } {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "--scripted-tool-call must be a JSON object" };
    }
    const call = parsed as { readonly name?: unknown; readonly arguments?: unknown };
    if (call.name !== "apply_patch") {
      return { ok: false, error: "--scripted-tool-call only supports apply_patch" };
    }
    if (!isJsonValue(call.arguments)) {
      return { ok: false, error: "--scripted-tool-call arguments must be JSON" };
    }
    return { ok: true, call: { name: "apply_patch", arguments: call.arguments } };
  } catch (error) {
    return { ok: false, error: `Invalid --scripted-tool-call JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).every(isJsonValue);
  }
  return false;
}

async function runFakeExec(prompt: string, io: CliIo): Promise<number> {
  const runId = process.env.NEXORA_FAKE_THREAD_ID ?? `${process.pid}-${Date.now()}`;
  const thread = threadId(`thread-fake-exec-${runId}`);
  const turn = turnId(`turn-fake-exec-${runId}`);
  const correlation = correlationId(`correlation-fake-exec-${runId}`);
  const registry = new ToolRegistry();
  registry.register(createFakeReadFileTool({ files: { "prompt.txt": prompt } }));
  const router = registry.snapshot();
  const stateRoot = process.env.NEXORA_STATE_DIR ?? path.join(tmpdir(), "nexora-stage2-state");
  ensureStateDirectory(stateRoot);
  pruneThreadDirectories(stateRoot, 16);
  const storage = createProductionThreadStorage({
    threadId: thread,
    stateRoot,
    ownerLabel: `nexora-cli:${process.pid}`,
  });
  const actor = new ThreadActor({
    threadId: thread,
    mailboxCapacity: 64,
    completedResultCapacity: 64,
    journal: storage.journal,
    clock: fixedClock,
    recordIds: new CliIdSource("record"),
    internalCommandIds: new CliIdSource("internal-command"),
    stepSnapshotMaterialSource: createMaterialSource(router, {
      provider: "scripted",
      model: "fake-exec-model",
      cwd: "/fake",
      workspaceRoots: ["/fake"],
    }),
    stepSnapshotLimits: {
      maxTools: 8,
      maxContextItems: 64,
      maxContextFragments: 8,
      maxFragmentBytes: 4_096,
      maxTotalFragmentBytes: 8_192,
      maxParametersBytes: 1_024,
      maxToolSchemaBytes: 4_096,
      maxTotalToolSchemaBytes: 8_192,
      maxEstimatedTokens: 100_000,
      jsonValue: requestLimits.inputJson,
    },
    maxPendingSteerItems: 8,
    maxPendingSteerBytes: 4_096,
    maxSteerItemBytes: 4_096,
  });
  const provider = createFakeExecProvider();
  try {
    await actor.start();
    await submit(actor, "create", { type: "thread.create", configRevision: "config-1" }, correlation);
    await submit(actor, "queue", { type: "turn.queue", turnId: turn }, correlation);
    await submit(
      actor,
      "steer",
      {
        type: "turn.steer",
        turnId: turn,
        item: {
          itemType: "user_message",
          itemId: modelItemId("user-1"),
          threadId: thread,
          turnId: turn,
          text: prompt,
        },
      },
      correlation,
    );
    await submit(actor, "prepare", { type: "turn.changePhase", turnId: turn, from: "queued", to: "preparing" }, correlation);
    await submit(actor, "sampling", { type: "turn.changePhase", turnId: turn, from: "preparing", to: "sampling" }, correlation);
    await actor.startTurnTask(
      turn,
      correlation,
      new AgentTurnRunner({
        threadId: thread,
        actor,
        provider,
        contextManager: new ContextManager({ limits: requestLimits }),
        toolRouter: router,
        ids: {
          samplingStepIds: new CliIdSource("step"),
          commandIds: new CliIdSource("command"),
          modelItemIds: new CliIdSource("model"),
          agentItemIds: new CliIdSource("agent"),
          toolCallIds: new CliIdSource("call"),
        },
        correlationId: correlation,
        maxSamplingSteps: 4,
      }),
    );
    await actor.waitForTurnTask();
    const state = actor.state();
    const denialReason = findToolOutputDenialReason(state?.modelItems ?? []);
    io.stdout.write(
      JSON.stringify({
        protocol: "nexora.public.draft",
        version: 0,
        type: "turn",
        status: state?.turns.at(-1)?.status ?? "unknown",
        threadId: thread,
        turnId: turn,
      }) + "\n",
    );
    await actor.stop();
    if (denialReason) {
      io.stderr.write(`${denialReason}\n`);
      return 1;
    }
    return state?.turns.at(-1)?.status === "completed" ? 0 : 1;
  } catch (error) {
    await actor.stop().catch(() => undefined);
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
}

async function runReadonlyExec(prompt: string, options: ReadonlyExecArgs, io: CliIo): Promise<number> {
  const runId = process.env.NEXORA_FAKE_THREAD_ID ?? `${process.pid}-${Date.now()}`;
  const thread = threadId(`thread-readonly-exec-${runId}`);
  const turn = turnId(`turn-readonly-exec-${runId}`);
  const correlation = correlationId(`correlation-readonly-exec-${runId}`);
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const cwd = options.cwd;
  const registry = new ToolRegistry();
  registry.register(createNodeReadFileTool({ workspaceRoot, cwd }));
  registry.register(createNodeListFilesTool({ workspaceRoot, cwd }));
  registry.register(createNodeSearchTextTool({ workspaceRoot, cwd }));
  if (options.allowApplyPatch) {
    registry.register(createNodeApplyPatchTool({ workspaceRoot, cwd }));
  }
  const router = registry.snapshot();
  const stateRoot = options.stateRoot ?? process.env.NEXORA_STATE_DIR ?? path.join(tmpdir(), "nexora-readonly-state");
  ensureStateDirectory(stateRoot);
  pruneThreadDirectories(stateRoot, 16);
  const storage = createProductionThreadStorage({
    threadId: thread,
    stateRoot,
    ownerLabel: `nexora-cli:${process.pid}`,
  });
  const actor = new ThreadActor({
    threadId: thread,
    mailboxCapacity: 64,
    completedResultCapacity: 64,
    journal: storage.journal,
    clock: fixedClock,
    recordIds: new CliIdSource("record"),
    internalCommandIds: new CliIdSource("internal-command"),
    stepSnapshotMaterialSource: createMaterialSource(router, {
      provider: "scripted",
      model: "readonly-exec-model",
      cwd: path.resolve(workspaceRoot, cwd),
      workspaceRoots: [workspaceRoot],
    }),
    stepSnapshotLimits: {
      maxTools: 8,
      maxContextItems: 64,
      maxContextFragments: 8,
      maxFragmentBytes: 4_096,
      maxTotalFragmentBytes: 8_192,
      maxParametersBytes: 1_024,
      maxToolSchemaBytes: 4_096,
      maxTotalToolSchemaBytes: 8_192,
      maxEstimatedTokens: 100_000,
      jsonValue: requestLimits.inputJson,
    },
    maxPendingSteerItems: 8,
    maxPendingSteerBytes: 4_096,
    maxSteerItemBytes: 4_096,
  });
  const provider = createFakeExecProvider(prompt, options.scriptedToolCall);
  try {
    await actor.start();
    await submit(actor, "create", { type: "thread.create", configRevision: "config-1" }, correlation);
    await submit(actor, "queue", { type: "turn.queue", turnId: turn }, correlation);
    await submit(actor, "steer", {
      type: "turn.steer",
      turnId: turn,
      item: {
        itemType: "user_message",
        itemId: modelItemId("user-1"),
        threadId: thread,
        turnId: turn,
        text: prompt,
      },
    }, correlation);
    await submit(actor, "prepare", { type: "turn.changePhase", turnId: turn, from: "queued", to: "preparing" }, correlation);
    await submit(actor, "sampling", { type: "turn.changePhase", turnId: turn, from: "preparing", to: "sampling" }, correlation);
    await actor.startTurnTask(
      turn,
      correlation,
      new AgentTurnRunner({
        threadId: thread,
        actor,
        provider,
        contextManager: new ContextManager({ limits: requestLimits }),
        toolRouter: router,
        toolPolicy: new PolicyEngine({
          policyRevision: "policy-1",
          permissionProfile: options.allowApplyPatch ? "workspace-write" : "untrusted",
          approvalMode: "on-risk",
        }),
        approvalResolver: createCliApprovalResolver({ allowApplyPatch: options.allowApplyPatch }),
        ...(options.allowApplyPatch ? { sideEffectSafetyGate: createCliApplyPatchSafetyGate(storage.durability) } : {}),
        ids: {
          samplingStepIds: new CliIdSource("step"),
          commandIds: new CliIdSource("command"),
          modelItemIds: new CliIdSource("model"),
          agentItemIds: new CliIdSource("agent"),
          toolCallIds: new CliIdSource("call"),
          approvalIds: new CliIdSource("approval"),
        },
        correlationId: correlation,
        maxSamplingSteps: 4,
      }),
    );
    await actor.waitForTurnTask();
    const state = actor.state();
    const denialReason = findToolOutputDenialReason(state?.modelItems ?? []);
    io.stdout.write(
      JSON.stringify({
        protocol: "nexora.public.draft",
        version: 0,
        type: "turn",
        status: state?.turns.at(-1)?.status ?? "unknown",
        threadId: thread,
        turnId: turn,
      }) + "\n",
    );
    await actor.stop();
    if (denialReason) {
      io.stderr.write(`${denialReason}\n`);
      return 1;
    }
    return state?.turns.at(-1)?.status === "completed" ? 0 : 1;
  } catch (error) {
    await actor.stop().catch(() => undefined);
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
}

function createCliApprovalResolver(options: { readonly allowApplyPatch: boolean }): ApprovalResolver {
  const readonlyTools = new Set(["read_file", "list_files", "search_text"]);
  return {
    async resolve({ intent, decision }) {
      if (decision.risk === "read" && readonlyTools.has(intent.tool.name)) {
        return { status: "approved" };
      }
      if (
        options.allowApplyPatch &&
        intent.tool.name === "apply_patch" &&
        decision.risk === "write" &&
        intent.backend.kind === "file" &&
        intent.backend.revision === "node-file-patch:v2"
      ) {
        return { status: "approved" };
      }
      return { status: "denied", reason: "cli_exec_denied" };
    },
  };
}

function createCliApplyPatchSafetyGate(durability: ProductionDurabilityCapability): SideEffectSafetyGate {
  return new ProductionSideEffectSafetyGate({
    durability,
    allowedWriteTools: ["apply_patch"],
  });
}

function findToolOutputDenialReason(items: readonly unknown[]): string | null {
  for (const item of items) {
    if (typeof item !== "object" || item === null || !("type" in item) || item.type !== "tool_output") {
      continue;
    }
    const status = "status" in item ? item.status : null;
    const output = "output" in item ? item.output : null;
    if (status !== "denied" || typeof output !== "object" || output === null || !("error" in output)) {
      continue;
    }
    const error = output.error;
    if (typeof error === "object" && error !== null && "reasonCode" in error && typeof error.reasonCode === "string") {
      return error.reasonCode;
    }
  }
  return null;
}

function formatCliError(error: unknown): string {
  const messages: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    messages.push(current.message);
    current = current.cause;
  }
  return messages.length > 0 ? messages.join(": ") : String(error);
}

function createMaterialSource(
  router: ReturnType<ToolRegistry["snapshot"]>,
  environment: { readonly provider: string; readonly model: string; readonly cwd: string; readonly workspaceRoots: readonly string[] },
): StepSnapshotMaterialSource {
  return ({ state, stepId }) => ({
    model: {
      provider: environment.provider,
      model: environment.model,
      capabilities: {
        toolCalls: true,
        parallelToolCalls: true,
        reasoningSummaries: true,
        providerOpaqueState: false,
        structuredOutput: false,
      },
      opaqueStateCompatibilityKey: null,
      parameters: {},
      outputSchema: null,
    },
    tools: {
      catalogRevision: router.catalogRevision,
      visibleSpecsHash: router.visibleSpecsHash,
      entries: router.entries,
      visibleSpecs: router.visibleSpecs,
    },
    environment: {
      cwd: environment.cwd,
      workspaceRoots: environment.workspaceRoots,
      platform: process.platform,
      shell: process.env.SHELL ?? "sh",
      gitHead: null,
    },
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
        provider: "scripted",
        model: "fake-exec-model",
        capabilities: {
          toolCalls: true,
          parallelToolCalls: true,
          reasoningSummaries: true,
          providerOpaqueState: false,
          structuredOutput: false,
        },
        opaqueStateCompatibilityKey: null,
      };
    },
    sample(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      callCount += 1;
      const events = callCount === 1 ? firstFakeExecResponse(toolPath, scriptedToolCall) : finalFakeExecResponse(request);
      return {
        async *[Symbol.asyncIterator]() {
          for (const event of events) {
            yield event;
          }
        },
      };
    },
  };
}

function firstFakeExecResponse(toolPath: string, scriptedToolCall: ScriptedToolCall | null): readonly ModelStreamEvent[] {
  const callName = scriptedToolCall?.name ?? "read_file";
  const argumentsJson = JSON.stringify(scriptedToolCall?.arguments ?? { path: toolPath });
  return [
    { type: "response.started", responseId: "response-1", requestId: "request-1" },
    {
      type: "tool_call.started",
      providerItemId: "provider-tool-1",
      providerCallId: "provider-call-1",
      providerOutputIndex: 0,
      name: callName,
    },
    {
      type: "tool_call.done",
      providerItemId: "provider-tool-1",
      providerCallId: "provider-call-1",
      providerOutputIndex: 0,
      name: callName,
      argumentsJson,
    },
    { type: "response.completed", responseId: "response-1" },
  ];
}

function finalFakeExecResponse(request: ModelRequest): readonly ModelStreamEvent[] {
  const output = request.input.find((item) => item.type === "tool_output")?.output;
  const content = readContent(output);
  return [
    { type: "response.started", responseId: "response-2", requestId: "request-2" },
    { type: "output_text.done", providerItemId: "text-1", text: `fake final: ${content}` },
    { type: "response.completed", responseId: "response-2" },
  ];
}

function readContent(output: unknown): string {
  if (typeof output !== "object" || output === null || Array.isArray(output)) {
    return "";
  }
  const content = (output as { readonly content?: unknown }).content;
  return typeof content === "string" ? content : "";
}

async function submit(
  actor: ThreadActor,
  id: string,
  command: ThreadCommand,
  correlation: ReturnType<typeof correlationId>,
): Promise<void> {
  await actor.submit({
    commandId: commandId(id),
    causationId: null,
    correlationId: correlation,
    command,
  });
}
