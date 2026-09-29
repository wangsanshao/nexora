import path from "node:path";
import { tmpdir } from "node:os";

import { createFencedJsonlThreadJournal } from "../adapters/persistence/fenced-thread-journal.js";
import { ensureStateDirectory, pruneThreadDirectories } from "../adapters/persistence/state-directory.js";
import { AgentTurnRunner } from "../application/agent/agent-turn-runner.js";
import { ContextManager } from "../application/agent/context-manager.js";
import { createFakeReadFileTool } from "../application/tools/fake-tools.js";
import { ToolRegistry } from "../application/tools/tool-registry.js";
import type { StepSnapshotMaterialSource } from "../application/actor/step-snapshot-capture.js";
import { ThreadActor } from "../application/actor/thread-actor.js";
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

Options:
  -h, --help      Show help
  -v, --version   Show version

Commands:
  exec --fake     Run the Stage 2 side-effect-free fake exec preview
`;

const EXEC_HELP = `Usage:
  nexora exec --fake <prompt>

Runs only the Stage 2 side-effect-free fake exec preview.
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
    io.stderr.write("nexora exec is only available as: nexora exec --fake <prompt>\n");
    return 2;
  }

  io.stderr.write(`Unknown argument: ${args[0]}\nRun 'nexora --help' for usage.\n`);
  return 2;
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
  const actor = new ThreadActor({
    threadId: thread,
    mailboxCapacity: 64,
    completedResultCapacity: 64,
    journal: createFencedJsonlThreadJournal({
      threadId: thread,
      stateRoot,
      ownerLabel: `nexora-cli:${process.pid}`,
    }),
    clock: fixedClock,
    recordIds: new CliIdSource("record"),
    internalCommandIds: new CliIdSource("internal-command"),
    stepSnapshotMaterialSource: createFakeMaterialSource(router),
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
    return state?.turns.at(-1)?.status === "completed" ? 0 : 1;
  } catch (error) {
    await actor.stop().catch(() => undefined);
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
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

function createFakeMaterialSource(router: ReturnType<ToolRegistry["snapshot"]>): StepSnapshotMaterialSource {
  return ({ state, stepId }) => ({
    model: {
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
      cwd: "/fake",
      workspaceRoots: ["/fake"],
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

function createFakeExecProvider(): ModelProvider {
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
      const events = callCount === 1 ? firstFakeExecResponse() : finalFakeExecResponse(request);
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

function firstFakeExecResponse(): readonly ModelStreamEvent[] {
  return [
    { type: "response.started", responseId: "response-1", requestId: "request-1" },
    {
      type: "tool_call.started",
      providerItemId: "provider-tool-1",
      providerCallId: "provider-call-1",
      providerOutputIndex: 0,
      name: "read_file",
    },
    {
      type: "tool_call.done",
      providerItemId: "provider-tool-1",
      providerCallId: "provider-call-1",
      providerOutputIndex: 0,
      name: "read_file",
      argumentsJson: '{"path":"prompt.txt"}',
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
