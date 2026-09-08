import { describe, expect, expectTypeOf, it } from "vitest";

import {
  threadCommandToRecordPayload,
  threadCommandTurnId,
  type ThreadCommand,
} from "../../../src/application/actor/thread-command.js";
import {
  agentItemId,
  modelItemId,
  samplingStepId,
  threadId,
  turnId,
} from "../../../src/domain/model.js";
import type { ThreadRecordPayload } from "../../../src/domain/records.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const MODEL_ITEM_ID = modelItemId("model-item-1");

describe("ThreadCommand", () => {
  it("maps every current command to an independent DurableRecord payload", () => {
    const commands: readonly ThreadCommand[] = [
      { type: "thread.create", configRevision: "config-1" },
      { type: "thread.archive" },
      { type: "turn.queue", turnId: TURN_ID },
      {
        type: "turn.steer",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: modelItemId("steer-1"),
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "steer",
        },
      },
      { type: "turn.changePhase", turnId: TURN_ID, from: "queued", to: "preparing" },
      { type: "turn.complete", turnId: TURN_ID },
      { type: "turn.fail", turnId: TURN_ID, failure: { code: "failed", message: "failed" } },
      { type: "turn.interrupt", turnId: TURN_ID, reason: "user" },
      {
        type: "turn.markRecoverable",
        turnId: TURN_ID,
        failure: { code: "uncertain", message: "unknown outcome" },
        interruptionReason: null,
      },
      {
        type: "turn.queueRecovery",
        turnId: turnId("turn-recovery"),
        recoveredFromTurnId: TURN_ID,
      },
      { type: "samplingStep.start", turnId: TURN_ID, stepId: STEP_ID, ordinal: 1, consumedSteerItemIds: [] },
      { type: "samplingStep.complete", turnId: TURN_ID, stepId: STEP_ID },
      {
        type: "samplingStep.fail",
        turnId: TURN_ID,
        stepId: STEP_ID,
        failure: { code: "failed", message: "failed" },
      },
      {
        type: "modelItem.append",
        item: {
          itemType: "assistant_message",
          itemId: MODEL_ITEM_ID,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          stepId: STEP_ID,
          text: "assistant",
        },
      },
      {
        type: "agentItem.append",
        item: {
          itemType: "agentMessage",
          itemId: agentItemId("agent-item-1"),
          threadId: THREAD_ID,
          turnId: TURN_ID,
          sourceModelItemId: MODEL_ITEM_ID,
          text: "assistant",
        },
      },
    ];

    expect(commands.map(threadCommandToRecordPayload)).toEqual([
      { type: "thread.created", configRevision: "config-1" },
      { type: "thread.archived" },
      { type: "turn.queued", turnId: TURN_ID },
      {
        type: "turn.steerQueued",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: "steer-1",
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "steer",
        },
      },
      { type: "turn.phaseChanged", turnId: TURN_ID, from: "queued", to: "preparing" },
      { type: "turn.completed", turnId: TURN_ID },
      { type: "turn.failed", turnId: TURN_ID, failure: { code: "failed", message: "failed" } },
      { type: "turn.interrupted", turnId: TURN_ID, reason: "user" },
      {
        type: "turn.recoverable",
        turnId: TURN_ID,
        failure: { code: "uncertain", message: "unknown outcome" },
        interruptionReason: null,
      },
      {
        type: "turn.recoveryQueued",
        turnId: "turn-recovery",
        recoveredFromTurnId: TURN_ID,
      },
      { type: "samplingStep.started", turnId: TURN_ID, stepId: STEP_ID, ordinal: 1, consumedSteerItemIds: [] },
      { type: "samplingStep.completed", turnId: TURN_ID, stepId: STEP_ID },
      {
        type: "samplingStep.failed",
        turnId: TURN_ID,
        stepId: STEP_ID,
        failure: { code: "failed", message: "failed" },
      },
      {
        type: "modelItem.appended",
        item: {
          itemType: "assistant_message",
          itemId: MODEL_ITEM_ID,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          stepId: STEP_ID,
          text: "assistant",
        },
      },
      {
        type: "agentItem.appended",
        item: {
          itemType: "agentMessage",
          itemId: "agent-item-1",
          threadId: THREAD_ID,
          turnId: TURN_ID,
          sourceModelItemId: MODEL_ITEM_ID,
          text: "assistant",
        },
      },
    ]);
    expect(commands.map(threadCommandTurnId)).toEqual([
      null,
      null,
      TURN_ID,
      TURN_ID,
      TURN_ID,
      TURN_ID,
      TURN_ID,
      TURN_ID,
      TURN_ID,
      "turn-recovery",
      TURN_ID,
      TURN_ID,
      TURN_ID,
      TURN_ID,
      TURN_ID,
    ]);
  });

  it("copies nested command data rather than retaining mutable references", () => {
    const command: ThreadCommand = {
      type: "turn.fail",
      turnId: TURN_ID,
      failure: { code: "failed", message: "before" },
    };
    const payload = threadCommandToRecordPayload(command);
    if (command.type !== "turn.fail" || payload.type !== "turn.failed") {
      throw new Error("Expected failure conversion");
    }

    (command.failure as { message: string }).message = "after";

    expect(payload.failure).toEqual({ code: "failed", message: "before" });
  });

  it("keeps Command and DurableRecord payloads as distinct unions", () => {
    expectTypeOf<ThreadCommand>().not.toMatchTypeOf<ThreadRecordPayload>();
    expectTypeOf<ThreadRecordPayload>().not.toMatchTypeOf<ThreadCommand>();
  });
});
