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
import { createRecordFactory, FIXTURE_THREAD_ID } from "./record-fixture.js";

const TURN_ID = turnId("turn-1");

function activeState(): ThreadState {
  const factory = createRecordFactory();
  return replayThread([
    factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "turn.queued", turnId: TURN_ID }),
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
          consumedSteerItemIds: [],
          status: "active",
          startedAt: "2026-01-01T00:00:02.000Z",
          startedRecordSequence: 3,
          endedAt: null,
          terminalRecordSequence: null,
          terminalFailure: null,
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
          consumedSteerItemIds: [],
          status: "active",
          startedAt: "2026-01-01T00:00:03.000Z",
          startedRecordSequence: 4,
          endedAt: null,
          terminalRecordSequence: null,
          terminalFailure: null,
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
