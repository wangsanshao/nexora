import { describe, expect, it } from "vitest";

import { projectCoreEventToPublicDrafts } from "../../../src/application/projection/public-draft-events.js";
import { projectThreadRecordToCoreEvent } from "../../../src/domain/core-events.js";
import { commandRef, commandId, eventId, modelItemId, samplingStepId, threadId, toolCallId, turnId } from "../../../src/domain/model.js";
import type { ThreadRecord } from "../../../src/domain/records.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");

function record(payload: ThreadRecord["payload"]): ThreadRecord {
  return {
    storageSchemaVersion: 1,
    recordId: "record-1" as ThreadRecord["recordId"],
    recordSequence: 1,
    threadId: THREAD_ID,
    recordedAt: "2026-01-01T00:00:00.000Z",
    causationId: commandRef(commandId("command-1")),
    correlationId: "correlation-1" as ThreadRecord["correlationId"],
    payload,
  };
}

describe("public draft projection", () => {
  it("redacts assistant text, tool output payloads, and opaque payloads", () => {
    const events = [
      projectThreadRecordToCoreEvent(
        record({
          type: "agentItem.appended",
          item: {
            itemType: "agentMessage",
            itemId: "agent-1" as never,
            threadId: THREAD_ID,
            turnId: TURN_ID,
            sourceModelItemId: modelItemId("assistant-1"),
            text: "SECRET_ASSISTANT_TEXT",
          },
        }),
        { eventId: eventId("event-1"), activitySequence: 1 },
      ),
      projectThreadRecordToCoreEvent(
        record({
          type: "modelItem.appended",
          item: {
            itemType: "tool_output",
            itemId: modelItemId("tool-output-1"),
            threadId: THREAD_ID,
            turnId: TURN_ID,
            stepId: STEP_ID,
            callId: toolCallId("call-1"),
            callIndex: 0,
            status: "ok",
            output: { secret: "SECRET_TOOL_OUTPUT" },
            outputHash: "sha256:output",
          },
        }),
        { eventId: eventId("event-2"), activitySequence: 2 },
      ),
      projectThreadRecordToCoreEvent(
        record({
          type: "modelItem.appended",
          item: {
            itemType: "provider_opaque_state",
            itemId: modelItemId("opaque-1"),
            threadId: THREAD_ID,
            turnId: TURN_ID,
            stepId: STEP_ID,
            providerItemId: "provider-item-1",
            provider: "openai",
            compatibilityKey: "openai:model:responses",
            payloadVersion: 1,
            payload: { secret: "SECRET_OPAQUE" },
          },
        }),
        { eventId: eventId("event-3"), activitySequence: 3 },
      ),
    ].flatMap(projectCoreEventToPublicDrafts);

    const json = JSON.stringify(events);
    expect(json).not.toContain("SECRET_ASSISTANT_TEXT");
    expect(json).not.toContain("SECRET_TOOL_OUTPUT");
    expect(json).not.toContain("SECRET_OPAQUE");
    expect(json).toContain("sha256:output");
  });

  it("projects steered input as started then completed items without its text", () => {
    const core = projectThreadRecordToCoreEvent(
      record({
        type: "turn.steerQueued",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: modelItemId("model-steer-1"),
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "SECRET_STEER_TEXT",
        },
      }),
      { eventId: eventId("event-steer"), activitySequence: 1 },
    );

    const drafts = projectCoreEventToPublicDrafts(core);
    expect(drafts).toEqual([
      {
        protocol: "nexora.public.draft",
        version: 0,
        type: "model_item",
        itemType: "user_message",
        itemId: "model-steer-1",
        turnId: "turn-1",
        phase: "started",
      },
      {
        protocol: "nexora.public.draft",
        version: 0,
        type: "model_item",
        itemType: "user_message",
        itemId: "model-steer-1",
        turnId: "turn-1",
        phase: "completed",
      },
    ]);
    expect(JSON.stringify(drafts)).not.toContain("SECRET_STEER_TEXT");
  });
});
