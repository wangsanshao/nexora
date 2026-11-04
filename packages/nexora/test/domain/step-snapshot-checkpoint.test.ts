import { describe, expect, it } from "vitest";

import { createCompactionSummary } from "../../src/application/agent/context-summarizer.js";
import { createCompactionCheckpoint } from "../../src/domain/compaction.js";
import { checkThreadInvariants } from "../../src/domain/invariants.js";
import { replayThread } from "../../src/domain/reducer.js";
import { modelItemId, recordId, samplingStepId, threadId, turnId, type CompactionCheckpoint } from "../../src/domain/model.js";
import type { ThreadRecord } from "../../src/domain/records.js";
import { parseStoredStepSnapshot, type StepSnapshot } from "../../src/domain/step-snapshot.js";
import { createRecordFactory } from "./record-fixture.js";
import { createStepSnapshotInput } from "../fixtures/step-snapshot-fixture.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const ZERO_HASH = `sha256:${"0".repeat(64)}`;

interface Fixture {
  readonly records: ThreadRecord[];
  readonly checkpoint: CompactionCheckpoint;
  readonly firstItemId: ReturnType<typeof modelItemId>;
  readonly retainedItemId: ReturnType<typeof modelItemId>;
}

function snapshotFor(checkpointId: string | null, itemIds: readonly ReturnType<typeof modelItemId>[]): StepSnapshot {
  const base = createStepSnapshotInput({ stepId: STEP_ID, itemIds });
  return { ...base, context: { ...base.context, compactionCheckpointId: checkpointId } };
}

function fixture(): Fixture {
  const factory = createRecordFactory();
  const firstItemId = modelItemId("m1");
  const retainedItemId = modelItemId("m2");
  const checkpoint = createCompactionCheckpoint({
    threadId: THREAD_ID,
    previousCheckpointId: null,
    reason: "context_limit",
    phase: "pre_turn",
    sourceRecordSequence: 4,
    retainedItemIds: [retainedItemId],
    droppedItemIds: [firstItemId],
    strategy: "drop_oldest",
    tokenAccounting: { estimatedTokensBefore: 200, estimatedTokensAfter: 80, targetTokens: 100 },
  });
  const records: ThreadRecord[] = [
    factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "turn.queued", turnId: TURN_ID }),
    factory.record({
      type: "modelItem.appended",
      item: { itemType: "user_message", itemId: firstItemId, threadId: THREAD_ID, turnId: TURN_ID, text: "old" },
    }),
    factory.record({
      type: "modelItem.appended",
      item: { itemType: "user_message", itemId: retainedItemId, threadId: THREAD_ID, turnId: TURN_ID, text: "new" },
    }),
    factory.record({ type: "context.compacted", checkpoint }),
    factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "queued", to: "preparing" }),
    factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "preparing", to: "sampling" }),
  ];
  return { records, checkpoint, firstItemId, retainedItemId };
}

let stepRecordSequence = 0;

/** Appends the step at the next sequence without consuming the shared record factory. */
function withStep(records: readonly ThreadRecord[], snapshot: StepSnapshot): ThreadRecord[] {
  const last = records.at(-1)!;
  stepRecordSequence += 1;
  const record: ThreadRecord = {
    storageSchemaVersion: 1,
    recordId: recordId(`step-record-${stepRecordSequence}`),
    recordSequence: last.recordSequence + 1,
    threadId: last.threadId,
    recordedAt: last.recordedAt,
    causationId: last.causationId,
    correlationId: last.correlationId,
    payload: {
      type: "samplingStep.started",
      turnId: TURN_ID,
      stepId: STEP_ID,
      ordinal: 1,
      consumedSteerItemIds: [],
      snapshot,
    },
  };
  return [...records, record];
}

describe("StepSnapshot compaction checkpoint references", () => {
  it("requires the summary fragment for a summarized checkpoint", () => {
    const factory = createRecordFactory();
    const itemId = modelItemId("m1");
    const summary = createCompactionSummary("summary text", 2, [itemId]);
    const checkpoint = createCompactionCheckpoint({
      threadId: THREAD_ID,
      previousCheckpointId: null,
      reason: "context_limit",
      phase: "pre_turn",
      sourceRecordSequence: 3,
      retainedItemIds: [itemId],
      droppedItemIds: [],
      strategy: "summarized",
      summary,
      tokenAccounting: { estimatedTokensBefore: 100, estimatedTokensAfter: 20, targetTokens: 50 },
    });
    const records: ThreadRecord[] = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: TURN_ID }),
      factory.record({
        type: "modelItem.appended",
        item: { itemType: "user_message", itemId, threadId: THREAD_ID, turnId: TURN_ID, text: "kept" },
      }),
      factory.record({ type: "context.compacted", checkpoint }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "queued", to: "preparing" }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "preparing", to: "sampling" }),
    ];
    const withoutFragment = snapshotFor(checkpoint.checkpointId, [itemId]);

    expect(() => replayThread(withStep(records, withoutFragment))).toThrow("compaction summary fragment");

    const withFragment: StepSnapshot = {
      ...withoutFragment,
      context: {
        ...withoutFragment.context,
        fragments: [{
          key: `compaction_summary:${checkpoint.checkpointId}`,
          role: "system",
          priority: 0,
          content: summary.text,
          contentHash: summary.sha256,
        }],
      },
    };
    const state = replayThread(withStep(records, withFragment));
    expect(state.checkpoints[0]?.summary?.text).toBe("summary text");
    expect(checkThreadInvariants(state)).toEqual([]);
  });

  it("accepts a snapshot whose context equals the checkpoint retained window", () => {
    const { records, checkpoint, retainedItemId } = fixture();
    const state = replayThread(withStep(records, snapshotFor(checkpoint.checkpointId, [retainedItemId])));

    expect(state.samplingSteps[0]?.snapshot.context.compactionCheckpointId).toBe(checkpoint.checkpointId);
    expect(checkThreadInvariants(state)).toEqual([]);
  });

  it("requires retained items plus every later item preceding the step, without resurrecting dropped history", () => {
    const { records, checkpoint, firstItemId, retainedItemId } = fixture();
    const newItemId = modelItemId("post-checkpoint");
    const last = records.at(-1)!;
    const appended: ThreadRecord = { ...last, recordId: recordId("post-checkpoint-record"), recordSequence: last.recordSequence + 1,
      payload: { type: "modelItem.appended", item: { itemType: "user_message", itemId: newItemId,
        threadId: THREAD_ID, turnId: TURN_ID, text: "later input" } } };
    const prefix = [...records, appended];
    expect(() => replayThread(withStep(prefix, snapshotFor(checkpoint.checkpointId, [retainedItemId])))).toThrow("must match");
    expect(() => replayThread(withStep(prefix, snapshotFor(checkpoint.checkpointId, [firstItemId, retainedItemId, newItemId])))).toThrow("must match");
    const valid = withStep(prefix, snapshotFor(checkpoint.checkpointId, [retainedItemId, newItemId]));
    const later: ThreadRecord = { ...appended, recordId: recordId("after-step-record"), recordSequence: valid.at(-1)!.recordSequence + 1,
      payload: { type: "modelItem.appended", item: { itemType: "user_message", itemId: modelItemId("after-step"),
        threadId: THREAD_ID, turnId: TURN_ID, text: "not in this snapshot" } } };
    const state = replayThread([...valid, later]);
    expect(checkThreadInvariants(state)).toEqual([]);
  });

  it("rejects a snapshot that references an unknown checkpoint", () => {
    const { records, retainedItemId } = fixture();

    expect(() => replayThread(withStep(records, snapshotFor(ZERO_HASH, [retainedItemId])))).toThrow(
      "unknown compaction checkpoint",
    );
  });

  it("rejects a snapshot whose context does not match the retained window", () => {
    const { records, checkpoint, firstItemId } = fixture();

    expect(() => replayThread(withStep(records, snapshotFor(checkpoint.checkpointId, [firstItemId])))).toThrow(
      "must match its compaction checkpoint retained items",
    );
  });

  it("rejects a snapshot that references a checkpoint recorded later", () => {
    const factory = createRecordFactory();
    const retainedItemId = modelItemId("m1");
    const checkpoint = createCompactionCheckpoint({
      threadId: THREAD_ID,
      previousCheckpointId: null,
      reason: "context_limit",
      phase: "pre_turn",
      sourceRecordSequence: 2,
      retainedItemIds: [retainedItemId],
      droppedItemIds: [],
      strategy: "drop_oldest",
      tokenAccounting: { estimatedTokensBefore: 100, estimatedTokensAfter: 100, targetTokens: 100 },
    });
    const records: ThreadRecord[] = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: TURN_ID }),
      factory.record({
        type: "modelItem.appended",
        item: { itemType: "user_message", itemId: retainedItemId, threadId: THREAD_ID, turnId: TURN_ID, text: "new" },
      }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "queued", to: "preparing" }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "preparing", to: "sampling" }),
      factory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: snapshotFor(checkpoint.checkpointId, [retainedItemId]),
      }),
      factory.record({ type: "context.compacted", checkpoint }),
    ];

    expect(() => replayThread(records)).toThrow("unknown compaction checkpoint");
  });

  it("reports tampered snapshot references through invariants", () => {
    const { records, checkpoint, retainedItemId } = fixture();
    const state = replayThread(withStep(records, snapshotFor(checkpoint.checkpointId, [retainedItemId])));
    const step = state.samplingSteps[0]!;

    const unknownCheckpoint = parseStoredStepSnapshot(snapshotFor(ZERO_HASH, [retainedItemId]));
    const unknownState = { ...state, samplingSteps: [{ ...step, snapshot: unknownCheckpoint }] };
    expect(checkThreadInvariants(unknownState).map((violation) => violation.code)).toContain("step.snapshotCheckpointMismatch");

    const emptyWindow = parseStoredStepSnapshot(snapshotFor(checkpoint.checkpointId, []));
    const mismatchState = { ...state, samplingSteps: [{ ...step, snapshot: emptyWindow }] };
    expect(checkThreadInvariants(mismatchState).map((violation) => violation.code)).toContain("step.snapshotCheckpointMismatch");
  });
});
