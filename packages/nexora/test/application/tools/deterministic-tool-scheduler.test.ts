import { DeterministicIdSource } from "@nexora-codeworks/testkit";
import { describe, expect, it } from "vitest";

import { ApprovalBroker } from "../../../src/application/tools/approval-broker.js";
import { DeterministicToolScheduler, type ApprovalResolver, type ToolPolicy } from "../../../src/application/tools/deterministic-tool-scheduler.js";
import { createFakeReadFileTool } from "../../../src/application/tools/fake-tools.js";
import { ProductionSideEffectSafetyGate } from "../../../src/application/tools/side-effect-safety-gate.js";
import { ToolRegistry, type ToolDefinition } from "../../../src/application/tools/tool-registry.js";
import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import { hashCanonicalIntent, type CanonicalIntentV1 } from "../../../src/domain/canonical-intent.js";
import { approvalId, correlationId, samplingStepId, threadId, toolCallId, turnId } from "../../../src/domain/model.js";
import type { CommittedCommandResult } from "../../../src/application/actor/thread-actor.js";
import type { ThreadCommandSubmission } from "../../../src/application/actor/thread-command.js";
import type { NormalizedToolCall } from "../../../src/application/agent/model-response-normalizer.js";
import type { PolicyDecision } from "../../../src/domain/policy.js";
import { createValidatedStepSnapshot } from "../../fixtures/step-snapshot-fixture.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const CORRELATION_ID = correlationId("correlation-1");

class RecordingSink {
  readonly submissions: ThreadCommandSubmission[] = [];
  handlerStarted = 0;
  failOnSubmissionType: string | null = null;

  async submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult> {
    if (submission.command.type === this.failOnSubmissionType) {
      throw new Error("append failed");
    }
    this.submissions.push(submission);
    return committedResult(submission, this.submissions.length);
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

class ControlledAckSink {
  readonly submissions: ThreadCommandSubmission[] = [];
  readonly pendingAcks: { readonly ack: Deferred<CommittedCommandResult>; readonly sequence: number }[] = [];

  submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult> {
    const ack = deferred<CommittedCommandResult>();
    const sequence = this.submissions.push(submission);
    this.pendingAcks.push({ ack, sequence });
    return ack.promise;
  }

  resolveNext(): void {
    const pending = this.pendingAcks.shift();
    if (!pending) {
      throw new Error("No pending ack");
    }
    pending.ack.resolve(committedResult(this.submissions[pending.sequence - 1]!, pending.sequence));
  }

  rejectNext(reason: unknown): void {
    const pending = this.pendingAcks.shift();
    if (!pending) {
      throw new Error("No pending ack");
    }
    pending.ack.reject(reason);
  }
}

function committedResult(submission: ThreadCommandSubmission, sequence: number): CommittedCommandResult {
  return {
    status: "committed",
    commandId: submission.commandId,
    recordId: `record-${sequence}` as CommittedCommandResult["recordId"],
    recordSequence: sequence,
    activitySequence: sequence,
  };
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function waitForMicrotasks(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (condition()) {
      return;
    }
    await flushAsync();
  }
  expect(condition()).toBe(true);
}

function call(index: number, name = "read_file"): NormalizedToolCall {
  const path = `${index}.txt`;
  return {
    callId: toolCallId(`call-${index}`),
    itemId: `tool-call-${index}` as NormalizedToolCall["itemId"],
    stepId: STEP_ID,
    callIndex: index,
    name,
    argumentsJson: JSON.stringify({ path }),
    argumentsHash: hashCanonicalJson({ path }),
    providerItemId: `provider-item-${index}`,
    providerCallId: `provider-call-${index}`,
    providerOutputIndex: index,
  };
}

function scheduler(sink: { submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult> }, tools: readonly ToolDefinition[]) {
  const registry = new ToolRegistry();
  for (const tool of tools) {
    registry.register(tool);
  }
  return new DeterministicToolScheduler({
    actor: sink,
    router: registry.snapshot(),
    ids: {
      commandIds: new DeterministicIdSource("command", 1),
      modelItemIds: new DeterministicIdSource("model", 1),
    },
  });
}

function executeInput(calls: readonly NormalizedToolCall[]) {
  return {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    calls,
    snapshot: createValidatedStepSnapshot({ stepId: STEP_ID }),
    correlationId: CORRELATION_ID,
    signal: new AbortController().signal,
  };
}

describe("DeterministicToolScheduler", () => {
  it("commits executionStarted before handler and commits outputs in callIndex order", async () => {
    const sink = new RecordingSink();
    const tool = createFakeReadFileTool({ files: { "0.txt": "zero", "1.txt": "one" } });
    const observed: string[] = [];
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...tool,
      async execute(input, context) {
        observed.push(sink.submissions.at(-1)?.command.type ?? "none");
        return tool.execute(input, context);
      },
    };

    await scheduler(sink, [wrapped]).executeToolCalls(executeInput([call(1), call(0)]));

    expect(observed).toEqual(["toolExecution.start", "toolExecution.start"]);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "toolExecution.start",
      "toolExecution.start",
      "modelItem.append",
      "modelItem.append",
    ]);
    expect(
      sink.submissions
        .filter(({ command }) => command.type === "modelItem.append")
        .map(({ command }) =>
          command.type === "modelItem.append" && command.item.itemType === "tool_output"
            ? command.item.callIndex
            : -1,
        ),
    ).toEqual([0, 1]);
  });

  it("waits for executionStarted durable ack before starting a handler", async () => {
    const sink = new ControlledAckSink();
    let handlerStarted = 0;
    const tool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...tool,
      async execute(input, context) {
        handlerStarted += 1;
        return tool.execute(input, context);
      },
    };

    const run = scheduler(sink, [wrapped]).executeToolCalls(executeInput([call(0)]));
    await waitForMicrotasks(() => sink.submissions.length === 1);

    expect(sink.submissions.map(({ command }) => command.type)).toEqual(["toolExecution.start"]);
    expect(handlerStarted).toBe(0);

    sink.resolveNext();
    await waitForMicrotasks(() => sink.submissions.length === 2);

    expect(handlerStarted).toBe(1);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "toolExecution.start",
      "modelItem.append",
    ]);

    sink.resolveNext();
    await expect(run).resolves.toEqual({ type: "completed" });
  });

  it("waits for every parallel batch executionStarted ack before starting handlers", async () => {
    const sink = new ControlledAckSink();
    const handlerCalls: number[] = [];
    const tool = createFakeReadFileTool({ files: { "0.txt": "zero", "1.txt": "one" } });
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...tool,
      async execute(input, context) {
        handlerCalls.push(Number(input.path.slice(0, 1)));
        return tool.execute(input, context);
      },
    };

    const run = scheduler(sink, [wrapped]).executeToolCalls(executeInput([call(0), call(1)]));
    await waitForMicrotasks(() => sink.submissions.length === 1);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual(["toolExecution.start"]);

    sink.resolveNext();
    await flushAsync();
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "toolExecution.start",
      "toolExecution.start",
    ]);
    expect(handlerCalls).toEqual([]);

    sink.resolveNext();
    await waitForMicrotasks(() => handlerCalls.length === 2 && sink.submissions.length === 3);
    expect(handlerCalls.sort()).toEqual([0, 1]);

    sink.resolveNext();
    await waitForMicrotasks(() => sink.submissions.length === 4);
    sink.resolveNext();
    await expect(run).resolves.toEqual({ type: "completed" });
  });

  it("waits for terminal output durable ack before entering the next batch", async () => {
    const sink = new ControlledAckSink();
    const firstTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const secondToolBase = createFakeReadFileTool({ files: { "1.txt": "one" } });
    let secondHandlerStarted = 0;
    const secondTool: ToolDefinition<{ readonly path: string }> = {
      ...secondToolBase,
      name: "exclusive_read",
      concurrency: "exclusive",
      async execute(input, context) {
        secondHandlerStarted += 1;
        return secondToolBase.execute(input, context);
      },
    };

    const run = scheduler(sink, [firstTool, secondTool]).executeToolCalls(
      executeInput([call(0), call(1, "exclusive_read")]),
    );

    await waitForMicrotasks(() => sink.submissions.length === 1);
    sink.resolveNext();
    await waitForMicrotasks(() => sink.submissions.length === 2);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "toolExecution.start",
      "modelItem.append",
    ]);
    expect(secondHandlerStarted).toBe(0);

    sink.resolveNext();
    await waitForMicrotasks(() => sink.submissions.length === 3);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "toolExecution.start",
      "modelItem.append",
      "toolExecution.start",
    ]);
    expect(secondHandlerStarted).toBe(0);

    sink.resolveNext();
    await waitForMicrotasks(() => secondHandlerStarted === 1 && sink.submissions.length === 4);
    expect(secondHandlerStarted).toBe(1);

    sink.resolveNext();
    await expect(run).resolves.toEqual({ type: "completed" });
  });

  it("does not retry, compensate, or enter later batches when terminal output durable ack fails", async () => {
    const sink = new ControlledAckSink();
    const firstToolBase = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const secondToolBase = createFakeReadFileTool({ files: { "1.txt": "one" } });
    let firstHandlerStarted = 0;
    let secondHandlerStarted = 0;
    const firstTool: ToolDefinition<{ readonly path: string }> = {
      ...firstToolBase,
      async execute(input, context) {
        firstHandlerStarted += 1;
        return firstToolBase.execute(input, context);
      },
    };
    const secondTool: ToolDefinition<{ readonly path: string }> = {
      ...secondToolBase,
      name: "exclusive_read",
      concurrency: "exclusive",
      async execute(input, context) {
        secondHandlerStarted += 1;
        return secondToolBase.execute(input, context);
      },
    };

    const run = scheduler(sink, [firstTool, secondTool]).executeToolCalls(
      executeInput([call(0), call(1, "exclusive_read")]),
    );

    await waitForMicrotasks(() => sink.submissions.length === 1);
    sink.resolveNext();
    await waitForMicrotasks(() => sink.submissions.length === 2);
    expect(firstHandlerStarted).toBe(1);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "toolExecution.start",
      "modelItem.append",
    ]);

    sink.rejectNext(new Error("output barrier failed"));
    await expect(run).rejects.toThrow("output barrier failed");

    expect(firstHandlerStarted).toBe(1);
    expect(secondHandlerStarted).toBe(0);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "toolExecution.start",
      "modelItem.append",
    ]);
  });

  it("fails closed for side-effectful tools when policy is missing", async () => {
    const sink = new RecordingSink();
    let handlerStarted = 0;
    const baseTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const writeTool: ToolDefinition<{ readonly path: string }> = {
      ...baseTool,
      sideEffect: "write",
      async execute(input, context) {
        handlerStarted += 1;
        return baseTool.execute(input, context);
      },
    };

    await scheduler(sink, [writeTool]).executeToolCalls(executeInput([call(0)]));

    expect(handlerStarted).toBe(0);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual(["modelItem.append"]);
    expect(sink.submissions[0]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "denied" },
    });
  });

  it("executes approved write tools only when a custom safety gate allows them", async () => {
    const sink = new RecordingSink();
    let handlerStarted = 0;
    const baseTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const writeTool: ToolDefinition<{ readonly path: string }> = {
      ...baseTool,
      sideEffect: "write",
      async execute(input, context) {
        handlerStarted += 1;
        return baseTool.execute(input, context);
      },
    };
    const registry = new ToolRegistry();
    registry.register(writeTool);
    const policy: ToolPolicy = {
      evaluate(input): PolicyDecision {
        return {
          outcome: "needs_approval",
          approval: "required",
          intentHash: hashCanonicalIntent(input.intent),
          policyRevision: input.intent.policyRevision,
          permissionProfile: "workspace-write",
          approvalMode: "on-risk",
          risk: "write",
          requiredProfile: "workspace-write",
          reasonCode: "approval_required",
        };
      },
    };

    await new DeterministicToolScheduler({
      actor: sink,
      router: registry.snapshot(),
      policy,
      approvalResolver: { async resolve() { return { status: "approved" }; } },
      approvalIds: new DeterministicIdSource("approval", 1),
      sideEffectSafetyGate: { decide: () => ({ outcome: "allow" }) },
      ids: {
        commandIds: new DeterministicIdSource("command", 1),
        modelItemIds: new DeterministicIdSource("model", 1),
      },
    }).executeToolCalls(executeInput([call(0)]));

    expect(handlerStarted).toBe(1);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "approval.request",
      "approval.resolve",
      "toolExecution.start",
      "modelItem.append",
    ]);
  });

  it("denies approved process tools with the production safety gate", async () => {
    const sink = new RecordingSink();
    let handlerStarted = 0;
    const baseTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const processTool: ToolDefinition<{ readonly path: string }> = {
      ...baseTool,
      sideEffect: "process",
      async execute(input, context) {
        handlerStarted += 1;
        return baseTool.execute(input, context);
      },
    };
    const registry = new ToolRegistry();
    registry.register(processTool);
    const policy: ToolPolicy = {
      evaluate(input): PolicyDecision {
        return {
          outcome: "needs_approval",
          approval: "required",
          intentHash: hashCanonicalIntent(input.intent),
          policyRevision: input.intent.policyRevision,
          permissionProfile: "dangerous-host-access",
          approvalMode: "on-risk",
          risk: "dangerous-host-access",
          requiredProfile: "dangerous-host-access",
          reasonCode: "approval_required",
        };
      },
    };

    await new DeterministicToolScheduler({
      actor: sink,
      router: registry.snapshot(),
      policy,
      approvalResolver: { async resolve() { return { status: "approved" }; } },
      approvalIds: new DeterministicIdSource("approval", 1),
      sideEffectSafetyGate: new ProductionSideEffectSafetyGate({ durability: { verified: false } }),
      ids: {
        commandIds: new DeterministicIdSource("command", 1),
        modelItemIds: new DeterministicIdSource("model", 1),
      },
    }).executeToolCalls(executeInput([call(0)]));

    expect(handlerStarted).toBe(0);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "approval.request",
      "approval.resolve",
      "modelItem.append",
    ]);
    expect(sink.submissions[2]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "denied", output: { error: { reasonCode: "production_durability_unverified" } } },
    });
  });

  it("denies approved write tools when production durability is unverified", async () => {
    const sink = new RecordingSink();
    let handlerStarted = 0;
    const baseTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const writeTool: ToolDefinition<{ readonly path: string }> = {
      ...baseTool,
      sideEffect: "write",
      async execute(input, context) {
        handlerStarted += 1;
        return baseTool.execute(input, context);
      },
    };
    const registry = new ToolRegistry();
    registry.register(writeTool);
    const policy: ToolPolicy = {
      evaluate(input): PolicyDecision {
        return {
          outcome: "needs_approval",
          approval: "required",
          intentHash: hashCanonicalIntent(input.intent),
          policyRevision: input.intent.policyRevision,
          permissionProfile: "workspace-write",
          approvalMode: "on-risk",
          risk: "write",
          requiredProfile: "workspace-write",
          reasonCode: "approval_required",
        };
      },
    };

    await new DeterministicToolScheduler({
      actor: sink,
      router: registry.snapshot(),
      policy,
      approvalResolver: { async resolve() { return { status: "approved" }; } },
      approvalIds: new DeterministicIdSource("approval", 1),
      sideEffectSafetyGate: new ProductionSideEffectSafetyGate({
        durability: { verified: false, reasonCode: "production_durability_unverified" },
        allowedWriteTools: ["read_file"],
      }),
      ids: {
        commandIds: new DeterministicIdSource("command", 1),
        modelItemIds: new DeterministicIdSource("model", 1),
      },
    }).executeToolCalls(executeInput([call(0)]));

    expect(handlerStarted).toBe(0);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "approval.request",
      "approval.resolve",
      "modelItem.append",
    ]);
    expect(sink.submissions[2]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "denied", output: { error: { reasonCode: "production_durability_unverified" } } },
    });
  });

  it("denies side-effectful tools with the default safety gate even when policy allows", async () => {
    const sink = new RecordingSink();
    let handlerStarted = 0;
    const baseTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const writeTool: ToolDefinition<{ readonly path: string }> = {
      ...baseTool,
      sideEffect: "write",
      async execute(input, context) {
        handlerStarted += 1;
        return baseTool.execute(input, context);
      },
    };
    const registry = new ToolRegistry();
    registry.register(writeTool);
    const policy: ToolPolicy = {
      evaluate(input): PolicyDecision {
        return {
          outcome: "allow",
          approval: "none",
          intentHash: hashCanonicalIntent(input.intent),
          policyRevision: input.intent.policyRevision,
          permissionProfile: "workspace-write",
          approvalMode: "never",
          risk: "write",
          reasonCode: "test_allowed",
        };
      },
    };

    await new DeterministicToolScheduler({
      actor: sink,
      router: registry.snapshot(),
      policy,
      ids: {
        commandIds: new DeterministicIdSource("command", 1),
        modelItemIds: new DeterministicIdSource("model", 1),
      },
    }).executeToolCalls(executeInput([call(0)]));

    expect(handlerStarted).toBe(0);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual(["modelItem.append"]);
    expect(sink.submissions[0]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "denied", output: { error: { reasonCode: "stage3_side_effects_disabled" } } },
    });
  });

  it("revalidates intent preconditions after approval before starting handlers", async () => {
    const sink = new RecordingSink();
    let handlerStarted = 0;
    let version = 1;
    const baseTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...baseTool,
      prepareIntentBinding(input) {
        return {
          preconditions: { path: input.path, version },
          revalidate() {},
        };
      },
      async execute(input, context) {
        handlerStarted += 1;
        return baseTool.execute(input, context);
      },
    };
    const registry = new ToolRegistry();
    registry.register(wrapped);
    const policy: ToolPolicy = {
      evaluate(input): PolicyDecision {
        return {
          outcome: "needs_approval",
          approval: "required",
          intentHash: hashCanonicalIntent(input.intent),
          policyRevision: input.intent.policyRevision,
          permissionProfile: "untrusted",
          approvalMode: "always",
          risk: "read",
          requiredProfile: "untrusted",
          reasonCode: "approval_required",
        };
      },
    };

    await new DeterministicToolScheduler({
      actor: sink,
      router: registry.snapshot(),
      policy,
      approvalResolver: {
        async resolve() {
          version = 2;
          return { status: "approved" };
        },
      },
      approvalIds: new DeterministicIdSource("approval", 1),
      ids: {
        commandIds: new DeterministicIdSource("command", 1),
        modelItemIds: new DeterministicIdSource("model", 1),
      },
    }).executeToolCalls(executeInput([call(0)]));

    expect(handlerStarted).toBe(0);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "approval.request",
      "approval.resolve",
      "modelItem.append",
    ]);
    expect(sink.submissions[2]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "denied", output: { error: { reasonCode: "intent_preconditions_changed" } } },
    });
  });

  it("passes canonical intent to policy and denies without starting handlers", async () => {
    const sink = new RecordingSink();
    let seenIntent: CanonicalIntentV1 | null = null;
    let handlerStarted = 0;
    const baseTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...baseTool,
      sideEffect: "read",
      backend: { kind: "file", revision: "backend:v1" },
      async execute(input, context) {
        handlerStarted += 1;
        return baseTool.execute(input, context);
      },
    };
    const registry = new ToolRegistry();
    registry.register(wrapped);
    const policy: ToolPolicy = {
      evaluate(input) {
        seenIntent = input.intent;
        return {
          outcome: "deny",
          approval: "none",
          intentHash: hashCanonicalIntent(input.intent),
          policyRevision: input.intent.policyRevision,
          permissionProfile: "untrusted",
          approvalMode: "on-risk",
          risk: "read",
          requiredProfile: "untrusted",
          reasonCode: "test_denied",
        };
      },
    };

    await new DeterministicToolScheduler({
      actor: sink,
      router: registry.snapshot(),
      policy,
      ids: {
        commandIds: new DeterministicIdSource("command", 1),
        modelItemIds: new DeterministicIdSource("model", 1),
      },
    }).executeToolCalls(executeInput([call(0)]));

    expect(seenIntent).toMatchObject({
      intentSchemaVersion: 1,
      call: { threadId: THREAD_ID, turnId: TURN_ID, stepId: STEP_ID, callId: toolCallId("call-0"), callIndex: 0 },
      tool: { name: "read_file", revision: "fake-read-file:v1" },
      argumentsHash: hashCanonicalJson({ path: "0.txt" }),
      arguments: { path: "0.txt" },
      snapshot: { toolCatalogRevision: expect.any(String), visibleSpecsHash: expect.any(String) },
      environment: { cwd: "/workspace", workspaceRoots: ["/workspace"], platform: "darwin" },
      policyRevision: "policy-1",
      backend: { kind: "file", revision: "backend:v1" },
    });
    expect(handlerStarted).toBe(0);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual(["modelItem.append"]);
    expect(sink.submissions[0]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "denied" },
    });
  });

  it("commits approval records before execution when policy requires approval", async () => {
    const sink = new RecordingSink();
    const phases: string[] = [];
    let handlerStarted = 0;
    let resolverCalled = 0;
    const baseTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...baseTool,
      async execute(input, context) {
        handlerStarted += 1;
        return baseTool.execute(input, context);
      },
    };
    const registry = new ToolRegistry();
    registry.register(wrapped);
    const policy: ToolPolicy = {
      evaluate(input): PolicyDecision {
        return {
          outcome: "needs_approval",
          approval: "required",
          intentHash: hashCanonicalIntent(input.intent),
          policyRevision: input.intent.policyRevision,
          permissionProfile: "untrusted",
          approvalMode: "always",
          risk: "read",
          requiredProfile: "untrusted",
          reasonCode: "approval_required",
        };
      },
    };
    const resolver: ApprovalResolver = {
      async resolve(input) {
        resolverCalled += 1;
        expect(input.approvalId).toBe(approvalId("approval-1"));
        return { status: "approved" };
      },
    };

    await new DeterministicToolScheduler({
      actor: sink,
      router: registry.snapshot(),
      policy,
      approvalResolver: resolver,
      approvalIds: new DeterministicIdSource("approval", 1),
      changePhase(from, to) {
        phases.push(`${from}->${to}`);
        return Promise.resolve();
      },
      ids: {
        commandIds: new DeterministicIdSource("command", 1),
        modelItemIds: new DeterministicIdSource("model", 1),
      },
    }).executeToolCalls(executeInput([call(0)]));

    expect(phases).toEqual(["sampling->awaitingApproval", "awaitingApproval->executingTools"]);
    expect(resolverCalled).toBe(1);
    expect(handlerStarted).toBe(1);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "approval.request",
      "approval.resolve",
      "toolExecution.start",
      "modelItem.append",
    ]);
    expect(sink.submissions[0]?.command).toMatchObject({ type: "approval.request", approvalId: approvalId("approval-1") });
    expect(sink.submissions[1]?.command).toMatchObject({ type: "approval.resolve", approvalId: approvalId("approval-1"), status: "approved" });
  });

  it("waits for a real ApprovalBroker before executing approved tools", async () => {
    const sink = new RecordingSink();
    const broker = new ApprovalBroker();
    const phases: string[] = [];
    let handlerStarted = 0;
    const baseTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...baseTool,
      async execute(input, context) {
        handlerStarted += 1;
        return baseTool.execute(input, context);
      },
    };
    const registry = new ToolRegistry();
    registry.register(wrapped);
    const policy: ToolPolicy = {
      evaluate(input): PolicyDecision {
        return {
          outcome: "needs_approval",
          approval: "required",
          intentHash: hashCanonicalIntent(input.intent),
          policyRevision: input.intent.policyRevision,
          permissionProfile: "untrusted",
          approvalMode: "always",
          risk: "read",
          requiredProfile: "untrusted",
          reasonCode: "approval_required",
        };
      },
    };

    const run = new DeterministicToolScheduler({
      actor: sink,
      router: registry.snapshot(),
      policy,
      approvalResolver: broker,
      approvalIds: new DeterministicIdSource("approval", 1),
      changePhase(from, to) {
        phases.push(`${from}->${to}`);
        return Promise.resolve();
      },
      ids: {
        commandIds: new DeterministicIdSource("command", 1),
        modelItemIds: new DeterministicIdSource("model", 1),
      },
    }).executeToolCalls(executeInput([call(0)]));

    await waitForMicrotasks(() => broker.pending().length === 1);
    expect(handlerStarted).toBe(0);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual(["approval.request"]);

    broker.approve({ approvalId: approvalId("approval-1"), intentHash: broker.pending()[0]!.decision.intentHash });
    await run;

    expect(phases).toEqual(["sampling->awaitingApproval", "awaitingApproval->executingTools"]);
    expect(handlerStarted).toBe(1);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "approval.request",
      "approval.resolve",
      "toolExecution.start",
      "modelItem.append",
    ]);
    expect(broker.pending()).toHaveLength(0);
  });

  it("cancels pending approval without starting handlers", async () => {
    const sink = new RecordingSink();
    const broker = new ApprovalBroker();
    const controller = new AbortController();
    const phases: string[] = [];
    let handlerStarted = 0;
    const baseTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...baseTool,
      async execute(input, context) {
        handlerStarted += 1;
        return baseTool.execute(input, context);
      },
    };
    const registry = new ToolRegistry();
    registry.register(wrapped);
    const policy: ToolPolicy = {
      evaluate(input): PolicyDecision {
        return {
          outcome: "needs_approval",
          approval: "required",
          intentHash: hashCanonicalIntent(input.intent),
          policyRevision: input.intent.policyRevision,
          permissionProfile: "untrusted",
          approvalMode: "always",
          risk: "read",
          requiredProfile: "untrusted",
          reasonCode: "approval_required",
        };
      },
    };

    const run = new DeterministicToolScheduler({
      actor: sink,
      router: registry.snapshot(),
      policy,
      approvalResolver: broker,
      approvalIds: new DeterministicIdSource("approval", 1),
      changePhase(from, to) {
        phases.push(`${from}->${to}`);
        return Promise.resolve();
      },
      ids: {
        commandIds: new DeterministicIdSource("command", 1),
        modelItemIds: new DeterministicIdSource("model", 1),
      },
    }).executeToolCalls({ ...executeInput([call(0)]), signal: controller.signal });

    await waitForMicrotasks(() => broker.pending().length === 1);
    controller.abort(new Error("stop"));

    await expect(run).resolves.toEqual({ type: "cancelled" });
    expect(handlerStarted).toBe(0);
    expect(broker.pending()).toHaveLength(0);
    expect(phases).toEqual(["sampling->awaitingApproval", "awaitingApproval->executingTools"]);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "approval.request",
      "approval.resolve",
      "modelItem.append",
    ]);
    expect(sink.submissions[2]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "cancelled" },
    });
  });

  it("cancels after approval resolution before execution starts", async () => {
    const sink = new RecordingSink();
    const controller = new AbortController();
    let handlerStarted = 0;
    const baseTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...baseTool,
      async execute(input, context) {
        handlerStarted += 1;
        return baseTool.execute(input, context);
      },
    };
    const registry = new ToolRegistry();
    registry.register(wrapped);
    const policy: ToolPolicy = {
      evaluate(input): PolicyDecision {
        return {
          outcome: "needs_approval",
          approval: "required",
          intentHash: hashCanonicalIntent(input.intent),
          policyRevision: input.intent.policyRevision,
          permissionProfile: "untrusted",
          approvalMode: "always",
          risk: "read",
          requiredProfile: "untrusted",
          reasonCode: "approval_required",
        };
      },
    };

    await new DeterministicToolScheduler({
      actor: sink,
      router: registry.snapshot(),
      policy,
      approvalResolver: {
        async resolve() {
          controller.abort(new Error("stop"));
          return { status: "approved" };
        },
      },
      approvalIds: new DeterministicIdSource("approval", 1),
      changePhase: () => Promise.resolve(),
      ids: {
        commandIds: new DeterministicIdSource("command", 1),
        modelItemIds: new DeterministicIdSource("model", 1),
      },
    }).executeToolCalls({ ...executeInput([call(0)]), signal: controller.signal });

    expect(handlerStarted).toBe(0);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "approval.request",
      "approval.resolve",
      "modelItem.append",
    ]);
    expect(sink.submissions[2]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "cancelled" },
    });
  });

  it("does not start handlers when cancellation wins while waiting for executionStarted ack", async () => {
    const sink = new ControlledAckSink();
    const controller = new AbortController();
    let handlerStarted = 0;
    const tool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...tool,
      async execute(input, context) {
        handlerStarted += 1;
        return tool.execute(input, context);
      },
    };

    const run = scheduler(sink, [wrapped]).executeToolCalls({ ...executeInput([call(0)]), signal: controller.signal });
    await waitForMicrotasks(() => sink.submissions.length === 1);
    controller.abort(new Error("stop"));
    sink.resolveNext();
    await waitForMicrotasks(() => sink.submissions.length === 2);
    sink.resolveNext();

    await expect(run).resolves.toEqual({ type: "cancelled" });
    expect(handlerStarted).toBe(0);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "toolExecution.start",
      "modelItem.append",
    ]);
    expect(sink.submissions[1]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "cancelled" },
    });
  });

  it("resolves missing or negative approval without executing handlers", async () => {
    for (const status of ["denied", "cancelled", "expired"] as const) {
      const sink = new RecordingSink();
      let handlerStarted = 0;
      const baseTool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
      const wrapped: ToolDefinition<{ readonly path: string }> = {
        ...baseTool,
        async execute(input, context) {
          handlerStarted += 1;
          return baseTool.execute(input, context);
        },
      };
      const registry = new ToolRegistry();
      registry.register(wrapped);
      const policy: ToolPolicy = {
        evaluate(input): PolicyDecision {
          return {
            outcome: "needs_approval",
            approval: "required",
            intentHash: hashCanonicalIntent(input.intent),
            policyRevision: input.intent.policyRevision,
            permissionProfile: "untrusted",
            approvalMode: "always",
            risk: "read",
            requiredProfile: "untrusted",
            reasonCode: "approval_required",
          };
        },
      };

      await new DeterministicToolScheduler({
        actor: sink,
        router: registry.snapshot(),
        policy,
        approvalResolver: { async resolve() { return { status }; } },
        approvalIds: new DeterministicIdSource("approval", 1),
        changePhase: () => Promise.resolve(),
        ids: {
          commandIds: new DeterministicIdSource("command", 1),
          modelItemIds: new DeterministicIdSource("model", 1),
        },
      }).executeToolCalls(executeInput([call(0)]));

      expect(handlerStarted).toBe(0);
      expect(sink.submissions.map(({ command }) => command.type)).toEqual([
        "approval.request",
        "approval.resolve",
        "modelItem.append",
      ]);
      expect(sink.submissions[2]?.command).toMatchObject({
        type: "modelItem.append",
        item: { status: status === "cancelled" ? "cancelled" : "denied" },
      });
    }
  });

  it("commits timeout and output limit envelope results without running later batches", async () => {
    const timeoutSink = new RecordingSink();
    const timeoutToolBase = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const timeoutTool: ToolDefinition<{ readonly path: string }> = {
      ...timeoutToolBase,
      timeoutMs: 1,
      async execute() {
        return new Promise(() => undefined);
      },
    };
    await scheduler(timeoutSink, [timeoutTool]).executeToolCalls(executeInput([call(0)]));
    expect(timeoutSink.submissions.map(({ command }) => command.type)).toEqual([
      "toolExecution.start",
      "modelItem.append",
    ]);
    expect(timeoutSink.submissions[1]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "uncertain", callIndex: 0 },
    });

    const capSink = new RecordingSink();
    let secondHandlerStarted = 0;
    const capToolBase = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const capTool: ToolDefinition<{ readonly path: string }> = {
      ...capToolBase,
      outputLimits: {
        maxDepth: 4,
        maxArrayItems: 4,
        maxObjectEntries: 4,
        maxStringBytes: 4,
        maxNodes: 16,
        maxTotalBytes: 64,
      },
      async execute() {
        return { text: "too long" };
      },
    };
    const secondToolBase = createFakeReadFileTool({ files: { "1.txt": "one" } });
    const secondTool: ToolDefinition<{ readonly path: string }> = {
      ...secondToolBase,
      name: "exclusive_read",
      concurrency: "exclusive",
      async execute(input, context) {
        secondHandlerStarted += 1;
        return secondToolBase.execute(input, context);
      },
    };
    await scheduler(capSink, [capTool, secondTool]).executeToolCalls(executeInput([call(0), call(1, "exclusive_read")]));
    expect(capSink.submissions.map(({ command }) => command.type)).toEqual([
      "toolExecution.start",
      "modelItem.append",
    ]);
    expect(capSink.submissions[1]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "error", callIndex: 0 },
    });
    expect(secondHandlerStarted).toBe(0);
  });

  it("does not call policy or resolver for unknown tools", async () => {
    const sink = new RecordingSink();
    let policyCalls = 0;
    let resolverCalls = 0;

    await new DeterministicToolScheduler({
      actor: sink,
      router: new ToolRegistry().snapshot(),
      policy: { evaluate() { policyCalls += 1; throw new Error("unexpected policy"); } },
      approvalResolver: { async resolve() { resolverCalls += 1; return { status: "approved" }; } },
      ids: {
        commandIds: new DeterministicIdSource("command", 1),
        modelItemIds: new DeterministicIdSource("model", 1),
      },
    }).executeToolCalls(executeInput([call(0, "missing_tool")]));

    expect(policyCalls).toBe(0);
    expect(resolverCalls).toBe(0);
    expect(sink.submissions[0]?.command).toMatchObject({ type: "modelItem.append", item: { status: "unknown_tool" } });
  });

  it("writes unknown tool output without running a handler", async () => {
    const sink = new RecordingSink();

    await scheduler(sink, []).executeToolCalls(executeInput([call(0, "missing_tool")]));

    expect(sink.submissions).toHaveLength(1);
    expect(sink.submissions[0]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "unknown_tool" },
    });
  });

  it("does not start handlers when executionStarted append fails", async () => {
    const sink = new RecordingSink();
    sink.failOnSubmissionType = "toolExecution.start";
    const tool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...tool,
      async execute(input, context) {
        sink.handlerStarted += 1;
        return tool.execute(input, context);
      },
    };

    await expect(scheduler(sink, [wrapped]).executeToolCalls(executeInput([call(0)]))).rejects.toThrow("append failed");
    expect(sink.handlerStarted).toBe(0);
  });
});
