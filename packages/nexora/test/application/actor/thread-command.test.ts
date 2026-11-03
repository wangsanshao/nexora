import { describe, expect, expectTypeOf, it } from "vitest";

import {
  isSamplingStepLifecycleCommand,
  threadCommandToRecordPayload,
  threadCommandTurnId,
  type SamplingStepLifecycleCommand,
  type ThreadCommand,
} from "../../../src/application/actor/thread-command.js";
import {
  agentItemId,
  approvalId,
  modelItemId,
  samplingStepId,
  threadId,
  turnId,
} from "../../../src/domain/model.js";
import type { ThreadRecordPayload } from "../../../src/domain/records.js";
import {
  createStepSnapshotInput,
  createValidatedStepSnapshot,
} from "../../fixtures/step-snapshot-fixture.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const MODEL_ITEM_ID = modelItemId("model-item-1");
const STEP_SNAPSHOT = createValidatedStepSnapshot();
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
  threadId: THREAD_ID,
  relativePath: "threads/thread-1/artifacts/sha256/aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bin",
  hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const,
  sizeBytes: 123,
};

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
      {
        type: "samplingStep.start",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: STEP_SNAPSHOT,
      },
      {
        type: "samplingStep.complete",
        turnId: TURN_ID,
        stepId: STEP_ID,
        usage: null,
        requestId: null,
      },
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
      {
        type: "approval.request",
        turnId: TURN_ID,
        approvalId: APPROVAL_ID,
        intentHash: INTENT_HASH,
        summary: APPROVAL_SUMMARY,
      },
      {
        type: "approval.resolve",
        turnId: TURN_ID,
        approvalId: APPROVAL_ID,
        intentHash: INTENT_HASH,
        status: "approved",
        reason: null,
      },
      { type: "artifact.reference", reference: ARTIFACT_REFERENCE },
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
      {
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput(),
      },
      {
        type: "samplingStep.completed",
        turnId: TURN_ID,
        stepId: STEP_ID,
        usage: null,
        requestId: null,
      },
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
      { type: "artifact.referenced", reference: ARTIFACT_REFERENCE },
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
      TURN_ID,
      TURN_ID,
      null,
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

  it("copies artifact references rather than retaining mutable references", () => {
    const reference = { ...ARTIFACT_REFERENCE };
    const command: ThreadCommand = { type: "artifact.reference", reference };
    const payload = threadCommandToRecordPayload(command);
    if (payload.type !== "artifact.referenced") {
      throw new Error("Expected artifact reference conversion");
    }

    (command.reference as { relativePath: string }).relativePath = "mutated";

    expect(payload.reference.relativePath).toBe(ARTIFACT_REFERENCE.relativePath);
  });

  it("maps a complete snapshot to a deeply detached durable value while retaining redundant fields", () => {
    const steerId = modelItemId("steer-1");
    const snapshot = createValidatedStepSnapshot({
      itemIds: [steerId],
      consumedSteerItemIds: [steerId],
    });
    const command: ThreadCommand = {
      type: "samplingStep.start",
      turnId: TURN_ID,
      stepId: STEP_ID,
      ordinal: 2,
      consumedSteerItemIds: [steerId],
      snapshot,
    };

    const payload = threadCommandToRecordPayload(command);
    if (payload.type !== "samplingStep.started" || !payload.snapshot) {
      throw new Error("Expected sampling step start conversion with a snapshot");
    }
    const storedSnapshot = payload.snapshot;

    expect(payload).toEqual({
      type: "samplingStep.started",
      turnId: TURN_ID,
      stepId: STEP_ID,
      ordinal: 2,
      consumedSteerItemIds: [steerId],
      snapshot: createStepSnapshotInput({
        itemIds: [steerId],
        consumedSteerItemIds: [steerId],
      }),
    });
    expect(payload.consumedSteerItemIds).not.toBe(command.consumedSteerItemIds);
    expect(storedSnapshot).not.toBe(snapshot);
    expect(storedSnapshot.model).not.toBe(snapshot.model);
    expect(storedSnapshot.model.parameters).not.toBe(snapshot.model.parameters);
    expect(storedSnapshot.tools.visibleSpecs).not.toBe(snapshot.tools.visibleSpecs);
    expect(storedSnapshot.tools.visibleSpecs[0]?.inputSchema).not.toBe(
      snapshot.tools.visibleSpecs[0]?.inputSchema,
    );
    expect(storedSnapshot.context.fragments).not.toBe(snapshot.context.fragments);
    expect(storedSnapshot.context.fragments[0]).not.toBe(snapshot.context.fragments[0]);
    expect(storedSnapshot.environment.workspaceRoots).not.toBe(
      snapshot.environment.workspaceRoots,
    );
  });

  it("identifies only sampling lifecycle commands", () => {
    const lifecycleCommands: readonly SamplingStepLifecycleCommand[] = [
      {
        type: "samplingStep.start",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: STEP_SNAPSHOT,
      },
      {
        type: "samplingStep.complete",
        turnId: TURN_ID,
        stepId: STEP_ID,
        usage: null,
        requestId: null,
      },
      {
        type: "samplingStep.fail",
        turnId: TURN_ID,
        stepId: STEP_ID,
        failure: { code: "failed", message: "failed" },
      },
    ];

    expect(lifecycleCommands.every(isSamplingStepLifecycleCommand)).toBe(true);
    expect(isSamplingStepLifecycleCommand({ type: "turn.complete", turnId: TURN_ID })).toBe(
      false,
    );
  });

  it("keeps Command and DurableRecord payloads as distinct unions", () => {
    expectTypeOf<ThreadCommand>().not.toMatchTypeOf<ThreadRecordPayload>();
    expectTypeOf<ThreadRecordPayload>().not.toMatchTypeOf<ThreadCommand>();
  });
});
