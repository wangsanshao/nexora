import { describe, expect, it } from "vitest";

import {
  agentItemId,
  modelItemId,
  samplingStepId,
  toolCallId,
  turnId,
  type ActiveTurnStatus,
} from "../../src/domain/model.js";
import { replayThread, ThreadRecordReducer } from "../../src/domain/reducer.js";
import type { ThreadRecord } from "../../src/domain/records.js";
import {
  createStepSnapshotInput,
  createValidatedStepSnapshot,
} from "../fixtures/step-snapshot-fixture.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "./record-fixture.js";

const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const USER_MODEL_ITEM_ID = modelItemId("model-user-1");
const ASSISTANT_MODEL_ITEM_ID = modelItemId("model-assistant-1");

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

describe("Thread reducer", () => {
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
