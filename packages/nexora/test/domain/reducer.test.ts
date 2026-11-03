import { describe, expect, it } from "vitest";

import {
  agentItemId,
  approvalId,
  modelItemId,
  samplingStepId,
  threadId,
  toolCallId,
  turnId,
  type ActiveTurnStatus,
} from "../../src/domain/model.js";
import { replayThread, ThreadRecordReducer } from "../../src/domain/reducer.js";
import type { ThreadRecord, ThreadRecordPayload } from "../../src/domain/records.js";
import { createToolCallIntentV2, hashCanonicalIntent } from "../../src/domain/canonical-intent.js";
import { hashCanonicalJson } from "../../src/domain/canonical-hash.js";
import {
  createStepSnapshotInput,
  createValidatedStepSnapshot,
} from "../fixtures/step-snapshot-fixture.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "./record-fixture.js";

const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const USER_MODEL_ITEM_ID = modelItemId("model-user-1");
const ASSISTANT_MODEL_ITEM_ID = modelItemId("model-assistant-1");
const APPROVAL_ID = approvalId("approval-1");
const INTENT_HASH = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as const;
const APPROVAL_SUMMARY = {
  title: "Read file",
  risk: "read" as const,
  detailsHash: "sha256:summary",
};
const ARTIFACT_REFERENCE = {
  schemaVersion: 1 as const,
  artifactId: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const,
  threadId: FIXTURE_THREAD_ID,
  relativePath: "threads/thread-1/artifacts/sha256/aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bin",
  hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const,
  sizeBytes: 123,
};

function buildHappyPath(): ThreadRecord[] {
  const factory = createRecordFactory();
  const userModelItem = {
    itemType: "user_message" as const,
    itemId: USER_MODEL_ITEM_ID,
    threadId: FIXTURE_THREAD_ID,
    turnId: TURN_ID,
    text: "Implement the deterministic kernel",
  };
  const assistantModelItem = {
    itemType: "assistant_message" as const,
    itemId: ASSISTANT_MODEL_ITEM_ID,
    threadId: FIXTURE_THREAD_ID,
    turnId: TURN_ID,
    stepId: STEP_ID,
    text: "The kernel is ready",
  };

  return [
    factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "turn.queued", turnId: TURN_ID }),
    factory.record({ type: "modelItem.appended", item: userModelItem }),
    factory.record({
      type: "agentItem.appended",
      item: {
        itemType: "userMessage",
        itemId: agentItemId("agent-user-1"),
        threadId: FIXTURE_THREAD_ID,
        turnId: TURN_ID,
        sourceModelItemId: USER_MODEL_ITEM_ID,
        text: userModelItem.text,
      },
    }),
    factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "queued", to: "preparing" }),
    factory.record({
      type: "turn.phaseChanged",
      turnId: TURN_ID,
      from: "preparing",
      to: "sampling",
    }),
    factory.record({
      type: "samplingStep.started",
      turnId: TURN_ID,
      stepId: STEP_ID,
      ordinal: 1,
      consumedSteerItemIds: [],
      snapshot: createStepSnapshotInput({ stepId: STEP_ID, itemIds: [USER_MODEL_ITEM_ID] }),
    }),
    factory.record({ type: "modelItem.appended", item: assistantModelItem }),
    factory.record({
      type: "agentItem.appended",
      item: {
        itemType: "agentMessage",
        itemId: agentItemId("agent-assistant-1"),
        threadId: FIXTURE_THREAD_ID,
        turnId: TURN_ID,
        sourceModelItemId: ASSISTANT_MODEL_ITEM_ID,
        text: assistantModelItem.text,
      },
    }),
    factory.record({ type: "samplingStep.completed", turnId: TURN_ID, stepId: STEP_ID }),
    factory.record({ type: "turn.completed", turnId: TURN_ID }),
    factory.record({ type: "thread.archived" }),
  ];
}

function version2ExecutionHistory(metadataLoss: readonly string[] = []) {
  const factory = createRecordFactory();
  const snapshot = createStepSnapshotInput();
  const callId = toolCallId("bound-call");
  const argumentsValue = { path: "a.txt" };
  const argumentsHash = hashCanonicalJson(argumentsValue);
  const intent = createToolCallIntentV2({
    call: { threadId: FIXTURE_THREAD_ID, turnId: TURN_ID, stepId: STEP_ID, callId, callIndex: 0 },
    tool: { name: "read_file", revision: "tool-1" }, argumentsHash, arguments: argumentsValue,
    snapshot: { toolCatalogRevision: snapshot.tools.catalogRevision, visibleSpecsHash: snapshot.tools.visibleSpecsHash },
    environment: { cwd: snapshot.environment.cwd, workspaceRoots: snapshot.environment.workspaceRoots, platform: snapshot.environment.platform },
    policyRevision: snapshot.policyRevision, metadataLoss,
  });
  const intentHash = hashCanonicalIntent(intent);
  const records = [
    factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "turn.queued", turnId: TURN_ID }),
    factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "queued", to: "preparing" }),
    factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "preparing", to: "sampling" }),
    factory.record({ type: "samplingStep.started", turnId: TURN_ID, stepId: STEP_ID, ordinal: 1, consumedSteerItemIds: [], snapshot }),
    factory.record({ type: "modelItem.appended", item: { itemType: "tool_call", itemId: modelItemId("bound-call-item"), threadId: FIXTURE_THREAD_ID,
      turnId: TURN_ID, stepId: STEP_ID, callId, callIndex: 0, name: "read_file", argumentsJson: JSON.stringify(argumentsValue), argumentsHash,
      providerItemId: "provider-item", providerCallId: "provider-call", providerOutputIndex: 0 } }),
    factory.record({ type: "samplingStep.completed", turnId: TURN_ID, stepId: STEP_ID }),
    factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "sampling", to: "awaitingApproval" }),
    factory.record({ type: "approval.requested", turnId: TURN_ID, approvalId: APPROVAL_ID, intentHash, intentSchemaVersion: 2, purpose: "execution", summary: { ...APPROVAL_SUMMARY, detailsHash: intentHash } }),
    factory.record({ type: "approval.resolved", turnId: TURN_ID, approvalId: APPROVAL_ID, intentHash, status: "approved", reason: null }),
    factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "awaitingApproval", to: "executingTools" }),
  ];
  const payload: Extract<ThreadRecordPayload, { readonly type: "toolExecution.started" }> = {
    type: "toolExecution.started", turnId: TURN_ID, stepId: STEP_ID, callId, callIndex: 0, name: "read_file", toolRevision: "tool-1", argumentsHash,
    executionSchemaVersion: 2, intent, intentHash, approvalId: APPROVAL_ID, metadataLossApprovalId: null,
  };
  return { records, payload, factory };
}

describe("Thread reducer", () => {
  it("binds version 2 starts to their accepted call, captured snapshot and approved intent", () => {
    const { records, payload, factory } = version2ExecutionHistory();
    const state = replayThread([...records, factory.record(payload)]);
    expect(state.toolExecutions[0]).toMatchObject({ executionSchemaVersion: 2, intent: payload.intent, intentHash: payload.intentHash, approvalId: APPROVAL_ID });
    expect(state.approvals[0]).toMatchObject({ intentSchemaVersion: 2, purpose: "execution", status: "approved" });
  });

  it("rejects forged intent hashes, changed arguments, snapshot revisions and wrong approvals", () => {
    for (const change of ["hash", "arguments", "snapshot", "approval"] as const) {
      const { records, payload, factory } = version2ExecutionHistory();
      let forged = payload;
      if (change === "hash") forged = { ...payload, intentHash: INTENT_HASH };
      if (change === "approval") forged = { ...payload, approvalId: approvalId("missing") };
      if (change === "arguments" || change === "snapshot") {
        const intent = createToolCallIntentV2({ ...payload.intent!,
          ...(change === "arguments" ? { arguments: { path: "other.txt" } } : { snapshot: { ...payload.intent!.snapshot, toolCatalogRevision: "other" } }),
        });
        forged = { ...payload, intent, intentHash: hashCanonicalIntent(intent) };
      }
      expect(() => replayThread([...records, factory.record(forged)])).toThrow(/intent|snapshot|approval/i);
    }
  });

  it("does not let execution approval double as independent metadata-loss approval", () => {
    const { records, payload, factory } = version2ExecutionHistory(["acl"]);
    expect(() => replayThread([...records, factory.record({ ...payload, metadataLossApprovalId: APPROVAL_ID })])).toThrow("purpose");
    const fresh = version2ExecutionHistory(["acl"]);
    expect(() => replayThread([...fresh.records, fresh.factory.record(fresh.payload)])).toThrow("independent");
  });

  it("replays a complete Thread history into one deterministic projection", () => {
    expect(replayThread(buildHappyPath())).toEqual({
      thread: {
        id: FIXTURE_THREAD_ID,
        lifecycle: "archived",
        activeTurnId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        archivedAt: "2026-01-01T00:00:11.000Z",
        configRevision: "config-1",
        lastRecordSequence: 12,
      },
      turns: [
        {
          id: TURN_ID,
          threadId: FIXTURE_THREAD_ID,
          status: "completed",
          createdAt: "2026-01-01T00:00:01.000Z",
          updatedAt: "2026-01-01T00:00:10.000Z",
          recoveredFromTurnId: null,
          interruptionReason: null,
          terminalFailure: null,
        },
      ],
      samplingSteps: [
        {
          id: STEP_ID,
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          ordinal: 1,
          snapshot: createValidatedStepSnapshot({
            stepId: STEP_ID,
            itemIds: [USER_MODEL_ITEM_ID],
          }),
          consumedSteerItemIds: [],
          status: "completed",
          startedAt: "2026-01-01T00:00:06.000Z",
          startedRecordSequence: 7,
          endedAt: "2026-01-01T00:00:09.000Z",
          terminalRecordSequence: 10,
          terminalFailure: null,
          usage: null,
          requestId: null,
        },
      ],
      modelItems: [
        {
          type: "user_message",
          id: USER_MODEL_ITEM_ID,
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          appendedRecordSequence: 3,
          text: "Implement the deterministic kernel",
        },
        {
          type: "assistant_message",
          id: ASSISTANT_MODEL_ITEM_ID,
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          stepId: STEP_ID,
          appendedRecordSequence: 8,
          text: "The kernel is ready",
        },
      ],
      pendingSteers: [],
      toolExecutions: [],
      artifactReferences: [],
      approvals: [],
    checkpoints: [],
      agentItems: [
        {
          type: "userMessage",
          id: agentItemId("agent-user-1"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          sourceModelItemId: USER_MODEL_ITEM_ID,
          appendedRecordSequence: 4,
          text: "Implement the deterministic kernel",
        },
        {
          type: "agentMessage",
          id: agentItemId("agent-assistant-1"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          sourceModelItemId: ASSISTANT_MODEL_ITEM_ID,
          appendedRecordSequence: 9,
          text: "The kernel is ready",
        },
      ],
    });
  });

  const legalTransitions: readonly [ActiveTurnStatus, ActiveTurnStatus][] = [
    ["queued", "preparing"],
    ["preparing", "sampling"],
    ["sampling", "executingTools"],
    ["sampling", "awaitingApproval"],
    ["sampling", "compacting"],
    ["executingTools", "sampling"],
    ["awaitingApproval", "executingTools"],
    ["awaitingApproval", "sampling"],
    ["compacting", "sampling"],
  ];

  it.each(legalTransitions)("accepts the legal Turn transition %s -> %s", (from, to) => {
    const { factory, records } = buildHistoryToStatus(from);
    records.push(factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from, to }));
    expect(replayThread(records).turns.at(-1)?.status).toBe(to);
  });

  const illegalTransitions: readonly [ActiveTurnStatus, ActiveTurnStatus][] = [
    ["queued", "sampling"],
    ["preparing", "executingTools"],
    ["sampling", "preparing"],
    ["executingTools", "compacting"],
    ["awaitingApproval", "preparing"],
    ["compacting", "executingTools"],
  ];

  it.each(illegalTransitions)("rejects the illegal Turn transition %s -> %s", (from, to) => {
    const { factory, records } = buildHistoryToStatus(from);
    records.push(factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from, to }));
    expect(() => replayThread(records)).toThrow(`Illegal Turn transition: ${from} -> ${to}`);
  });

  it("rejects a terminal Turn while a SamplingStep is active", () => {
    const { factory, records } = buildHistoryToStatus("sampling");
    records.push(
      factory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({ stepId: STEP_ID }),
      }),
      factory.record({ type: "turn.completed", turnId: TURN_ID }),
    );
    expect(() => replayThread(records)).toThrow(
      "Turn cannot become terminal while a SamplingStep is active",
    );
  });

  it("projects item records into stable snapshots instead of retaining input references", () => {
    const factory = createRecordFactory();
    const records = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: TURN_ID }),
    ];
    const itemRecord = factory.record({
      type: "modelItem.appended",
      item: {
        itemType: "user_message",
        itemId: modelItemId("snapshot-item"),
        threadId: FIXTURE_THREAD_ID,
        turnId: TURN_ID,
        text: "before",
      },
    });
    const state = replayThread([...records, itemRecord]);
    (itemRecord.payload as { item: { text: string } }).item.text = "after";
    expect(state.modelItems[0]).toMatchObject({ type: "user_message", text: "before" });
  });

  it("copies failure values instead of retaining record references", () => {
    const factory = createRecordFactory();
    const records = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: TURN_ID }),
    ];
    const failureRecord = factory.record({
      type: "turn.failed",
      turnId: TURN_ID,
      failure: { code: "fixture", message: "before" },
    });
    const state = replayThread([...records, failureRecord]);
    if (failureRecord.payload.type !== "turn.failed") {
      throw new Error("Expected a Turn failure record");
    }
    (failureRecord.payload.failure as { message: string }).message = "after";
    expect(state.turns[0]?.terminalFailure).toEqual({ code: "fixture", message: "before" });
  });

  it("rejects a ModelItem appended after its SamplingStep completed", () => {
    const { factory, records } = buildHistoryToStatus("sampling");
    records.push(
      factory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({ stepId: STEP_ID }),
      }),
      factory.record({ type: "samplingStep.completed", turnId: TURN_ID, stepId: STEP_ID }),
      factory.record({
        type: "modelItem.appended",
        item: {
          itemType: "assistant_message",
          itemId: modelItemId("late-assistant"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          stepId: STEP_ID,
          text: "late",
        },
      }),
    );
    expect(() => replayThread(records)).toThrow("Terminal SamplingStep cannot accept ModelItems");
  });

  it("projects artifact references and rejects invalid references", () => {
    const factory = createRecordFactory();
    const valid = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "artifact.referenced", reference: ARTIFACT_REFERENCE }),
    ];
    expect(replayThread(valid).artifactReferences).toEqual([ARTIFACT_REFERENCE]);

    const wrongThread = createRecordFactory();
    expect(() =>
      replayThread([
        wrongThread.record({ type: "thread.created", configRevision: "config-1" }),
        wrongThread.record({
          type: "artifact.referenced",
          reference: { ...ARTIFACT_REFERENCE, threadId: threadId("other-thread") },
        }),
      ]),
    ).toThrow("ArtifactReference belongs to another Thread");

    const mismatch = createRecordFactory();
    expect(() =>
      replayThread([
        mismatch.record({ type: "thread.created", configRevision: "config-1" }),
        mismatch.record({
          type: "artifact.referenced",
          reference: {
            ...ARTIFACT_REFERENCE,
            artifactId: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          },
        }),
      ]),
    ).toThrow("ArtifactReference artifactId must match hash");

    const invalidHash = createRecordFactory();
    expect(() =>
      replayThread([
        invalidHash.record({ type: "thread.created", configRevision: "config-1" }),
        invalidHash.record({
          type: "artifact.referenced",
          reference: { ...ARTIFACT_REFERENCE, hash: "sha256:not-hex" as never },
        }),
      ]),
    ).toThrow("ArtifactReference artifactId must match hash");

    const duplicate = createRecordFactory();
    expect(() =>
      replayThread([
        duplicate.record({ type: "thread.created", configRevision: "config-1" }),
        duplicate.record({ type: "artifact.referenced", reference: ARTIFACT_REFERENCE }),
        duplicate.record({ type: "artifact.referenced", reference: ARTIFACT_REFERENCE }),
      ]),
    ).toThrow("Duplicate Artifact reference");
  });

  it("projects durable approval lifecycle records", () => {
    for (const status of ["approved", "denied", "cancelled", "expired"] as const) {
      const { factory, records } = buildHistoryToStatus("awaitingApproval");
      records.push(
        factory.record({
          type: "approval.requested",
          turnId: TURN_ID,
          approvalId: approvalId(`approval-${status}`),
          intentHash: INTENT_HASH,
          intentSchemaVersion: 1,
          summary: APPROVAL_SUMMARY,
        }),
        factory.record({
          type: "approval.resolved",
          turnId: TURN_ID,
          approvalId: approvalId(`approval-${status}`),
          intentHash: INTENT_HASH,
          status,
          reason: status === "denied" ? "denied by test" : null,
        }),
      );

      const approval = replayThread(records).approvals[0];
      expect(approval).toMatchObject({
        approvalId: approvalId(`approval-${status}`),
        threadId: FIXTURE_THREAD_ID,
        turnId: TURN_ID,
        intentHash: INTENT_HASH,
        intentSchemaVersion: 1,
        status,
        requestedAt: "2026-01-01T00:00:05.000Z",
        resolvedAt: "2026-01-01T00:00:06.000Z",
        resolutionReason: status === "denied" ? "denied by test" : null,
      });
    }
  });

  it("keeps pending approvals and rejects invalid approval records", () => {
    const { factory, records } = buildHistoryToStatus("awaitingApproval");
    records.push(
      factory.record({
        type: "approval.requested",
        turnId: TURN_ID,
        approvalId: APPROVAL_ID,
        intentHash: INTENT_HASH,
        intentSchemaVersion: 1,
        summary: APPROVAL_SUMMARY,
      }),
    );
    expect(replayThread(records).approvals[0]).toMatchObject({ status: "requested", resolvedAt: null });

    const duplicate = [...records, factory.record({ type: "approval.requested", turnId: TURN_ID, approvalId: APPROVAL_ID, intentHash: INTENT_HASH, intentSchemaVersion: 1, summary: APPROVAL_SUMMARY })];
    expect(() => replayThread(duplicate)).toThrow("Duplicate Approval ID");

    const unknown = buildHistoryToStatus("awaitingApproval");
    unknown.records.push(unknown.factory.record({ type: "approval.resolved", turnId: TURN_ID, approvalId: APPROVAL_ID, intentHash: INTENT_HASH, status: "approved", reason: null }));
    expect(() => replayThread(unknown.records)).toThrow("Approval does not exist");

    const mismatchSetup = buildHistoryToStatus("awaitingApproval");
    mismatchSetup.records.push(
      mismatchSetup.factory.record({ type: "approval.requested", turnId: TURN_ID, approvalId: APPROVAL_ID, intentHash: INTENT_HASH, intentSchemaVersion: 1, summary: APPROVAL_SUMMARY }),
      mismatchSetup.factory.record({ type: "approval.resolved", turnId: TURN_ID, approvalId: APPROVAL_ID, intentHash: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", status: "approved", reason: null }),
    );
    expect(() => replayThread(mismatchSetup.records)).toThrow("intent hash");

    const secondResolveSetup = buildHistoryToStatus("awaitingApproval");
    secondResolveSetup.records.push(
      secondResolveSetup.factory.record({ type: "approval.requested", turnId: TURN_ID, approvalId: APPROVAL_ID, intentHash: INTENT_HASH, intentSchemaVersion: 1, summary: APPROVAL_SUMMARY }),
      secondResolveSetup.factory.record({ type: "approval.resolved", turnId: TURN_ID, approvalId: APPROVAL_ID, intentHash: INTENT_HASH, status: "approved", reason: null }),
      secondResolveSetup.factory.record({ type: "approval.resolved", turnId: TURN_ID, approvalId: APPROVAL_ID, intentHash: INTENT_HASH, status: "denied", reason: "no" }),
    );
    expect(() => replayThread(secondResolveSetup.records)).toThrow("already terminal");
  });

  it("rejects approval requests outside awaitingApproval", () => {
    const { factory, records } = buildHistoryToStatus("sampling");
    records.push(factory.record({ type: "approval.requested", turnId: TURN_ID, approvalId: APPROVAL_ID, intentHash: INTENT_HASH, intentSchemaVersion: 1, summary: APPROVAL_SUMMARY }));

    expect(() => replayThread(records)).toThrow("Approval can only be requested while awaiting approval");
  });

  it("persists tool calls, execution starts, and tool outputs with one terminal output per call", () => {
    const callId = toolCallId("call-1");
    const toolCallItemId = modelItemId("tool-call-1");
    const { factory, records } = buildHistoryToStatus("sampling");
    records.push(
      factory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({ stepId: STEP_ID }),
      }),
      factory.record({
        type: "modelItem.appended",
        item: {
          itemType: "tool_call",
          itemId: toolCallItemId,
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          stepId: STEP_ID,
          callId,
          callIndex: 0,
          name: "read_file",
          argumentsJson: '{"path":"a.txt"}',
          argumentsHash: "sha256:args",
          providerItemId: "provider-item-1",
          providerCallId: "provider-call-1",
          providerOutputIndex: 3,
        },
      }),
      factory.record({ type: "samplingStep.completed", turnId: TURN_ID, stepId: STEP_ID }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "sampling", to: "executingTools" }),
      factory.record({
        type: "toolExecution.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        callId,
        callIndex: 0,
        name: "read_file",
        toolRevision: "tool-1",
        argumentsHash: "sha256:args",
      }),
      factory.record({
        type: "modelItem.appended",
        item: {
          itemType: "tool_output",
          itemId: modelItemId("tool-output-1"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          stepId: STEP_ID,
          callId,
          callIndex: 0,
          status: "ok",
          output: { content: "hello" },
          outputHash: "sha256:output",
        },
      }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "executingTools", to: "sampling" }),
    );

    const state = replayThread(records);
    expect(state.modelItems.map(({ type }) => type)).toContain("tool_call");
    expect(state.modelItems.map(({ type }) => type)).toContain("tool_output");
    expect(state.toolExecutions).toHaveLength(1);
  });

  it("rejects advancing after a tool call without terminal output", () => {
    const { factory, records } = buildHistoryToStatus("sampling");
    records.push(
      factory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({ stepId: STEP_ID }),
      }),
      factory.record({
        type: "modelItem.appended",
        item: {
          itemType: "tool_call",
          itemId: modelItemId("tool-call-1"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          stepId: STEP_ID,
          callId: toolCallId("call-1"),
          callIndex: 0,
          name: "read_file",
          argumentsJson: '{}',
          argumentsHash: "sha256:args",
          providerItemId: "provider-item-1",
          providerCallId: "provider-call-1",
          providerOutputIndex: 0,
        },
      }),
      factory.record({ type: "samplingStep.completed", turnId: TURN_ID, stepId: STEP_ID }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "sampling", to: "executingTools" }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "executingTools", to: "sampling" }),
    );

    expect(() => replayThread(records)).toThrow("Turn has unresolved tool calls");
  });

  it("allows uncertain tool output before marking a Turn recoverable", () => {
    const callId = toolCallId("call-1");
    const { factory, records } = buildHistoryToStatus("sampling");
    records.push(
      factory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({ stepId: STEP_ID }),
      }),
      factory.record({
        type: "modelItem.appended",
        item: {
          itemType: "tool_call",
          itemId: modelItemId("tool-call-1"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          stepId: STEP_ID,
          callId,
          callIndex: 0,
          name: "read_file",
          argumentsJson: '{}',
          argumentsHash: "sha256:args",
          providerItemId: "provider-item-1",
          providerCallId: "provider-call-1",
          providerOutputIndex: 0,
        },
      }),
      factory.record({ type: "samplingStep.completed", turnId: TURN_ID, stepId: STEP_ID }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "sampling", to: "executingTools" }),
      factory.record({
        type: "toolExecution.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        callId,
        callIndex: 0,
        name: "read_file",
        toolRevision: "tool-1",
        argumentsHash: "sha256:args",
      }),
      factory.record({
        type: "modelItem.appended",
        item: {
          itemType: "tool_output",
          itemId: modelItemId("tool-output-1"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          stepId: STEP_ID,
          callId,
          callIndex: 0,
          status: "uncertain",
          output: { error: { code: "uncertain_tool_execution" } },
          outputHash: "sha256:uncertain",
        },
      }),
      factory.record({
        type: "turn.recoverable",
        turnId: TURN_ID,
        failure: { code: "uncertain_tool_execution", message: "Tool execution outcome is unknown" },
        interruptionReason: null,
      }),
    );

    const state = replayThread(records);
    expect(state.turns[0]).toMatchObject({ status: "recoverable" });
    expect(state.modelItems.find((item) => item.type === "tool_output")).toMatchObject({ status: "uncertain" });
  });

  it("rejects marking a Turn recoverable while tool outputs are missing", () => {
    const callId = toolCallId("call-1");
    const { factory, records } = buildHistoryToStatus("sampling");
    records.push(
      factory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({ stepId: STEP_ID }),
      }),
      factory.record({
        type: "modelItem.appended",
        item: {
          itemType: "tool_call",
          itemId: modelItemId("tool-call-1"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          stepId: STEP_ID,
          callId,
          callIndex: 0,
          name: "read_file",
          argumentsJson: '{}',
          argumentsHash: "sha256:args",
          providerItemId: "provider-item-1",
          providerCallId: "provider-call-1",
          providerOutputIndex: 0,
        },
      }),
      factory.record({ type: "samplingStep.completed", turnId: TURN_ID, stepId: STEP_ID }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "sampling", to: "executingTools" }),
      factory.record({
        type: "toolExecution.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        callId,
        callIndex: 0,
        name: "read_file",
        toolRevision: "tool-1",
        argumentsHash: "sha256:args",
      }),
      factory.record({
        type: "turn.recoverable",
        turnId: TURN_ID,
        failure: { code: "uncertain_tool_execution", message: "Tool execution outcome is unknown" },
        interruptionReason: null,
      }),
    );

    expect(() => replayThread(records)).toThrow("Turn has unresolved tool calls");
  });

  it("queues durable steer input and consumes it atomically at the next SamplingStep", () => {
    const steerItemId = modelItemId("steer-1");
    const { factory, records } = buildHistoryToStatus("sampling");
    records.push(
      factory.record({
        type: "turn.steerQueued",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: steerItemId,
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          text: "Also update the tests",
        },
      }),
    );

    const pending = replayThread(records);
    expect(pending.pendingSteers).toEqual([
      { itemId: steerItemId, turnId: TURN_ID, enqueuedRecordSequence: 5 },
    ]);
    expect(() =>
      replayThread([
        ...records,
        factory.record({
          type: "samplingStep.started",
          turnId: TURN_ID,
          stepId: STEP_ID,
          ordinal: 1,
          consumedSteerItemIds: [],
          snapshot: createStepSnapshotInput({ stepId: STEP_ID }),
        }),
      ]),
    ).toThrow("SamplingStep must consume all pending steer input in FIFO order");

    const consumedFactory = createRecordFactory();
    const consumedRecords = [
      consumedFactory.record({ type: "thread.created", configRevision: "config-1" }),
      consumedFactory.record({ type: "turn.queued", turnId: TURN_ID }),
      consumedFactory.record({
        type: "turn.phaseChanged",
        turnId: TURN_ID,
        from: "queued",
        to: "preparing",
      }),
      consumedFactory.record({
        type: "turn.phaseChanged",
        turnId: TURN_ID,
        from: "preparing",
        to: "sampling",
      }),
      consumedFactory.record({
        type: "turn.steerQueued",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: steerItemId,
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          text: "Also update the tests",
        },
      }),
      consumedFactory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [steerItemId],
        snapshot: createStepSnapshotInput({
          stepId: STEP_ID,
          itemIds: [steerItemId],
          consumedSteerItemIds: [steerItemId],
        }),
      }),
    ];
    const consumed = replayThread(consumedRecords);
    expect(consumed.pendingSteers).toEqual([]);
    expect(consumed.samplingSteps[0]?.consumedSteerItemIds).toEqual([steerItemId]);
  });

  it("does not mutate reducer state or indexes when StepSnapshot validation fails", () => {
    const steerItemId = modelItemId("steer-mutation-safety");
    const factory = createRecordFactory();
    const reducer = new ThreadRecordReducer();
    const prefix = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: TURN_ID }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "queued", to: "preparing" }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "preparing", to: "sampling" }),
      factory.record({
        type: "turn.steerQueued",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: steerItemId,
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          text: "Preserve pending input",
        },
      }),
    ];
    prefix.forEach((record) => reducer.apply(record));
    const before = reducer.state();
    const candidate = factory.record({
      type: "samplingStep.started",
      turnId: TURN_ID,
      stepId: STEP_ID,
      ordinal: 1,
      consumedSteerItemIds: [steerItemId],
      snapshot: createStepSnapshotInput({
        stepId: STEP_ID,
        itemIds: [steerItemId],
        consumedSteerItemIds: [steerItemId],
      }),
    });
    if (candidate.payload.type !== "samplingStep.started") {
      throw new Error("Expected a SamplingStep start record");
    }
    const malformed = {
      ...candidate,
      payload: {
        ...candidate.payload,
        snapshot: { ...candidate.payload.snapshot, unexpected: "sensitive" },
      },
    } as ThreadRecord;
    expect(() => reducer.apply(malformed)).toThrow(/unknown field unexpected/);
    expect(reducer.state()).toEqual(before);

    const mismatched = {
      ...candidate,
      payload: {
        ...candidate.payload,
        snapshot: createStepSnapshotInput({
          stepId: samplingStepId("wrong-step"),
          itemIds: [steerItemId],
          consumedSteerItemIds: [steerItemId],
        }),
      },
    };
    expect(() => reducer.apply(mismatched)).toThrow("SamplingStep ID must match its StepSnapshot ID");
    expect(reducer.state()).toEqual(before);

    reducer.apply(candidate);
    expect(reducer.state()).toMatchObject({
      samplingSteps: [{ id: STEP_ID }],
      pendingSteers: [],
    });
  });

  it("rejects natural completion while durable steer input is pending", () => {
    const { factory, records } = buildHistoryToStatus("sampling");
    records.push(
      factory.record({
        type: "turn.steerQueued",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: modelItemId("steer-pending"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          text: "Do one more thing",
        },
      }),
      factory.record({ type: "turn.completed", turnId: TURN_ID }),
    );

    expect(() => replayThread(records)).toThrow("Turn cannot complete with pending steer input");
  });

  it("fails an active Turn and its active SamplingStep atomically", () => {
    const { factory, records } = buildHistoryToStatus("sampling");
    records.push(
      factory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({ stepId: STEP_ID }),
      }),
      factory.record({
        type: "turn.failed",
        turnId: TURN_ID,
        failure: { code: "model_failed", message: "Model request failed" },
      }),
    );

    const state = replayThread(records);
    expect(state.turns[0]).toMatchObject({
      status: "failed",
      terminalFailure: { code: "model_failed", message: "Model request failed" },
    });
    expect(state.samplingSteps[0]).toMatchObject({
      status: "failed",
      terminalFailure: { code: "model_failed", message: "Model request failed" },
    });
    expect(state.thread.activeTurnId).toBeNull();
  });

  it("rejects a sampling step whose usage is internally inconsistent", () => {
    const factory = createRecordFactory();
    const snapshot = createStepSnapshotInput();
    const records = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: TURN_ID }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "queued", to: "preparing" }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "preparing", to: "sampling" }),
      factory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot,
      }),
      factory.record({
        type: "samplingStep.completed",
        turnId: TURN_ID,
        stepId: STEP_ID,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 5,
          cachedInputTokens: null,
          reasoningOutputTokens: null,
          serviceTier: null,
        },
        requestId: null,
      }),
    ];

    expect(() => replayThread(records)).toThrow(/usage is invalid/);
  });

  it("interrupts an active Turn and its active SamplingStep atomically", () => {
    const { factory, records } = buildHistoryToStatus("sampling");
    records.push(
      factory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({ stepId: STEP_ID }),
      }),
      factory.record({ type: "turn.interrupted", turnId: TURN_ID, reason: "user" }),
    );

    const state = replayThread(records);
    expect(state.turns).toEqual([
      {
        id: TURN_ID,
        threadId: FIXTURE_THREAD_ID,
        status: "interrupted",
        createdAt: "2026-01-01T00:00:01.000Z",
        updatedAt: "2026-01-01T00:00:05.000Z",
        recoveredFromTurnId: null,
        interruptionReason: "user",
        terminalFailure: null,
      },
    ]);
    expect(state.samplingSteps).toEqual([
      {
        id: STEP_ID,
        threadId: FIXTURE_THREAD_ID,
        turnId: TURN_ID,
        ordinal: 1,
        snapshot: createValidatedStepSnapshot({ stepId: STEP_ID }),
        consumedSteerItemIds: [],
        status: "interrupted",
        startedAt: "2026-01-01T00:00:04.000Z",
        startedRecordSequence: 5,
        endedAt: "2026-01-01T00:00:05.000Z",
        terminalRecordSequence: 6,
        terminalFailure: null,
        usage: null,
        requestId: null,
      },
    ]);
    expect(state.thread.activeTurnId).toBeNull();
  });

  it("creates a recovery Turn linked to a recoverable terminal Turn", () => {
    const recoveryTurnId = turnId("turn-recovery");
    const factory = createRecordFactory();
    const records = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: TURN_ID }),
      factory.record({
        type: "turn.recoverable",
        turnId: TURN_ID,
        failure: { code: "uncertain", message: "Tool outcome is unknown" },
        interruptionReason: null,
      }),
      factory.record({
        type: "turn.recoveryQueued",
        turnId: recoveryTurnId,
        recoveredFromTurnId: TURN_ID,
      }),
    ];

    const state = replayThread(records);
    expect(state.turns).toEqual([
      {
        id: TURN_ID,
        threadId: FIXTURE_THREAD_ID,
        status: "recoverable",
        createdAt: "2026-01-01T00:00:01.000Z",
        updatedAt: "2026-01-01T00:00:02.000Z",
        recoveredFromTurnId: null,
        interruptionReason: null,
        terminalFailure: { code: "uncertain", message: "Tool outcome is unknown" },
      },
      {
        id: recoveryTurnId,
        threadId: FIXTURE_THREAD_ID,
        status: "queued",
        createdAt: "2026-01-01T00:00:03.000Z",
        updatedAt: "2026-01-01T00:00:03.000Z",
        recoveredFromTurnId: TURN_ID,
        interruptionReason: null,
        terminalFailure: null,
      },
    ]);
    expect(state.thread.activeTurnId).toBe(recoveryTurnId);
  });

  it("rejects recovery from a non-recoverable Turn", () => {
    const { factory, records } = buildHistoryToStatus("sampling");
    records.push(
      factory.record({ type: "turn.completed", turnId: TURN_ID }),
      factory.record({
        type: "turn.recoveryQueued",
        turnId: turnId("turn-recovery"),
        recoveredFromTurnId: TURN_ID,
      }),
    );

    expect(() => replayThread(records)).toThrow("Recovered Turn must reference a recoverable Turn");
  });

  it("rejects duplicate terminal records and Items after a terminal Turn", () => {
    const first = createRecordFactory();
    const terminalHistory = [
      first.record({ type: "thread.created", configRevision: "config-1" }),
      first.record({ type: "turn.queued", turnId: TURN_ID }),
      first.record({ type: "turn.failed", turnId: TURN_ID, failure: { code: "failed", message: "failed" } }),
    ];
    const duplicateTerminal = [
      ...terminalHistory,
      first.record({ type: "turn.failed", turnId: TURN_ID, failure: { code: "again", message: "again" } }),
    ];
    expect(() => replayThread(duplicateTerminal)).toThrow(`Turn is not active: ${TURN_ID}`);

    const second = createRecordFactory();
    const itemAfterTerminal = [
      second.record({ type: "thread.created", configRevision: "config-1" }),
      second.record({ type: "turn.queued", turnId: TURN_ID }),
      second.record({ type: "turn.failed", turnId: TURN_ID, failure: { code: "failed", message: "failed" } }),
      second.record({
        type: "modelItem.appended",
        item: {
          itemType: "user_message",
          itemId: modelItemId("late-item"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          text: "late",
        },
      }),
    ];
    expect(() => replayThread(itemAfterTerminal)).toThrow(`Turn is not active: ${TURN_ID}`);
  });
});

function buildHistoryToStatus(status: ActiveTurnStatus): {
  factory: ReturnType<typeof createRecordFactory>;
  records: ThreadRecord[];
} {
  const factory = createRecordFactory();
  const records: ThreadRecord[] = [
    factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "turn.queued", turnId: TURN_ID }),
  ];
  if (status === "queued") {
    return { factory, records };
  }
  records.push(factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "queued", to: "preparing" }));
  if (status === "preparing") {
    return { factory, records };
  }
  records.push(
    factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "preparing", to: "sampling" }),
  );
  if (status === "sampling") {
    return { factory, records };
  }
  records.push(factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "sampling", to: status }));
  return { factory, records };
}
