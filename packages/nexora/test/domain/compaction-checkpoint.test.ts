import { describe, expect, it } from "vitest";

import {
  computeCompactionBaselineHash,
  computeCompactionCheckpointId,
  createCompactionCheckpoint,
} from "../../src/domain/compaction.js";
import { hashText } from "../../src/domain/canonical-hash.js";
import { checkThreadInvariants } from "../../src/domain/invariants.js";
import { ThreadRecordReducer, cloneThreadState, replayThread } from "../../src/domain/reducer.js";
import { modelItemId, recordId, samplingStepId, threadId, turnId, type CompactionCheckpoint, type ModelItemId } from "../../src/domain/model.js";
import type { ThreadRecord } from "../../src/domain/records.js";
import { createRecordFactory } from "./record-fixture.js";
import { createStepSnapshotInput } from "../fixtures/step-snapshot-fixture.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const ZERO_HASH = `sha256:${"0".repeat(64)}`;
let checkpointRecordSequence = 0;

function fixture(): { readonly records: ThreadRecord[]; readonly itemIds: ModelItemId[]; readonly factory: ReturnType<typeof createRecordFactory> } {
  const factory = createRecordFactory();
  const itemIds = [modelItemId("m1"), modelItemId("m2"), modelItemId("m3")];
  const records: ThreadRecord[] = [
    factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "turn.queued", turnId: TURN_ID }),
    ...itemIds.map((itemId, index) =>
      factory.record({
        type: "modelItem.appended",
        item: { itemType: "user_message", itemId, threadId: THREAD_ID, turnId: TURN_ID, text: `text-${index}` },
      }),
    ),
  ];
  return { records, itemIds, factory };
}

function checkpointFor(itemIds: readonly ModelItemId[]): CompactionCheckpoint {
  return createCompactionCheckpoint({
    threadId: THREAD_ID,
    previousCheckpointId: null,
    reason: "context_limit",
    phase: "pre_turn",
    sourceRecordSequence: 5,
    retainedItemIds: [itemIds[2]!],
    droppedItemIds: [itemIds[0]!, itemIds[1]!],
    strategy: "drop_oldest",
    tokenAccounting: { estimatedTokensBefore: 300, estimatedTokensAfter: 100, targetTokens: 150 },
  });
}

/** Appends the checkpoint at the next sequence without consuming the shared record factory. */
function applyCheckpoint(records: readonly ThreadRecord[], checkpoint: CompactionCheckpoint): ThreadRecordReducer {
  const reducer = new ThreadRecordReducer();
  for (const record of records) {
    reducer.apply(record);
  }
  const last = records.at(-1)!;
  checkpointRecordSequence += 1;
  reducer.apply({
    storageSchemaVersion: 1,
    recordId: recordId(`checkpoint-record-${checkpointRecordSequence}`),
    recordSequence: last.recordSequence + 1,
    threadId: last.threadId,
    recordedAt: last.recordedAt,
    causationId: last.causationId,
    correlationId: last.correlationId,
    payload: { type: "context.compacted", checkpoint },
  });
  return reducer;
}

describe("CompactionCheckpoint", () => {
  it("derives deterministic IDs and baseline hashes", () => {
    const { itemIds } = fixture();
    const first = checkpointFor(itemIds);
    const second = checkpointFor(itemIds);

    expect(second).toEqual(first);
    expect(first.checkpointId).toBe(
      computeCompactionCheckpointId({
        threadId: THREAD_ID,
        sourceRecordSequence: 5,
        strategy: "drop_oldest",
        retainedItemIds: [itemIds[2]!],
      }),
    );
    expect(first.baselineHash).toBe(
      computeCompactionBaselineHash({
        sourceRecordSequence: 5,
        retainedItemIds: [itemIds[2]!],
        droppedItemIds: [itemIds[0]!, itemIds[1]!],
        tokenAccounting: { estimatedTokensBefore: 300, estimatedTokensAfter: 100, targetTokens: 150 },
      }),
    );

    const differentWindow = createCompactionCheckpoint({
      threadId: THREAD_ID,
      previousCheckpointId: null,
      reason: "context_limit",
      phase: "pre_turn",
      sourceRecordSequence: 5,
      retainedItemIds: [itemIds[1]!, itemIds[2]!],
      droppedItemIds: [itemIds[0]!],
      strategy: "drop_oldest",
      tokenAccounting: { estimatedTokensBefore: 300, estimatedTokensAfter: 200, targetTokens: 250 },
    });
    expect(differentWindow.checkpointId).not.toBe(first.checkpointId);
    expect(differentWindow.baselineHash).not.toBe(first.baselineHash);
  });

  it("applies a checkpoint record and keeps replay invariants clean", () => {
    const { records, itemIds, factory } = fixture();
    const checkpoint = checkpointFor(itemIds);
    const replay = replayThread([...records, factory.record({ type: "context.compacted", checkpoint })]);

    expect(replay.checkpoints).toEqual([checkpoint]);
    expect(checkThreadInvariants(replay)).toEqual([]);
    expect(cloneThreadState(replay).checkpoints).toEqual([checkpoint]);
  });

  it("chains a second checkpoint onto the previous one", () => {
    const { records, itemIds, factory } = fixture();
    const first = checkpointFor(itemIds);
    const second = createCompactionCheckpoint({
      threadId: THREAD_ID,
      previousCheckpointId: first.checkpointId,
      reason: "context_limit",
      phase: "pre_turn",
      sourceRecordSequence: 6,
      retainedItemIds: [itemIds[2]!],
      droppedItemIds: [itemIds[0]!, itemIds[1]!],
      strategy: "drop_oldest",
      tokenAccounting: { estimatedTokensBefore: 200, estimatedTokensAfter: 80, targetTokens: 100 },
    });
    const state = replayThread([
      ...records,
      factory.record({ type: "context.compacted", checkpoint: first }),
      factory.record({ type: "context.compacted", checkpoint: second }),
    ]);

    expect(state.checkpoints.map((checkpoint) => checkpoint.checkpointId)).toEqual([first.checkpointId, second.checkpointId]);
    expect(checkThreadInvariants(state)).toEqual([]);
  });

  it("rejects tampered IDs and baseline hashes", () => {
    const { records, itemIds } = fixture();
    const checkpoint = checkpointFor(itemIds);

    expect(() => applyCheckpoint(records, { ...checkpoint, checkpointId: ZERO_HASH })).toThrow("ID does not match");
    expect(() => applyCheckpoint(records, { ...checkpoint, baselineHash: ZERO_HASH })).toThrow("baseline hash");
  });

  it("rejects an incomplete or duplicated partition", () => {
    const { records, itemIds, factory } = fixture();
    const checkpoint = checkpointFor(itemIds);

    const partial = createCompactionCheckpoint({
      threadId: THREAD_ID,
      previousCheckpointId: null,
      reason: "context_limit",
      phase: "pre_turn",
      sourceRecordSequence: 5,
      retainedItemIds: [itemIds[2]!],
      droppedItemIds: [itemIds[0]!],
      strategy: "drop_oldest",
      tokenAccounting: { estimatedTokensBefore: 300, estimatedTokensAfter: 100, targetTokens: 150 },
    });
    const ghost = createCompactionCheckpoint({
      threadId: THREAD_ID,
      previousCheckpointId: null,
      reason: "context_limit",
      phase: "pre_turn",
      sourceRecordSequence: 5,
      retainedItemIds: [itemIds[2]!],
      droppedItemIds: [itemIds[0]!, modelItemId("ghost")],
      strategy: "drop_oldest",
      tokenAccounting: { estimatedTokensBefore: 300, estimatedTokensAfter: 100, targetTokens: 150 },
    });

    expect(() => applyCheckpoint(records, partial)).toThrow("must partition every item");
    expect(() => applyCheckpoint(records, ghost)).toThrow("must partition every item");
  });

  it("rejects retained items that are out of order", () => {
    const { records, itemIds, factory } = fixture();
    const outOfOrder = createCompactionCheckpoint({
      threadId: THREAD_ID,
      previousCheckpointId: null,
      reason: "context_limit",
      phase: "pre_turn",
      sourceRecordSequence: 5,
      retainedItemIds: [itemIds[2]!, itemIds[1]!],
      droppedItemIds: [itemIds[0]!],
      strategy: "drop_oldest",
      tokenAccounting: { estimatedTokensBefore: 300, estimatedTokensAfter: 200, targetTokens: 220 },
    });

    expect(() => applyCheckpoint(records, outOfOrder)).toThrow("original order");
  });

  it("rejects a broken checkpoint chain", () => {
    const { records, itemIds, factory } = fixture();
    const checkpoint = checkpointFor(itemIds);

    expect(() => applyCheckpoint(records, { ...checkpoint, previousCheckpointId: ZERO_HASH })).toThrow("chain is broken");
  });

  it("accepts mid_turn only after a SamplingStep and pre_turn only before one", () => {
    const factory = createRecordFactory();
    const currentStep = samplingStepId("step-1");
    const itemId = modelItemId("m1");
    const history: ThreadRecord[] = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: TURN_ID }),
      factory.record({
        type: "modelItem.appended",
        item: { itemType: "user_message", itemId, threadId: THREAD_ID, turnId: TURN_ID, text: "one" },
      }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "queued", to: "preparing" }),
      factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "preparing", to: "sampling" }),
      factory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: currentStep,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({ stepId: currentStep }),
      }),
    ];

    const midTurn = createCompactionCheckpoint({
      threadId: THREAD_ID,
      previousCheckpointId: null,
      reason: "context_limit",
      phase: "mid_turn",
      sourceRecordSequence: 6,
      retainedItemIds: [itemId],
      droppedItemIds: [],
      strategy: "drop_oldest",
      tokenAccounting: { estimatedTokensBefore: 100, estimatedTokensAfter: 100, targetTokens: 100 },
    });
    expect(() => applyCheckpoint(history, midTurn)).not.toThrow();

    const earlyMidTurn = createCompactionCheckpoint({
      threadId: THREAD_ID,
      previousCheckpointId: null,
      reason: "context_limit",
      phase: "mid_turn",
      sourceRecordSequence: 5,
      retainedItemIds: [itemId],
      droppedItemIds: [],
      strategy: "drop_oldest",
      tokenAccounting: { estimatedTokensBefore: 100, estimatedTokensAfter: 100, targetTokens: 100 },
    });
    const withoutSteps = history.slice(0, 5);
    expect(() => applyCheckpoint(withoutSteps, earlyMidTurn)).toThrow("Mid-turn compaction requires a prior SamplingStep");

    const latePreTurn = createCompactionCheckpoint({
      threadId: THREAD_ID,
      previousCheckpointId: null,
      reason: "context_limit",
      phase: "pre_turn",
      sourceRecordSequence: 6,
      retainedItemIds: [itemId],
      droppedItemIds: [],
      strategy: "drop_oldest",
      tokenAccounting: { estimatedTokensBefore: 100, estimatedTokensAfter: 100, targetTokens: 100 },
    });
    expect(() => applyCheckpoint(history, latePreTurn)).toThrow("Pre-turn compaction must precede the first SamplingStep");
  });

  it("rejects unsupported strategies and phases", () => {
    const { records, itemIds, factory } = fixture();
    const summaryText = "summary";
    const summary: NonNullable<CompactionCheckpoint["summary"]> = {
      text: summaryText,
      sha256: hashText(summaryText),
      estimatedTokens: 2,
      sourceItemIds: [itemIds[0]!, itemIds[1]!],
    };
    const summarized = createCompactionCheckpoint({
      threadId: THREAD_ID,
      previousCheckpointId: null,
      reason: "context_limit",
      phase: "pre_turn",
      sourceRecordSequence: 5,
      retainedItemIds: [itemIds[2]!],
      droppedItemIds: [itemIds[0]!, itemIds[1]!],
      strategy: "summarized",
      summary,
      tokenAccounting: { estimatedTokensBefore: 300, estimatedTokensAfter: 120, targetTokens: 150 },
    });
    const midTurn = createCompactionCheckpoint({
      threadId: THREAD_ID,
      previousCheckpointId: null,
      reason: "context_limit",
      phase: "mid_turn",
      sourceRecordSequence: 5,
      retainedItemIds: [itemIds[2]!],
      droppedItemIds: [itemIds[0]!, itemIds[1]!],
      strategy: "drop_oldest",
      tokenAccounting: { estimatedTokensBefore: 300, estimatedTokensAfter: 100, targetTokens: 150 },
    });

    expect(() => applyCheckpoint(records, summarized)).not.toThrow();
    expect(() => applyCheckpoint(records, midTurn)).toThrow("Mid-turn compaction requires a prior SamplingStep");
  });

  it("rejects a source sequence that is not from earlier records", () => {
    const { records, itemIds, factory } = fixture();
    const checkpoint = checkpointFor(itemIds);

    expect(() => applyCheckpoint(records, { ...checkpoint, sourceRecordSequence: 6 })).toThrow(
      "must reference earlier records",
    );
  });

  it("reports corrupted checkpoints through invariants", () => {
    const { records, itemIds, factory } = fixture();
    const checkpoint = checkpointFor(itemIds);
    const replay = replayThread([...records, factory.record({ type: "context.compacted", checkpoint })]);
    const corrupted = structuredClone(replay) as typeof replay;
    (corrupted.checkpoints[0] as { retainedItemIds: readonly ModelItemId[]; droppedItemIds: readonly ModelItemId[] }).retainedItemIds = [itemIds[1]!];
    (corrupted.checkpoints[0] as { droppedItemIds: readonly ModelItemId[] }).droppedItemIds = [itemIds[0]!, itemIds[2]!];

    expect(checkThreadInvariants(corrupted).map((violation) => violation.code)).toContain("checkpoint.idMismatch");
  });
});
