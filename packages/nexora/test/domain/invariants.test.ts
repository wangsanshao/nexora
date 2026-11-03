import { describe, expect, it } from "vitest";

import { checkThreadInvariants } from "../../src/domain/invariants.js";
import {
  agentItemId,
  modelItemId,
  samplingStepId,
  turnId,
  type ThreadState,
} from "../../src/domain/model.js";
import { replayThread } from "../../src/domain/reducer.js";
import {
  createStepSnapshotInput,
  createValidatedStepSnapshot,
} from "../fixtures/step-snapshot-fixture.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "./record-fixture.js";

const TURN_ID = turnId("turn-1");

function activeState(): ThreadState {
  const factory = createRecordFactory();
  return replayThread([
    factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "turn.queued", turnId: TURN_ID }),
  ]);
}

function activeStepState(): ThreadState {
  const factory = createRecordFactory();
  const stepId = samplingStepId("step-1");
  const initialItemId = modelItemId("initial-user");
  const steerItemId = modelItemId("steer-1");
  return replayThread([
    factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "turn.queued", turnId: TURN_ID }),
    factory.record({
      type: "modelItem.appended",
      item: {
        itemType: "user_message",
        itemId: initialItemId,
        threadId: FIXTURE_THREAD_ID,
        turnId: TURN_ID,
        text: "Initial request",
      },
    }),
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
        text: "Steer",
      },
    }),
    factory.record({
      type: "samplingStep.started",
      turnId: TURN_ID,
      stepId,
      ordinal: 1,
      consumedSteerItemIds: [steerItemId],
      snapshot: createStepSnapshotInput({
        stepId,
        itemIds: [initialItemId, steerItemId],
        consumedSteerItemIds: [steerItemId],
      }),
    }),
  ]);
}

function violationCodes(state: ThreadState): string[] {
  return checkThreadInvariants(state).map(({ code }) => code);
}

describe("Thread invariants", () => {
  it("accepts a valid projection", () => {
    expect(checkThreadInvariants(activeState())).toEqual([]);
  });

  it("detects archived and active Turn contradictions", () => {
    const state = activeState();
    const corrupted: ThreadState = {
      ...state,
      thread: {
        ...state.thread,
        lifecycle: "archived",
        archivedAt: "2026-01-01T00:00:02.000Z",
      },
    };
    expect(violationCodes(corrupted)).toEqual([
      "thread.archivedHasActiveTurn",
    ]);
  });

  it("detects dangling activeTurnId and duplicate Turn IDs", () => {
    const state = activeState();
    const dangling: ThreadState = {
      ...state,
      thread: { ...state.thread, activeTurnId: turnId("missing") },
    };
    expect(violationCodes(dangling)).toEqual(["thread.invalidActiveTurnId"]);

    const duplicate: ThreadState = { ...state, turns: [...state.turns, state.turns[0]!] };
    expect(violationCodes(duplicate)).toContain("turn.duplicateId");
    expect(violationCodes(duplicate)).toContain("thread.multipleActiveTurns");
  });

  it("detects invalid SamplingStep ordinals and terminal failures", () => {
    const state = activeState();
    const corrupted: ThreadState = {
      ...state,
      thread: { ...state.thread, activeTurnId: null, lastRecordSequence: 3 },
      turns: [
        {
          ...state.turns[0]!,
          status: "failed",
          terminalFailure: null,
        },
      ],
      samplingSteps: [
        {
          id: samplingStepId("step-2"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          ordinal: 2,
          snapshot: createValidatedStepSnapshot({ stepId: samplingStepId("step-2") }),
          consumedSteerItemIds: [],
          status: "active",
          startedAt: "2026-01-01T00:00:02.000Z",
          startedRecordSequence: 3,
          endedAt: null,
          terminalRecordSequence: null,
          terminalFailure: null,
          usage: null,
          requestId: null,
        },
      ],
    };
    expect(violationCodes(corrupted)).toEqual([
      "turn.failedWithoutFailure",
      "step.ordinalGap",
      "turn.terminalHasActiveStep",
    ]);
  });

  it("detects a ModelItem ordered before its SamplingStep", () => {
    const state = activeState();
    const stepId = samplingStepId("step-1");
    const corrupted: ThreadState = {
      ...state,
      thread: { ...state.thread, lastRecordSequence: 4 },
      turns: [{ ...state.turns[0]!, status: "sampling" }],
      samplingSteps: [
        {
          id: stepId,
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          ordinal: 1,
          snapshot: createValidatedStepSnapshot({ stepId }),
          consumedSteerItemIds: [],
          status: "active",
          startedAt: "2026-01-01T00:00:03.000Z",
          startedRecordSequence: 4,
          endedAt: null,
          terminalRecordSequence: null,
          terminalFailure: null,
          usage: null,
          requestId: null,
        },
      ],
      modelItems: [
        {
          type: "assistant_message",
          id: modelItemId("early-model-item"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          stepId,
          appendedRecordSequence: 3,
          text: "early",
        },
      ],
    };
    expect(violationCodes(corrupted)).toEqual(["modelItem.beforeStep"]);
  });

  it("requires SamplingStep snapshots to retain validated identity", () => {
    const state = activeStepState();
    const step = state.samplingSteps[0]!;
    const corrupted: ThreadState = {
      ...state,
      samplingSteps: [
        { ...step, snapshot: structuredClone(step.snapshot) as typeof step.snapshot },
      ],
    };

    expect(violationCodes(corrupted)).toEqual(["step.invalidSnapshot"]);
  });

  it("detects StepSnapshot identity, consumed IDs, context order, and future references", () => {
    const state = activeStepState();
    const step = state.samplingSteps[0]!;
    const [initialItem, steerItem] = state.modelItems;

    const wrongId: ThreadState = {
      ...state,
      samplingSteps: [
        {
          ...step,
          snapshot: createValidatedStepSnapshot({
            stepId: samplingStepId("another-step"),
            itemIds: [initialItem!.id, steerItem!.id],
            consumedSteerItemIds: [steerItem!.id],
          }),
        },
      ],
    };
    expect(violationCodes(wrongId)).toEqual(["step.snapshotIdMismatch"]);

    const wrongConsumed: ThreadState = {
      ...state,
      samplingSteps: [
        {
          ...step,
          snapshot: createValidatedStepSnapshot({
            stepId: step.id,
            itemIds: [initialItem!.id, steerItem!.id],
            consumedSteerItemIds: [],
          }),
        },
      ],
    };
    expect(violationCodes(wrongConsumed)).toEqual(["step.snapshotConsumedSteerMismatch"]);

    const wrongOrder: ThreadState = {
      ...state,
      samplingSteps: [
        {
          ...step,
          snapshot: createValidatedStepSnapshot({
            stepId: step.id,
            itemIds: [steerItem!.id, initialItem!.id],
            consumedSteerItemIds: [steerItem!.id],
          }),
        },
      ],
    };
    expect(violationCodes(wrongOrder)).toEqual(["step.snapshotContextOrder"]);

    const futureItem = {
      type: "user_message" as const,
      id: modelItemId("future-user"),
      threadId: FIXTURE_THREAD_ID,
      turnId: TURN_ID,
      appendedRecordSequence: 8,
      text: "Future input",
    };
    const futureReference: ThreadState = {
      ...state,
      thread: { ...state.thread, lastRecordSequence: 8 },
      samplingSteps: [
        {
          ...step,
          snapshot: createValidatedStepSnapshot({
            stepId: step.id,
            itemIds: [initialItem!.id, steerItem!.id, futureItem.id],
            consumedSteerItemIds: [steerItem!.id],
          }),
        },
      ],
      modelItems: [...state.modelItems, futureItem],
    };
    expect(violationCodes(futureReference)).toEqual(["step.snapshotFutureContextItem"]);
  });

  it("validates consumed steer ownership and sequence without pinning historical config revisions", () => {
    const state = activeStepState();
    expect(
      violationCodes({
        ...state,
        thread: { ...state.thread, configRevision: "config-2" },
      }),
    ).toEqual([]);

    const steer = state.modelItems[1]!;
    const wrongTurn: ThreadState = {
      ...state,
      modelItems: [
        state.modelItems[0]!,
        { ...steer, turnId: turnId("another-turn") },
      ],
    };
    expect(violationCodes(wrongTurn)).toEqual([
      "step.invalidConsumedSteer",
      "modelItem.invalidTurn",
    ]);
  });

  it("detects AgentItem source and type mismatches", () => {
    const state = activeState();
    const sourceId = modelItemId("model-user-1");
    const withModel: ThreadState = {
      ...state,
      thread: { ...state.thread, lastRecordSequence: 5 },
      modelItems: [
        {
          type: "user_message",
          id: sourceId,
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          appendedRecordSequence: 3,
          text: "hello",
        },
      ],
      agentItems: [
        {
          type: "agentMessage",
          id: agentItemId("agent-1"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          sourceModelItemId: sourceId,
          appendedRecordSequence: 4,
          text: "hello",
        },
        {
          type: "userMessage",
          id: agentItemId("agent-2"),
          threadId: FIXTURE_THREAD_ID,
          turnId: TURN_ID,
          sourceModelItemId: modelItemId("missing"),
          appendedRecordSequence: 5,
          text: "missing",
        },
      ],
    };
    expect(violationCodes(withModel)).toEqual([
      "agentItem.projectionMismatch",
      "agentItem.invalidSource",
    ]);
  });
});
