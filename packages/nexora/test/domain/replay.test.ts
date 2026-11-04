import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { checkThreadInvariants } from "../../src/domain/invariants.js";
import {
  agentItemId,
  modelItemId,
  samplingStepId,
  threadId,
  turnId,
} from "../../src/domain/model.js";
import { replayThread, ThreadRecordReducer } from "../../src/domain/reducer.js";
import type { ThreadRecord } from "../../src/domain/records.js";
import { isValidatedStepSnapshot } from "../../src/domain/step-snapshot.js";
import { createStepSnapshotInput } from "../fixtures/step-snapshot-fixture.js";
import { createRecordFactory } from "./record-fixture.js";

interface TraceSpec {
  readonly completed: boolean;
  readonly includeItems: boolean;
  readonly includeSteer?: boolean;
  readonly route: "approval" | "compaction" | "direct" | "tools";
  readonly stepCount: number;
}

const traceSpecArbitrary = fc.record({
  completed: fc.boolean(),
  includeItems: fc.boolean(),
  includeSteer: fc.boolean(),
  route: fc.constantFrom<TraceSpec["route"]>("direct", "tools", "approval", "compaction"),
  stepCount: fc.integer({ min: 1, max: 3 }),
});

describe("Thread replay", () => {
  it("replays the same DurableRecords into exactly the same state", () => {
    const records = buildTrace([
      { completed: true, includeItems: true, route: "tools", stepCount: 2 },
      { completed: false, includeItems: false, route: "approval", stepCount: 1 },
      { completed: true, includeItems: true, route: "compaction", stepCount: 3 },
    ]);
    const expected = replayThread(records);
    const structuredCloneReplay = replayThread(structuredClone(records));
    const jsonReplay = replayThread(JSON.parse(JSON.stringify(records)) as ThreadRecord[]);
    expect(structuredCloneReplay).toEqual(expected);
    expect(jsonReplay).toEqual(expected);
    for (const step of [...structuredCloneReplay.samplingSteps, ...jsonReplay.samplingSteps]) {
      if (!isValidatedStepSnapshot(step.snapshot)) {
        throw new Error("Expected a validated StepSnapshot");
      }
      expect(Object.isFrozen(step.snapshot)).toBe(true);
      expect(Object.isFrozen(step.snapshot.context)).toBe(true);
      expect(Object.isFrozen(step.snapshot.model.parameters)).toBe(true);
    }

    const incremental = new ThreadRecordReducer();
    records.forEach((record) => incremental.apply(record));
    incremental.assertValid();
    expect(incremental.state()).toEqual(expected);
  });

  it("rejects SamplingStep records without snapshots", () => {
    const records = buildTrace([
      {
        completed: true,
        includeItems: false,
        includeSteer: true,
        route: "direct",
        stepCount: 1,
      },
    ]);
    const stepIndex = records.findIndex(({ payload }) => payload.type === "samplingStep.started");
    const stepRecord = records[stepIndex]!;
    if (stepRecord.payload.type !== "samplingStep.started") {
      throw new Error("Expected a SamplingStep start record");
    }
    const { snapshot: _snapshot, ...invalidPayload } = stepRecord.payload;
    records[stepIndex] = {
      ...stepRecord,
      payload: invalidPayload,
    } as unknown as ThreadRecord;

    expect(() => replayThread(records)).toThrow(TypeError);
  });

  it.each([
    { name: "gap", mutate: (records: ThreadRecord[]) => ({ ...records[1]!, recordSequence: 3 }) },
    { name: "duplicate", mutate: (records: ThreadRecord[]) => ({ ...records[1]!, recordSequence: 1 }) },
    { name: "backward", mutate: (records: ThreadRecord[]) => ({ ...records[2]!, recordSequence: 1 }) },
    {
      name: "unsafe",
      mutate: (records: ThreadRecord[]) => ({
        ...records[1]!,
        recordSequence: Number.MAX_SAFE_INTEGER + 1,
      }),
    },
  ])("rejects a $name recordSequence", ({ mutate }) => {
    const records = buildTrace([{ completed: true, includeItems: false, route: "direct", stepCount: 1 }]);
    const index = mutate(records).payload.type === records[1]?.payload.type ? 1 : 2;
    records[index] = mutate(records);
    expect(() => replayThread(records)).toThrow();
  });

  it("rejects duplicate record IDs and records from another Thread", () => {
    const duplicateId = buildTrace([{ completed: true, includeItems: false, route: "direct", stepCount: 1 }]);
    duplicateId[2] = { ...duplicateId[2]!, recordId: duplicateId[1]!.recordId };
    expect(() => replayThread(duplicateId)).toThrow(`Duplicate recordId: ${duplicateId[1]!.recordId}`);

    const wrongThread = buildTrace([{ completed: true, includeItems: false, route: "direct", stepCount: 1 }]);
    wrongThread[1] = { ...wrongThread[1]!, threadId: threadId("another-thread") };
    expect(() => replayThread(wrongThread)).toThrow("DurableRecord belongs to another Thread");
  });

  it("rejects empty histories", () => {
    expect(() => replayThread([])).toThrow("Cannot replay an empty Thread history");
  });

  it("replays generated legal traces deterministically", () => {
    fc.assert(
      fc.property(fc.array(traceSpecArbitrary, { maxLength: 8 }), (specs) => {
        const records = buildTrace(specs);
        const first = replayThread(records);
        const second = replayThread(structuredClone(records));
        expect(first).toEqual(second);
        expect(checkThreadInvariants(first)).toEqual([]);
      }),
      { numRuns: 250, seed: 20_260_101 },
    );
  }, 30_000);

  it("keeps every generated legal record prefix valid", () => {
    fc.assert(
      fc.property(fc.array(traceSpecArbitrary, { maxLength: 6 }), (specs) => {
        const reducer = new ThreadRecordReducer();
        for (const record of buildTrace(specs)) {
          reducer.apply(record);
          expect(checkThreadInvariants(reducer.state())).toEqual([]);
        }
      }),
      { numRuns: 100, seed: 20_260_105 },
    );
  }, 30_000);

  it("rejects a generated sequence gap", () => {
    fc.assert(
      fc.property(fc.array(traceSpecArbitrary, { minLength: 1, maxLength: 8 }), (specs) => {
        const records = buildTrace(specs);
        const index = Math.min(2, records.length - 1);
        records[index] = { ...records[index]!, recordSequence: records[index]!.recordSequence + 1 };
        expect(() => replayThread(records)).toThrow(/Expected recordSequence/);
      }),
      { numRuns: 100, seed: 20_260_102 },
    );
  });

  it("rejects generated duplicate record IDs and SamplingStep ordinal gaps", () => {
    fc.assert(
      fc.property(fc.array(traceSpecArbitrary, { minLength: 1, maxLength: 8 }), (specs) => {
        const duplicateId = buildTrace(specs);
        duplicateId[1] = { ...duplicateId[1]!, recordId: duplicateId[0]!.recordId };
        expect(() => replayThread(duplicateId)).toThrow(/Duplicate recordId/);

        const invalidOrdinal = buildTrace(specs);
        const stepIndex = invalidOrdinal.findIndex(
          ({ payload }) => payload.type === "samplingStep.started",
        );
        const stepRecord = invalidOrdinal[stepIndex]!;
        if (stepRecord.payload.type !== "samplingStep.started") {
          throw new Error("Generated trace did not contain a SamplingStep");
        }
        invalidOrdinal[stepIndex] = {
          ...stepRecord,
          payload: { ...stepRecord.payload, ordinal: stepRecord.payload.ordinal + 1 },
        };
        expect(() => replayThread(invalidOrdinal)).toThrow(/Expected SamplingStep ordinal/);
      }),
      { numRuns: 100, seed: 20_260_103 },
    );
  });

  it("rejects invalid StepSnapshot IDs, consumed IDs, context IDs, and future references", () => {
    const records = buildTrace([
      {
        completed: true,
        includeItems: true,
        includeSteer: true,
        route: "direct",
        stepCount: 1,
      },
    ]);
    const stepIndex = records.findIndex(({ payload }) => payload.type === "samplingStep.started");
    const stepRecord = records[stepIndex]!;
    if (stepRecord.payload.type !== "samplingStep.started") {
      throw new Error("Expected a SamplingStep start record");
    }
    const stepPayload = stepRecord.payload;
    if (!stepPayload.snapshot) {
      throw new Error("Expected a stored StepSnapshot");
    }
    const storedSnapshot = stepPayload.snapshot;
    const replaceSnapshot = (snapshot: typeof storedSnapshot): ThreadRecord[] => {
      const changed = [...records];
      changed[stepIndex] = {
        ...stepRecord,
        payload: { ...stepPayload, snapshot },
      };
      return changed;
    };

    expect(() =>
      replayThread(
        replaceSnapshot({
          ...storedSnapshot,
          id: samplingStepId("wrong-step"),
        }),
      ),
    ).toThrow("SamplingStep ID must match its StepSnapshot ID");

    expect(() =>
      replayThread(
        replaceSnapshot({
          ...storedSnapshot,
          context: {
            ...storedSnapshot.context,
            consumedSteerItemIds: [],
          },
        }),
      ),
    ).toThrow("SamplingStep consumed steer item IDs must match its StepSnapshot");

    const changedConfig = replayThread(replaceSnapshot({ ...storedSnapshot, configRevision: "sampling-config-2" }));
    expect(changedConfig.thread.configRevision).toBe(records[0]!.payload.type === "thread.created" ? records[0]!.payload.configRevision : undefined);
    expect(changedConfig.samplingSteps[0]!.snapshot.configRevision).toBe("sampling-config-2");
    expect(() => replayThread(replaceSnapshot({ ...storedSnapshot, configRevision: "" }))).toThrow();

    const unknownItemId = modelItemId("unknown-context-item");
    expect(() =>
      replayThread(
        replaceSnapshot({
          ...storedSnapshot,
          context: {
            ...storedSnapshot.context,
            itemIds: [...storedSnapshot.context.itemIds, unknownItemId],
          },
        }),
      ),
    ).toThrow(`StepSnapshot context references unknown ModelItem ID: ${unknownItemId}`);

    const futureItemRecord = records
      .slice(stepIndex + 1)
      .find(
        ({ payload }) =>
          payload.type === "modelItem.appended" &&
          payload.item.itemType === "assistant_message",
      );
    if (
      !futureItemRecord ||
      futureItemRecord.payload.type !== "modelItem.appended"
    ) {
      throw new Error("Expected a future ModelItem record");
    }
    const futureItemId = futureItemRecord.payload.item.itemId;
    expect(() =>
      replayThread(
        replaceSnapshot({
          ...storedSnapshot,
          context: {
            ...storedSnapshot.context,
            itemIds: [...storedSnapshot.context.itemIds, futureItemId],
          },
        }),
      ),
    ).toThrow(`StepSnapshot context references unknown ModelItem ID: ${futureItemId}`);
  });

  it("rejects generated Item ownership and projection corruption", () => {
    fc.assert(
      fc.property(traceSpecArbitrary, (generated) => {
        const spec = { ...generated, includeItems: true };
        const wrongThread = buildTrace([spec]);
        const modelIndex = wrongThread.findIndex(
          ({ payload }) =>
            payload.type === "modelItem.appended" &&
            payload.item.itemType === "assistant_message",
        );
        const modelRecord = wrongThread[modelIndex]!;
        if (modelRecord.payload.type !== "modelItem.appended") {
          throw new Error("Generated trace did not contain a ModelItem");
        }
        wrongThread[modelIndex] = {
          ...modelRecord,
          payload: {
            ...modelRecord.payload,
            item: { ...modelRecord.payload.item, threadId: threadId("wrong-thread") },
          },
        };
        expect(() => replayThread(wrongThread)).toThrow(/ModelItem belongs to another Thread/);

        const wrongProjection = buildTrace([spec]);
        const agentIndex = wrongProjection.findIndex(
          ({ payload }) =>
            payload.type === "agentItem.appended" && payload.item.itemType === "agentMessage",
        );
        const agentRecord = wrongProjection[agentIndex]!;
        if (agentRecord.payload.type !== "agentItem.appended") {
          throw new Error("Generated trace did not contain an AgentItem");
        }
        wrongProjection[agentIndex] = {
          ...agentRecord,
          payload: {
            ...agentRecord.payload,
            item: { ...agentRecord.payload.item, text: "corrupted projection" },
          },
        };
        expect(() => replayThread(wrongProjection)).toThrow(/does not match its source ModelItem/);
      }),
      { numRuns: 100, seed: 20_260_104 },
    );
  });

  it("keeps incremental reduce and full replay recordId validation equivalent", () => {
    const records = buildTrace([{ completed: true, includeItems: false, route: "direct", stepCount: 1 }]);
    const incremental = new ThreadRecordReducer();
    incremental.apply(records[0]!);
    const duplicate = { ...records[1]!, recordId: records[0]!.recordId };
    expect(() => incremental.apply(duplicate)).toThrow(/Duplicate recordId/);
    expect(() => replayThread([records[0]!, duplicate])).toThrow(/Duplicate recordId/);
  });
});

function buildTrace(specs: readonly TraceSpec[]): ThreadRecord[] {
  const factory = createRecordFactory();
  const records: ThreadRecord[] = [
    factory.record({ type: "thread.created", configRevision: "config-1" }),
  ];
  const contextItemIds = [] as ReturnType<typeof modelItemId>[];

  specs.forEach((spec, index) => {
    const currentTurnId = turnId(`turn-${index + 1}`);
    records.push(
      factory.record({ type: "turn.queued", turnId: currentTurnId }),
      factory.record({
        type: "turn.phaseChanged",
        turnId: currentTurnId,
        from: "queued",
        to: "preparing",
      }),
      factory.record({
        type: "turn.phaseChanged",
        turnId: currentTurnId,
        from: "preparing",
        to: "sampling",
      }),
    );

    if (spec.includeItems) {
      const userModelId = modelItemId(`turn-${index + 1}-user-model`);
      const text = `user-${index + 1}`;
      records.push(
        factory.record({
          type: "modelItem.appended",
          item: {
            itemType: "user_message",
            itemId: userModelId,
            threadId: factory.threadId,
            turnId: currentTurnId,
            text,
          },
        }),
        factory.record({
          type: "agentItem.appended",
          item: {
            itemType: "userMessage",
            itemId: agentItemId(`turn-${index + 1}-user-agent`),
            threadId: factory.threadId,
            turnId: currentTurnId,
            sourceModelItemId: userModelId,
            text,
          },
        }),
      );
      contextItemIds.push(userModelId);
    }

    for (let ordinal = 1; ordinal <= spec.stepCount; ordinal += 1) {
      const currentStepId = samplingStepId(`turn-${index + 1}-step-${ordinal}`);
      const consumedSteerItemIds = [] as ReturnType<typeof modelItemId>[];
      if (spec.includeSteer) {
        const steerItemId = modelItemId(`turn-${index + 1}-step-${ordinal}-steer`);
        records.push(
          factory.record({
            type: "turn.steerQueued",
            turnId: currentTurnId,
            item: {
              itemType: "user_message",
              itemId: steerItemId,
              threadId: factory.threadId,
              turnId: currentTurnId,
              text: `steer-${index + 1}-${ordinal}`,
            },
          }),
        );
        contextItemIds.push(steerItemId);
        consumedSteerItemIds.push(steerItemId);
      }
      records.push(
        factory.record({
          type: "samplingStep.started",
          turnId: currentTurnId,
          stepId: currentStepId,
          ordinal,
          consumedSteerItemIds,
          snapshot: createStepSnapshotInput({
            stepId: currentStepId,
            itemIds: contextItemIds,
            consumedSteerItemIds,
          }),
        }),
      );
      if (spec.includeItems) {
        const assistantModelId = modelItemId(`turn-${index + 1}-step-${ordinal}-model`);
        const text = `assistant-${index + 1}-${ordinal}`;
        records.push(
          factory.record({
            type: "modelItem.appended",
            item: {
              itemType: "assistant_message",
              itemId: assistantModelId,
              threadId: factory.threadId,
              turnId: currentTurnId,
              stepId: currentStepId,
              text,
            },
          }),
          factory.record({
            type: "agentItem.appended",
            item: {
              itemType: "agentMessage",
              itemId: agentItemId(`turn-${index + 1}-step-${ordinal}-agent`),
              threadId: factory.threadId,
              turnId: currentTurnId,
              sourceModelItemId: assistantModelId,
              text,
            },
          }),
        );
        contextItemIds.push(assistantModelId);
      }
      records.push(
        factory.record({
          type: "samplingStep.completed",
          turnId: currentTurnId,
          stepId: currentStepId,
        }),
      );
    }

    if (spec.route !== "direct") {
      const routeStatus = {
        approval: "awaitingApproval",
        compaction: "compacting",
        tools: "executingTools",
      }[spec.route] as "awaitingApproval" | "compacting" | "executingTools";
      records.push(
        factory.record({
          type: "turn.phaseChanged",
          turnId: currentTurnId,
          from: "sampling",
          to: routeStatus,
        }),
        factory.record({
          type: "turn.phaseChanged",
          turnId: currentTurnId,
          from: routeStatus,
          to: "sampling",
        }),
      );
    }

    records.push(
      spec.completed
        ? factory.record({ type: "turn.completed", turnId: currentTurnId })
        : factory.record({
            type: "turn.failed",
            turnId: currentTurnId,
            failure: { code: "fixture_failure", message: "Generated fixture failure" },
          }),
    );
  });

  records.push(factory.record({ type: "thread.archived" }));
  return records;
}
