import { createHash } from "node:crypto";
import { DeterministicIdSource, FakeClock } from "@nexora-codeworks/testkit";
import type { UserImage } from "../../../src/domain/image-input.js";
import { PNG_IMAGE } from "../../fixtures/image-input-fixture.js";
import { describe, expect, it } from "vitest";

import { OpenAiResponsesModelProvider } from "../../../src/adapters/model/openai-responses-model-provider.js";
import { InMemoryThreadJournal } from "../../../src/adapters/persistence/in-memory-thread-journal.js";
import { AgentTurnRunner } from "../../../src/application/agent/agent-turn-runner.js";
import { ContextManager } from "../../../src/application/agent/context-manager.js";
import { createFakeReadFileTool } from "../../../src/application/tools/fake-tools.js";
import { ToolRegistry, type ToolDefinition } from "../../../src/application/tools/tool-registry.js";
import type { StepSnapshotMaterialSource } from "../../../src/application/actor/step-snapshot-capture.js";
import { ThreadActor, ThreadActorFaultedError } from "../../../src/application/actor/thread-actor.js";
import type { ThreadCommand, ThreadCommandSubmission } from "../../../src/application/actor/thread-command.js";
import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import { hashCanonicalIntent } from "../../../src/domain/canonical-intent.js";
import {
  commandId,
  correlationId,
  modelItemId,
  threadId,
  turnId,
  type ThreadId,
} from "../../../src/domain/model.js";
import { STORED_STEP_SNAPSHOT_LIMITS } from "../../../src/domain/step-snapshot.js";
import type { ModelProvider, ModelRequest, ModelRequestLimits, ModelStreamEvent, ResolvedModel } from "../../../src/ports/model-provider.js";
import { ModelProviderError } from "../../../src/ports/model-provider.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const CORRELATION_ID = correlationId("correlation-1");

const requestLimits: ModelRequestLimits = {
  maxInputItems: 32,
  maxImages: 4,
  maxImageBytes: 524_288,
  maxTotalImageBytes: 1_048_576,
  maxEncodedImageBytes: 1_398_112,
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

function resolvedModel(): ResolvedModel {
  return {
    provider: "scripted",
    model: "scripted-model",
    capabilities: {
      toolCalls: true,
      parallelToolCalls: true,
      reasoningSummaries: true,
      providerOpaqueState: false,
      structuredOutput: false,
      imageInput: false,
    },
    opaqueStateCompatibilityKey: null,
  };
}

function createActor(
  threadIdValue: ThreadId,
  materialSource: StepSnapshotMaterialSource,
  journal = new InMemoryThreadJournal(threadIdValue),
): ThreadActor {
  return new ThreadActor({
    threadId: threadIdValue,
    mailboxCapacity: 64,
    completedResultCapacity: 64,
    journal,
    clock: new FakeClock("2026-01-01T00:00:00.000Z"),
    recordIds: new DeterministicIdSource("record", 1),
    internalCommandIds: new DeterministicIdSource("internal-command", 1),
    stepSnapshotMaterialSource: materialSource,
    stepSnapshotLimits: STORED_STEP_SNAPSHOT_LIMITS,
    maxPendingSteerItems: 8,
    maxPendingSteerBytes: 4_096,
    maxSteerItemBytes: 2_048,
  });
}

class ToolOutputBarrierFailureJournal extends InMemoryThreadJournal {
  override barrier(request: { readonly throughRecordSequence: number }, signal?: AbortSignal) {
    const record = this.readAll(signal).find(({ recordSequence }) => recordSequence === request.throughRecordSequence);
    if (
      record?.payload.type === "modelItem.appended" &&
      record.payload.item.itemType === "tool_output"
    ) {
      throw new Error("tool output barrier failed");
    }
    return super.barrier(request, signal);
  }
}

function submission(id: string, command: ThreadCommand): ThreadCommandSubmission {
  return { commandId: commandId(id), causationId: null, correlationId: CORRELATION_ID, command };
}

function providerFromResponses(responses: readonly (readonly ModelStreamEvent[])[], seenRequests: ModelRequest[]): ModelProvider {
  let index = 0;
  return {
    id: "scripted",
    async resolveModel() {
      return resolvedModel();
    },
    sample(request) {
      seenRequests.push(request);
      const events = responses[index++] ?? [];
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

function materialSourceFor(router: ReturnType<ToolRegistry["snapshot"]>): StepSnapshotMaterialSource {
  return ({ state, stepId }) => ({
    model: {
      provider: "scripted",
      model: "scripted-model",
      capabilities: resolvedModel().capabilities,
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
      cwd: "/workspace",
      workspaceRoots: ["/workspace"],
      platform: "darwin",
      shell: "/bin/zsh",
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

async function prepareTurn(actor: ThreadActor, images?: readonly UserImage[]): Promise<void> {  await actor.submit(submission("create", { type: "thread.create", configRevision: "config-1" }));
  await actor.submit(submission("queue", { type: "turn.queue", turnId: TURN_ID }));
  await actor.submit(
    submission("steer", {
      type: "turn.steer",
      turnId: TURN_ID,
      item: {
        itemType: "user_message",
        itemId: modelItemId("user-1"),
        threadId: THREAD_ID,
        turnId: TURN_ID,
        text: "Read a.txt",
        ...(images ? { images } : {}),
      },
    }),
  );
  await actor.submit(submission("prepare", { type: "turn.changePhase", turnId: TURN_ID, from: "queued", to: "preparing" }));
  await actor.submit(submission("sampling", { type: "turn.changePhase", turnId: TURN_ID, from: "preparing", to: "sampling" }));
}

describe("AgentTurnRunner", () => {
  it("runs a fake model-tool-model loop through ThreadActor", async () => {
    const registry = new ToolRegistry();
    registry.register(createFakeReadFileTool({ files: { "a.txt": "hello" } }));
    const router = registry.snapshot();
    const materialSource: StepSnapshotMaterialSource = ({ state, stepId }) => ({
      model: {
        provider: "scripted",
        model: "scripted-model",
        capabilities: resolvedModel().capabilities,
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
        cwd: "/workspace",
        workspaceRoots: ["/workspace"],
        platform: "darwin",
        shell: "/bin/zsh",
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
    const actor = createActor(THREAD_ID, materialSource);
    const seenRequests: ModelRequest[] = [];
    const provider = providerFromResponses(
      [
        [
          { type: "response.started", responseId: "response-1", requestId: "request-1" },
          {
            type: "tool_call.started",
            providerItemId: "provider-tool-1",
            providerCallId: "provider-call-1",
            providerOutputIndex: 0,
            name: "read_file",
          },
          { type: "tool_call.done", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name: "read_file", argumentsJson: '{"path":"a.txt"}' },
          { type: "response.completed", responseId: "response-1" },
        ],
        [
          { type: "response.started", responseId: "response-2", requestId: "request-2" },
          { type: "output_text.done", providerItemId: "text-1", text: "hello" },
          { type: "response.completed", responseId: "response-2" },
        ],
      ],
      seenRequests,
    );

    await actor.start();
    await prepareTurn(actor);
    await actor.startTurnTask(
      TURN_ID,
      CORRELATION_ID,
      new AgentTurnRunner({
        threadId: THREAD_ID,
        actor,
        provider,
        contextManager: new ContextManager({ limits: requestLimits }),
        toolRouter: router,
        ids: {
          samplingStepIds: new DeterministicIdSource("step", 1),
          commandIds: new DeterministicIdSource("command", 100),
          modelItemIds: new DeterministicIdSource("model", 100),
          agentItemIds: new DeterministicIdSource("agent", 100),
          toolCallIds: new DeterministicIdSource("call", 100),
        },
        correlationId: CORRELATION_ID,
        maxSamplingSteps: 4,
      }),
    );
    await actor.waitForTurnTask();

    const state = actor.state();
    expect(state?.turns[0]?.status).toBe("completed");
    expect(state?.samplingSteps).toHaveLength(2);
    expect(state?.modelItems.map(({ type }) => type)).toEqual([
      "user_message",
      "tool_call",
      "tool_output",
      "assistant_message",
    ]);
    expect(state?.toolExecutions).toHaveLength(1);
    expect(seenRequests[1]?.input.map(({ type }) => type)).toEqual(["user_message", "tool_call", "tool_output"]);
    expect(hashCanonicalJson({ content: "hello" })).toBe(
      state?.modelItems.find((item) => item.type === "tool_output")?.outputHash,
    );
    await actor.stop();
  });

  it("faults without retrying or sampling again when tool output durable ack fails", async () => {
    const registry = new ToolRegistry();
    const readTool = createFakeReadFileTool({ files: { "a.txt": "hello" } });
    let handlerStarted = 0;
    const wrappedReadTool: ToolDefinition<{ readonly path: string }> = {
      ...readTool,
      async execute(input, context) {
        handlerStarted += 1;
        return readTool.execute(input, context);
      },
    };
    registry.register(wrappedReadTool);
    const router = registry.snapshot();
    const materialSource: StepSnapshotMaterialSource = ({ state, stepId }) => ({
      model: {
        provider: "scripted",
        model: "scripted-model",
        capabilities: resolvedModel().capabilities,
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
        cwd: "/workspace",
        workspaceRoots: ["/workspace"],
        platform: "darwin",
        shell: "/bin/zsh",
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
    const actor = createActor(THREAD_ID, materialSource, new ToolOutputBarrierFailureJournal(THREAD_ID));
    const seenRequests: ModelRequest[] = [];
    const provider = providerFromResponses(
      [
        [
          { type: "response.started", responseId: "response-1", requestId: "request-1" },
          {
            type: "tool_call.started",
            providerItemId: "provider-tool-1",
            providerCallId: "provider-call-1",
            providerOutputIndex: 0,
            name: "read_file",
          },
          { type: "tool_call.done", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name: "read_file", argumentsJson: '{"path":"a.txt"}' },
          { type: "response.completed", responseId: "response-1" },
        ],
        [
          { type: "response.started", responseId: "response-2", requestId: "request-2" },
          { type: "output_text.done", providerItemId: "text-1", text: "should not sample" },
          { type: "response.completed", responseId: "response-2" },
        ],
      ],
      seenRequests,
    );

    await actor.start();
    await prepareTurn(actor);
    await actor.startTurnTask(
      TURN_ID,
      CORRELATION_ID,
      new AgentTurnRunner({
        threadId: THREAD_ID,
        actor,
        provider,
        contextManager: new ContextManager({ limits: requestLimits }),
        toolRouter: router,
        ids: {
          samplingStepIds: new DeterministicIdSource("step", 1),
          commandIds: new DeterministicIdSource("command", 100),
          modelItemIds: new DeterministicIdSource("model", 100),
          agentItemIds: new DeterministicIdSource("agent", 100),
          toolCallIds: new DeterministicIdSource("call", 100),
        },
        correlationId: CORRELATION_ID,
        maxSamplingSteps: 4,
      }),
    );
    await actor.waitForTurnTask();

    expect(handlerStarted).toBe(1);
    expect(seenRequests).toHaveLength(1);
    expect(actor.runtimeState).toBe("faulted");
    await expect(actor.submit(submission("after-fault", { type: "thread.archive" }))).rejects.toBeInstanceOf(
      ThreadActorFaultedError,
    );
  });

  it("passes custom side-effect safety gates into tool scheduling", async () => {
    for (const [allowWrite, expectedHandlerStarted] of [[false, 0], [true, 1]] as const) {
      const registry = new ToolRegistry();
      const baseTool = createFakeReadFileTool({ files: { "a.txt": "hello" } });
      let handlerStarted = 0;
      const writeTool: ToolDefinition<{ readonly path: string }> = {
        ...baseTool,
        sideEffect: "write",
        async execute(input, context) {
          handlerStarted += 1;
          return baseTool.execute(input, context);
        },
      };
      registry.register(writeTool);
      const router = registry.snapshot();
      const materialSource: StepSnapshotMaterialSource = ({ state, stepId }) => ({
        model: {
          provider: "scripted",
          model: "scripted-model",
          capabilities: resolvedModel().capabilities,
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
          cwd: "/workspace",
          workspaceRoots: ["/workspace"],
          platform: "darwin",
          shell: "/bin/zsh",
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
      const actor = createActor(THREAD_ID, materialSource);
      const provider = providerFromResponses(
        [
          [
            { type: "response.started", responseId: "response-1", requestId: "request-1" },
            { type: "tool_call.started", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name: "read_file" },
            { type: "tool_call.done", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name: "read_file", argumentsJson: '{"path":"a.txt"}' },
            { type: "response.completed", responseId: "response-1" },
          ],
          [
            { type: "response.started", responseId: "response-2", requestId: "request-2" },
            { type: "output_text.done", providerItemId: "text-1", text: "done" },
            { type: "response.completed", responseId: "response-2" },
          ],
        ],
        [],
      );

      await actor.start();
      await prepareTurn(actor);
      await actor.startTurnTask(
        TURN_ID,
        CORRELATION_ID,
        new AgentTurnRunner({
          threadId: THREAD_ID,
          actor,
          provider,
          contextManager: new ContextManager({ limits: requestLimits }),
          toolRouter: router,
          toolPolicy: {
            evaluate(input) {
              return {
                outcome: "allow",
                approval: "none",
                intentHash: hashCanonicalIntent(input.intent),
                policyRevision: input.intent.policyRevision,
                permissionProfile: "workspace-write",
                approvalMode: "never",
                risk: "write",
                reasonCode: "test_allow_write",
              };
            },
          },
          ...(allowWrite ? { sideEffectSafetyGate: { decide: () => ({ outcome: "allow" as const }) } } : {}),
          ids: {
            samplingStepIds: new DeterministicIdSource(`gate-step-${allowWrite}`, 1),
            commandIds: new DeterministicIdSource(`gate-command-${allowWrite}`, 100),
            modelItemIds: new DeterministicIdSource(`gate-model-${allowWrite}`, 100),
            agentItemIds: new DeterministicIdSource(`gate-agent-${allowWrite}`, 100),
            toolCallIds: new DeterministicIdSource(`gate-call-${allowWrite}`, 100),
          },
          correlationId: CORRELATION_ID,
          maxSamplingSteps: 4,
        }),
      );
      await actor.waitForTurnTask();

      expect(handlerStarted).toBe(expectedHandlerStarted);
      expect(actor.state()?.turns[0]?.status).toBe("completed");
      await actor.stop();
    }
  });

  it("runs the model-tool-model loop with the OpenAI Responses fixture adapter", async () => {
    const registry = new ToolRegistry();
    registry.register(createFakeReadFileTool({ files: { "a.txt": "hello from openai" } }));
    const router = registry.snapshot();
    const materialSource: StepSnapshotMaterialSource = ({ state, stepId }) => ({
      model: {
        provider: "openai",
        model: "gpt-test",
        capabilities: resolvedModel().capabilities,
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
        cwd: "/workspace",
        workspaceRoots: ["/workspace"],
        platform: "darwin",
        shell: "/bin/zsh",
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
    const actor = createActor(THREAD_ID, materialSource);
    let requestCount = 0;
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      capabilities: { providerOpaqueState: false },
      client: {
        async stream() {
          requestCount += 1;
          const events =
            requestCount === 1
              ? [
                  { type: "response.created", response: { id: "response-1" } },
                  {
                    type: "response.output_item.added",
                    output_index: 0,
                    item: {
                      type: "function_call",
                      id: "provider-tool-1",
                      call_id: "provider-call-1",
                      name: "read_file",
                      arguments: "",
                    },
                  },
                  {
                    type: "response.function_call_arguments.delta",
                    item_id: "provider-tool-1",
                    delta: '{"path":"a.txt"}',
                  },
                  {
                    type: "response.output_item.done",
                    output_index: 0,
                    item: {
                      type: "function_call",
                      id: "provider-tool-1",
                      call_id: "provider-call-1",
                      name: "read_file",
                      arguments: '{"path":"a.txt"}',
                    },
                  },
                  { type: "response.completed", response: { id: "response-1", status: "completed" } },
                ]
              : [
                  { type: "response.created", response: { id: "response-2" } },
                  { type: "response.output_text.done", item_id: "text-1", text: "final from openai" },
                  { type: "response.completed", response: { id: "response-2", status: "completed" } },
                ];
          return {
            status: 200,
            requestId: null,
            retryAfterMs: null,
            events: (async function* () {
              yield* events;
            })(),
          };
        },
      },
    });

    await actor.start();
    await prepareTurn(actor);
    await actor.startTurnTask(
      TURN_ID,
      CORRELATION_ID,
      new AgentTurnRunner({
        threadId: THREAD_ID,
        actor,
        provider,
        contextManager: new ContextManager({ limits: requestLimits }),
        toolRouter: router,
        ids: {
          samplingStepIds: new DeterministicIdSource("openai-step", 1),
          commandIds: new DeterministicIdSource("openai-command", 100),
          modelItemIds: new DeterministicIdSource("openai-model", 100),
          agentItemIds: new DeterministicIdSource("openai-agent", 100),
          toolCallIds: new DeterministicIdSource("openai-call", 100),
        },
        correlationId: CORRELATION_ID,
        maxSamplingSteps: 4,
      }),
    );
    await actor.waitForTurnTask();

    const state = actor.state();
    expect(state?.turns[0]?.status).toBe("completed");
    expect(state?.toolExecutions).toHaveLength(1);
    expect(state?.agentItems.findLast((item) => item.type === "agentMessage")?.text).toBe(
      "final from openai",
    );
    await actor.stop();
  });

  it("prepares image artifacts once and reuses the same immutable request across retries", async () => {
    const router = new ToolRegistry().snapshot();
    const material = materialSourceFor(router);
    const actor = createActor(THREAD_ID, (input) => {
      const source = material(input);
      return { ...source, model: { ...source.model, capabilities: { ...source.model.capabilities, imageInput: true } } };
    });
    const hex = createHash("sha256").update(PNG_IMAGE).digest("hex");
    const hash = `sha256:${hex}` as const;
    const image: UserImage = { mediaType: "image/png", width: 1, height: 1, detail: "low", artifact: { schemaVersion: 1, artifactId: hash, threadId: THREAD_ID, hash, sizeBytes: PNG_IMAGE.length, relativePath: `threads/thread-1/artifacts/sha256/${hex.slice(0, 2)}/${hex}.bin` } };
    const requests: ModelRequest[] = [];
    let reads = 0;
    const provider: ModelProvider = {
      id: "scripted", async resolveModel() { return resolvedModel(); },
      sample(request) {
        requests.push(request);
        const attempt = requests.length;
        return { async *[Symbol.asyncIterator]() {
          if (attempt === 1) throw new ModelProviderError("retry", { kind: "http", status: 429, retryable: true, requestId: null, retryAfterMs: 0 });
          yield { type: "response.started", responseId: "response", requestId: null } satisfies ModelStreamEvent;
          yield { type: "output_text.done", providerItemId: "answer", text: "done" } satisfies ModelStreamEvent;
          yield { type: "response.completed", responseId: "response" } satisfies ModelStreamEvent;
        } };
      },
    };
    await actor.start();
    await prepareTurn(actor, [image]);
    await actor.startTurnTask(TURN_ID, CORRELATION_ID, new AgentTurnRunner({
      threadId: THREAD_ID, actor, provider, toolRouter: router,
      contextManager: new ContextManager({ limits: requestLimits, threadId: THREAD_ID, artifactStore: { read: () => { reads += 1; if (reads > 1) throw new Error("reread"); return PNG_IMAGE; } } }),
      ids: { samplingStepIds: new DeterministicIdSource("step", 1), commandIds: new DeterministicIdSource("command", 100), modelItemIds: new DeterministicIdSource("model", 100), agentItemIds: new DeterministicIdSource("agent", 100), toolCallIds: new DeterministicIdSource("call", 100) },
      correlationId: CORRELATION_ID, maxSamplingSteps: 1, retryPolicy: { baseDelayMs: 0, jitterRatio: 0 },
    }));
    await actor.waitForTurnTask();
    expect(actor.state()?.turns[0]?.terminalFailure).toBe(null);
    expect(actor.state()?.turns[0]?.status).toBe("completed");
    expect(reads).toBe(1);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toBe(requests[1]);
    expect(Object.isFrozen(requests[0]!.input[0])).toBe(true);
    expect(JSON.stringify(requests[0]!.input)).toContain(PNG_IMAGE.toString("base64"));
    await actor.stop();
  });

  it("retries a rejected request without duplicating items or tool runs", async () => {
    const registry = new ToolRegistry();
    registry.register(createFakeReadFileTool({ files: { "a.txt": "hello" } }));
    const router = registry.snapshot();
    const actor = createActor(THREAD_ID, materialSourceFor(router));
    let attempts = 0;
    const provider: ModelProvider = {
      id: "scripted",
      async resolveModel() {
        return resolvedModel();
      },
      sample() {
        attempts += 1;
        const attempt = attempts;
        return {
          async *[Symbol.asyncIterator]() {
            if (attempt === 1) {
              throw new ModelProviderError("rate limited", {
                kind: "http",
                status: 429,
                retryable: true,
                requestId: "req-1",
                retryAfterMs: 0,
              });
            }
            if (attempt === 2) {
              yield { type: "response.started", responseId: "response-1", requestId: "req-1" } satisfies ModelStreamEvent;
              yield {
                type: "tool_call.started",
                providerItemId: "provider-tool-1",
                providerCallId: "provider-call-1",
                providerOutputIndex: 0,
                name: "read_file",
              } satisfies ModelStreamEvent;
              yield {
                type: "tool_call.done",
                providerItemId: "provider-tool-1",
                providerCallId: "provider-call-1",
                providerOutputIndex: 0,
                name: "read_file",
                argumentsJson: '{"path":"a.txt"}',
              } satisfies ModelStreamEvent;
              yield { type: "response.completed", responseId: "response-1" } satisfies ModelStreamEvent;
              return;
            }
            yield { type: "response.started", responseId: "response-2", requestId: "req-2" } satisfies ModelStreamEvent;
            yield { type: "output_text.done", providerItemId: "text-1", text: "read it" } satisfies ModelStreamEvent;
            yield { type: "response.completed", responseId: "response-2" } satisfies ModelStreamEvent;
          },
        };
      },
    };

    await actor.start();
    await prepareTurn(actor);
    await actor.startTurnTask(
      TURN_ID,
      CORRELATION_ID,
      new AgentTurnRunner({
        threadId: THREAD_ID,
        actor,
        provider,
        contextManager: new ContextManager({ limits: requestLimits }),
        toolRouter: router,
        ids: {
          samplingStepIds: new DeterministicIdSource("step", 1),
          commandIds: new DeterministicIdSource("command", 100),
          modelItemIds: new DeterministicIdSource("model", 100),
          agentItemIds: new DeterministicIdSource("agent", 100),
          toolCallIds: new DeterministicIdSource("call", 100),
        },
        correlationId: CORRELATION_ID,
        maxSamplingSteps: 4,
        retryPolicy: { baseDelayMs: 0, jitterRatio: 0 },
      }),
    );
    await actor.waitForTurnTask();

    const state = actor.state();
    expect(attempts).toBe(3);
    expect(state?.turns[0]?.status).toBe("completed");
    expect(state?.toolExecutions).toHaveLength(1);
    expect(state?.modelItems.filter((item) => item.type === "tool_call")).toHaveLength(1);
    expect(state?.modelItems.filter((item) => item.type === "tool_output")).toHaveLength(1);
    await actor.stop();
  });

  it("does not retry once the model started answering", async () => {
    const registry = new ToolRegistry();
    registry.register(createFakeReadFileTool({ files: { "a.txt": "hello" } }));
    const router = registry.snapshot();
    const actor = createActor(THREAD_ID, materialSourceFor(router));
    let attempts = 0;
    const provider: ModelProvider = {
      id: "scripted",
      async resolveModel() {
        return resolvedModel();
      },
      sample() {
        attempts += 1;
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "response.started", responseId: "response-1", requestId: "req-1" } satisfies ModelStreamEvent;
            yield { type: "output_text.delta", providerItemId: "text-1", delta: "par" } satisfies ModelStreamEvent;
            throw new ModelProviderError("rate limited", {
              kind: "http",
              status: 429,
              retryable: true,
              requestId: "req-1",
              retryAfterMs: 0,
            });
          },
        };
      },
    };

    await actor.start();
    await prepareTurn(actor);
    await actor.startTurnTask(
      TURN_ID,
      CORRELATION_ID,
      new AgentTurnRunner({
        threadId: THREAD_ID,
        actor,
        provider,
        contextManager: new ContextManager({ limits: requestLimits }),
        toolRouter: router,
        ids: {
          samplingStepIds: new DeterministicIdSource("step", 1),
          commandIds: new DeterministicIdSource("command", 100),
          modelItemIds: new DeterministicIdSource("model", 100),
          agentItemIds: new DeterministicIdSource("agent", 100),
          toolCallIds: new DeterministicIdSource("call", 100),
        },
        correlationId: CORRELATION_ID,
        maxSamplingSteps: 4,
        retryPolicy: { baseDelayMs: 0, jitterRatio: 0 },
      }),
    );
    await actor.waitForTurnTask();

    const state = actor.state();
    expect(attempts).toBe(1);
    expect(state?.turns[0]?.status).toBe("failed");
    expect(state?.turns[0]?.terminalFailure?.code).toBe("model_http");
    expect(state?.toolExecutions).toHaveLength(0);
    expect(state?.modelItems.some((item) => item.type === "assistant_message")).toBe(false);
    await actor.stop();
  });

  it("stops at the configured limit and fails with max_sampling_steps_exceeded", async () => {
    const registry = new ToolRegistry();
    registry.register(createFakeReadFileTool({ files: { "a.txt": "hello" } }));
    const router = registry.snapshot();
    const actor = createActor(THREAD_ID, materialSourceFor(router));
    // Every response asks for another tool call, so the loop never finishes on its own.
    const provider: ModelProvider = {
      id: "scripted",
      async resolveModel() {
        return resolvedModel();
      },
      sample() {
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "response.started", responseId: "response-1", requestId: "req-1" } satisfies ModelStreamEvent;
            yield { type: "tool_call.started", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name: "read_file" } satisfies ModelStreamEvent;
            yield { type: "tool_call.done", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name: "read_file", argumentsJson: '{"path":"a.txt"}' } satisfies ModelStreamEvent;
            yield { type: "response.completed", responseId: "response-1" } satisfies ModelStreamEvent;
          },
        };
      },
    };

    await actor.start();
    await prepareTurn(actor);
    await actor.startTurnTask(
      TURN_ID,
      CORRELATION_ID,
      new AgentTurnRunner({
        threadId: THREAD_ID,
        actor,
        provider,
        contextManager: new ContextManager({ limits: requestLimits }),
        toolRouter: router,
        ids: {
          samplingStepIds: new DeterministicIdSource("step", 1),
          commandIds: new DeterministicIdSource("command", 100),
          modelItemIds: new DeterministicIdSource("model", 100),
          agentItemIds: new DeterministicIdSource("agent", 100),
          toolCallIds: new DeterministicIdSource("call", 100),
        },
        correlationId: CORRELATION_ID,
        maxSamplingSteps: 3,
      }),
    );
    await actor.waitForTurnTask();

    const state = actor.state();
    expect(state?.turns[0]?.status).toBe("failed");
    expect(state?.turns[0]?.terminalFailure).toEqual({
      code: "max_sampling_steps_exceeded",
      message: "Model-tool loop exceeded max sampling steps (exceeded 3 sampling steps)",
    });
    // The loop stops at the limit: exactly three sampling steps and three tool runs.
    expect(state?.samplingSteps).toHaveLength(3);
    expect(state?.toolExecutions).toHaveLength(3);
    await actor.stop();
  });
});
