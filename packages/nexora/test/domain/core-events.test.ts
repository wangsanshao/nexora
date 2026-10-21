import { describe, expect, expectTypeOf, it } from "vitest";

import {
  projectThreadRecordToCoreEvent,
  type CoreEvent,
  type CoreEventPayload,
} from "../../src/domain/core-events.js";
import {
  agentItemId,
  approvalId,
  commandId,
  commandRef,
  eventId,
  recordRef,
  modelItemId,
  samplingStepId,
  turnId,
} from "../../src/domain/model.js";
import { replayThread } from "../../src/domain/reducer.js";
import type { ThreadRecord, ThreadRecordPayload } from "../../src/domain/records.js";
import { createStepSnapshotInput } from "../fixtures/step-snapshot-fixture.js";
import { createRecordFactory } from "./record-fixture.js";

const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const USER_MODEL_ITEM_ID = modelItemId("model-user-1");
const ASSISTANT_MODEL_ITEM_ID = modelItemId("model-assistant-1");
const USER_AGENT_ITEM_ID = agentItemId("agent-user-1");
const APPROVAL_ID = approvalId("approval-1");
const INTENT_HASH = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as const;
const APPROVAL_SUMMARY = { title: "Read file", risk: "read" as const, detailsHash: "sha256:summary" };

describe("CoreEvent projection", () => {
  it("projects every current DurableRecord payload into an independent CoreEvent", () => {
    const factory = createRecordFactory();
    const sensitiveSnapshotSentinel = "SENSITIVE-SNAPSHOT-SENTINEL";
    const payloads: readonly ThreadRecordPayload[] = [
      { type: "thread.created", configRevision: "config-1" },
      { type: "thread.archived" },
      { type: "turn.queued", turnId: TURN_ID },
      {
        type: "turn.steerQueued",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: modelItemId("model-steer-1"),
          threadId: factory.threadId,
          turnId: TURN_ID,
          text: "private steer input",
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
        turnId: turnId("turn-recovery"),
        recoveredFromTurnId: TURN_ID,
      },
      {
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({
          stepId: STEP_ID,
          parameters: { privateSentinel: sensitiveSnapshotSentinel },
          toolInputSchema: { privateSentinel: sensitiveSnapshotSentinel },
          cwd: `/workspace/${sensitiveSnapshotSentinel}`,
          fragmentContent: sensitiveSnapshotSentinel,
          policyRevision: sensitiveSnapshotSentinel,
        }),
      },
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
          itemType: "user_message",
          itemId: USER_MODEL_ITEM_ID,
          threadId: factory.threadId,
          turnId: TURN_ID,
          text: "private model input",
        },
      },
      {
        type: "modelItem.appended",
        item: {
          itemType: "assistant_message",
          itemId: ASSISTANT_MODEL_ITEM_ID,
          threadId: factory.threadId,
          turnId: TURN_ID,
          stepId: STEP_ID,
          text: "private model output",
        },
      },
      {
        type: "agentItem.appended",
        item: {
          itemType: "userMessage",
          itemId: USER_AGENT_ITEM_ID,
          threadId: factory.threadId,
          turnId: TURN_ID,
          sourceModelItemId: USER_MODEL_ITEM_ID,
          text: "public projection",
        },
      },
      {
        type: "approval.requested",
        turnId: TURN_ID,
        approvalId: APPROVAL_ID,
        intentHash: INTENT_HASH,
        intentSchemaVersion: 1,
        summary: APPROVAL_SUMMARY,
      },
      {
        type: "approval.resolved",
        turnId: TURN_ID,
        approvalId: APPROVAL_ID,
        intentHash: INTENT_HASH,
        status: "approved",
        reason: null,
      },
    ];
    const records = payloads.map((payload) => factory.record(payload));
    const events = records.map((record, index) =>
      projectThreadRecordToCoreEvent(record, {
        eventId: eventId(`event-${index + 1}`),
        activitySequence: index + 1,
      }),
    );

    expect(events.map(({ event }) => event.type)).toEqual(payloads.map(({ type }) => type));
    events.forEach((event, index) => {
      const record = records[index]!;
      expect({
        schemaVersion: event.schemaVersion,
        eventId: event.eventId,
        threadId: event.threadId,
        activitySequence: event.activitySequence,
        occurredAt: event.occurredAt,
        causationId: event.causationId,
        correlationId: event.correlationId,
      }).toEqual({
        schemaVersion: 1,
        eventId: `event-${index + 1}`,
        threadId: record.threadId,
        activitySequence: index + 1,
        occurredAt: record.recordedAt,
        causationId: recordRef(record.recordId),
        correlationId: record.correlationId,
      });
    });

    expect(events[10]!.event).toEqual({
      durability: "durable",
      type: "samplingStep.started",
      turnId: TURN_ID,
      stepId: STEP_ID,
      ordinal: 1,
      consumedSteerItemIds: [],
    });
    expect(JSON.stringify(events[10]!.event)).not.toContain(sensitiveSnapshotSentinel);

    const userModelEvent = events[13]!.event;
    const assistantModelEvent = events[14]!.event;
    expect(userModelEvent).toEqual({
      durability: "durable",
      type: "modelItem.appended",
      item: { itemType: "user_message", itemId: USER_MODEL_ITEM_ID, turnId: TURN_ID },
    });
    expect(assistantModelEvent).toEqual({
      durability: "durable",
      type: "modelItem.appended",
      item: {
        itemType: "assistant_message",
        itemId: ASSISTANT_MODEL_ITEM_ID,
        turnId: TURN_ID,
        stepId: STEP_ID,
      },
    });
    expect(JSON.stringify([userModelEvent, assistantModelEvent])).not.toContain("private model");

    expect(events.at(-2)!.event).toEqual({
      durability: "durable",
      type: "approval.requested",
      turnId: TURN_ID,
      approvalId: APPROVAL_ID,
      intentHash: INTENT_HASH,
      intentSchemaVersion: 1,
      summary: APPROVAL_SUMMARY,
    });
    expect(events.at(-1)!.event).toEqual({
      durability: "durable",
      type: "approval.resolved",
      turnId: TURN_ID,
      approvalId: APPROVAL_ID,
      intentHash: INTENT_HASH,
      status: "approved",
      reason: null,
    });
    expect(JSON.stringify([events.at(-2)!.event, events.at(-1)!.event])).not.toContain("private");
  });

  it("copies mutable record values instead of retaining input references", () => {
    const factory = createRecordFactory();
    const failureRecord = factory.record({
      type: "turn.failed",
      turnId: TURN_ID,
      failure: { code: "failed", message: "before" },
    });
    const itemRecord = factory.record({
      type: "agentItem.appended",
      item: {
        itemType: "userMessage",
        itemId: USER_AGENT_ITEM_ID,
        threadId: factory.threadId,
        turnId: TURN_ID,
        sourceModelItemId: USER_MODEL_ITEM_ID,
        text: "before",
      },
    });
    const failureEvent = projectThreadRecordToCoreEvent(failureRecord, {
      eventId: eventId("event-failure"),
      activitySequence: 1,
    });
    const itemEvent = projectThreadRecordToCoreEvent(itemRecord, {
      eventId: eventId("event-item"),
      activitySequence: 2,
    });

    if (failureRecord.payload.type !== "turn.failed" || itemRecord.payload.type !== "agentItem.appended") {
      throw new Error("Expected mutable projection fixtures");
    }
    (failureRecord.payload.failure as { message: string }).message = "after";
    (itemRecord.payload.item as { text: string }).text = "after";

    expect(failureEvent.event).toEqual({
      durability: "durable",
      type: "turn.failed",
      turnId: TURN_ID,
      failure: { code: "failed", message: "before" },
    });
    expect(itemEvent.event).toEqual({
      durability: "durable",
      type: "agentItem.appended",
      item: {
        itemType: "userMessage",
        itemId: USER_AGENT_ITEM_ID,
        turnId: TURN_ID,
        sourceModelItemId: USER_MODEL_ITEM_ID,
        text: "before",
      },
    });
  });

  it("keeps ephemeral activity outside replay and recordSequence", () => {
    const factory = createRecordFactory();
    const records = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "thread.archived" }),
    ];
    const baseline = replayThread(records);
    const projected = records.map((record, index) =>
      projectThreadRecordToCoreEvent(record, {
        eventId: eventId(`event-durable-${index + 1}`),
        activitySequence: index === 0 ? 1 : 4,
      }),
    );
    const ephemeral: CoreEvent = {
      schemaVersion: 1,
      eventId: eventId("event-delta"),
      threadId: factory.threadId,
      turnId: TURN_ID,
      itemId: USER_AGENT_ITEM_ID,
      activitySequence: 2,
      occurredAt: "2026-01-01T00:00:00.500Z",
      causationId: commandRef(commandId("command-stream")),
      correlationId: records[0]!.correlationId,
      event: {
        durability: "ephemeral",
        type: "agentMessage.delta",
        itemId: USER_AGENT_ITEM_ID,
        turnId: TURN_ID,
        delta: "temporary",
      },
    };
    const injected = ephemeral as unknown as ThreadRecord;

    expect(() => replayThread([records[0]!, injected, records[1]!])).toThrow(
      "recordSequence must be a positive safe integer",
    );
    expect(() => replayThread([records[0]!, injected, injected, records[1]!])).toThrow(
      "recordSequence must be a positive safe integer",
    );
    expect(replayThread(records)).toEqual(baseline);
    expect(records.map(({ recordSequence }) => recordSequence)).toEqual([1, 2]);
    expect([projected[0]!, ephemeral, projected[1]!].map(({ activitySequence }) => activitySequence)).toEqual([
      1, 2, 4,
    ]);
  });

  it("keeps CoreEvent and ephemeral deltas outside the DurableRecord type", () => {
    expectTypeOf<CoreEvent>().not.toMatchTypeOf<ThreadRecord>();
    expectTypeOf<ThreadRecordPayload>().not.toMatchTypeOf<CoreEventPayload>();
    expectTypeOf<Extract<ThreadRecordPayload, { type: "agentMessage.delta" }>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<ThreadRecordPayload, { type: "reasoningSummary.delta" }>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<ThreadRecordPayload, { type: "command.outputDelta" }>>().toEqualTypeOf<never>();
  });

  it("rejects invalid activitySequence values", () => {
    const factory = createRecordFactory();
    const record = factory.record({ type: "thread.created", configRevision: "config-1" });

    expect(() =>
      projectThreadRecordToCoreEvent(record, {
        eventId: eventId("event-invalid"),
        activitySequence: 0,
      }),
    ).toThrow("activitySequence must be a positive safe integer");
  });
});
