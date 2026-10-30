import { describe, expect, expectTypeOf, it } from "vitest";

import { InMemoryProjectionStore } from "../../src/adapters/persistence/in-memory-projection-store.js";
import { modelItemId, samplingStepId, threadId, turnId } from "../../src/domain/model.js";
import { isValidatedStepSnapshot } from "../../src/domain/step-snapshot.js";
import type { ProjectionStore } from "../../src/ports/projection-store.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../domain/record-fixture.js";
import { createStepSnapshotInput } from "../fixtures/step-snapshot-fixture.js";

describe("ProjectionStore port", () => {
  it("applies confirmed contiguous batches and advances the watermark atomically", () => {
    expectTypeOf<InMemoryProjectionStore>().toMatchTypeOf<ProjectionStore>();
    const store = new InMemoryProjectionStore();
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    const second = factory.record({ type: "turn.queued", turnId: turnId("turn-1") });

    store.applyConfirmed([first], 1);
    store.applyConfirmed([second], 2);

    expect(store.getWatermark(FIXTURE_THREAD_ID)).toBe(2);
    expect(store.readThread(FIXTURE_THREAD_ID)).toMatchObject({
      threadId: FIXTURE_THREAD_ID,
      watermark: 2,
      state: { thread: { lastRecordSequence: 2, activeTurnId: "turn-1" } },
    });
  });

  it("rejects gaps, mixed Threads, and unconfirmed records without mutation", () => {
    const store = new InMemoryProjectionStore();
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    store.applyConfirmed([first], 1);
    const second = factory.record({ type: "thread.archived" });

    expect(() => store.applyConfirmed([{ ...second, recordSequence: 3 }], 3)).toThrow(
      "Projection expected recordSequence 2",
    );
    expect(() => store.applyConfirmed([second], 1)).toThrow(
      "Projection cannot advance beyond confirmedThrough",
    );
    const otherFactory = createRecordFactory({ thread: FIXTURE_THREAD_ID });
    const other = { ...otherFactory.record({ type: "thread.archived" }), threadId: "other-thread" as typeof FIXTURE_THREAD_ID };
    expect(() => store.applyConfirmed([second, other], 2)).toThrow(
      "Projection batch must contain records from one Thread",
    );
    expect(store.getWatermark(FIXTURE_THREAD_ID)).toBe(1);
  });

  it("returns validated, frozen, and deeply detached StepSnapshots", () => {
    const store = new InMemoryProjectionStore();
    const factory = createRecordFactory();
    const currentTurnId = turnId("turn-snapshot");
    const currentStepId = samplingStepId("step-snapshot");
    const userItemId = modelItemId("user-snapshot");
    const records = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: currentTurnId }),
      factory.record({
        type: "modelItem.appended",
        item: {
          itemType: "user_message",
          itemId: userItemId,
          threadId: FIXTURE_THREAD_ID,
          turnId: currentTurnId,
          text: "before",
        },
      }),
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
      factory.record({
        type: "samplingStep.started",
        turnId: currentTurnId,
        stepId: currentStepId,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({
          stepId: currentStepId,
          itemIds: [userItemId],
          parameters: { nested: { value: "private" } },
        }),
      }),
    ];
    store.applyConfirmed(records, records.length);

    const first = store.readThread(FIXTURE_THREAD_ID)!;
    const second = store.readThread(FIXTURE_THREAD_ID)!;
    const firstSnapshot = first.state.samplingSteps[0]!.snapshot;
    const secondSnapshot = second.state.samplingSteps[0]!.snapshot;
    if (!firstSnapshot || !secondSnapshot) {
      throw new Error("Expected stored StepSnapshots");
    }
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first.state).not.toBe(second.state);
    expect(firstSnapshot).not.toBe(secondSnapshot);
    expect(firstSnapshot.model.parameters).not.toBe(secondSnapshot.model.parameters);
    expect(firstSnapshot.tools.visibleSpecs).not.toBe(secondSnapshot.tools.visibleSpecs);
    expect(firstSnapshot.tools.visibleSpecs[0]?.inputSchema).not.toBe(
      secondSnapshot.tools.visibleSpecs[0]?.inputSchema,
    );
    expect(firstSnapshot.environment.workspaceRoots).not.toBe(
      secondSnapshot.environment.workspaceRoots,
    );
    expect(firstSnapshot.context.fragments).not.toBe(secondSnapshot.context.fragments);
    expect(isValidatedStepSnapshot(firstSnapshot)).toBe(true);
    expect(isValidatedStepSnapshot(secondSnapshot)).toBe(true);
    expect(Object.isFrozen(firstSnapshot)).toBe(true);
    expect(Object.isFrozen(firstSnapshot.model.parameters)).toBe(true);
    expect(Object.isFrozen(firstSnapshot.tools.visibleSpecs)).toBe(true);
    expect(Object.isFrozen(firstSnapshot.tools.visibleSpecs[0]?.inputSchema)).toBe(true);
    expect(Object.isFrozen(firstSnapshot.environment.workspaceRoots)).toBe(true);
    expect(Object.isFrozen(firstSnapshot.context.fragments)).toBe(true);
    expect(Object.isFrozen(firstSnapshot.context.fragments[0])).toBe(true);

    (first.state.modelItems[0] as { text: string }).text = "mutated";
    expect(store.readThread(FIXTURE_THREAD_ID)?.state.modelItems[0]).toMatchObject({
      type: "user_message",
      text: "before",
    });
  });

  it("does not advance the watermark when a stored StepSnapshot is invalid", () => {
    const store = new InMemoryProjectionStore();
    const factory = createRecordFactory();
    const currentTurnId = turnId("turn-invalid-snapshot");
    const currentStepId = samplingStepId("step-invalid-snapshot");
    const prefix = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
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
    ];
    store.applyConfirmed(prefix, prefix.length);
    const invalidStep = factory.record({
      type: "samplingStep.started",
      turnId: currentTurnId,
      stepId: currentStepId,
      ordinal: 1,
      consumedSteerItemIds: [],
      snapshot: {
        ...createStepSnapshotInput({ stepId: currentStepId }),
        capturedAt: "not-a-timestamp",
      },
    });

    expect(() => store.applyConfirmed([invalidStep], invalidStep.recordSequence)).toThrow(
      "capturedAt must be a canonical ISO timestamp",
    );
    expect(store.getWatermark(FIXTURE_THREAD_ID)).toBe(prefix.length);
    expect(store.readThread(FIXTURE_THREAD_ID)?.state.samplingSteps).toEqual([]);
  });

  it("does not advance the watermark when a batch contains an invalid StepSnapshot", () => {
    const store = new InMemoryProjectionStore();
    const factory = createRecordFactory();
    const currentTurnId = turnId("turn-invalid-snapshot");
    const currentStepId = samplingStepId("step-invalid-snapshot");
    const prefix = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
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
    ];
    store.applyConfirmed(prefix, prefix.length);
    const before = store.readThread(FIXTURE_THREAD_ID);
    const invalid = factory.record({
      type: "samplingStep.started",
      turnId: currentTurnId,
      stepId: currentStepId,
      ordinal: 1,
      consumedSteerItemIds: [],
      snapshot: createStepSnapshotInput({ stepId: samplingStepId("different-step") }),
    });

    expect(() => store.applyConfirmed([invalid], invalid.recordSequence)).toThrow(
      "SamplingStep ID must match its StepSnapshot ID",
    );
    expect(store.getWatermark(FIXTURE_THREAD_ID)).toBe(prefix.length);
    expect(store.readThread(FIXTURE_THREAD_ID)).toEqual(before);
  });

  it("rebuilds a Thread projection from journal records", () => {
    const store = new InMemoryProjectionStore();
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    const second = factory.record({ type: "turn.queued", turnId: turnId("turn-1") });
    store.applyConfirmed([first, second], 2);

    store.rebuild(FIXTURE_THREAD_ID, [first]);
    expect(store.getWatermark(FIXTURE_THREAD_ID)).toBe(1);
    expect(store.readThread(FIXTURE_THREAD_ID)).toMatchObject({ watermark: 1, state: { thread: { lastRecordSequence: 1 } } });

    store.rebuild(FIXTURE_THREAD_ID, []);
    expect(store.getWatermark(FIXTURE_THREAD_ID)).toBe(0);
    expect(store.readThread(FIXTURE_THREAD_ID)).toBeNull();
  });

  it("rejects rebuild batches from another Thread", () => {
    const store = new InMemoryProjectionStore();
    const other = createRecordFactory({ thread: threadId("thread-2") }).record({ type: "thread.created", configRevision: "config-1" });

    expect(() => store.rebuild(FIXTURE_THREAD_ID, [other])).toThrow("must belong to the requested Thread");
  });

  it("lists Thread summaries newest first within a bounded limit", () => {
    let now = 1_000;
    const store = new InMemoryProjectionStore({ now: () => now });
    const first = createRecordFactory({ thread: threadId("thread-a") }).record({ type: "thread.created", configRevision: "config-1" });
    const second = createRecordFactory({ thread: threadId("thread-b") }).record({ type: "thread.created", configRevision: "config-1" });
    store.applyConfirmed([first], 1);
    now = 2_000;
    store.applyConfirmed([second], 1);

    expect(store.listThreads().map((thread) => thread.threadId)).toEqual(["thread-b", "thread-a"]);
    expect(store.listThreads({ limit: 1 })).toHaveLength(1);
    expect(store.listThreads()[0]).toMatchObject({
      threadId: "thread-b",
      watermark: 1,
      lifecycle: "active",
      activeTurnId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    });
    expect(() => store.listThreads({ limit: 0 })).toThrow(RangeError);
    expect(() => store.listThreads({ limit: 501 })).toThrow(RangeError);
  });

  it("deletes a Thread projection and reports whether rows existed", () => {
    const store = new InMemoryProjectionStore();
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    store.applyConfirmed([record], 1);

    expect(store.deleteThread(FIXTURE_THREAD_ID)).toBe(true);
    expect(store.getWatermark(FIXTURE_THREAD_ID)).toBe(0);
    expect(store.readThread(FIXTURE_THREAD_ID)).toBeNull();
    expect(store.listThreads()).toEqual([]);
    expect(store.deleteThread(FIXTURE_THREAD_ID)).toBe(false);
  });

  it("searches Thread text newest first with a bounded result set", () => {
    let now = 1_000;
    const store = new InMemoryProjectionStore({ now: () => now });
    const firstFactory = createRecordFactory({ thread: threadId("thread-a") });
    const secondFactory = createRecordFactory({ thread: threadId("thread-b") });
    const first = [
      firstFactory.record({ type: "thread.created", configRevision: "config-1" }),
      firstFactory.record({ type: "turn.queued", turnId: turnId("turn-1") }),
      firstFactory.record({
        type: "modelItem.appended",
        item: { itemType: "user_message", itemId: modelItemId("a-1"), threadId: threadId("thread-a"), turnId: turnId("turn-1"), text: "Hello alpha" },
      }),
    ];
    const second = [
      secondFactory.record({ type: "thread.created", configRevision: "config-1" }),
      secondFactory.record({ type: "turn.queued", turnId: turnId("turn-1") }),
      secondFactory.record({
        type: "modelItem.appended",
        item: { itemType: "user_message", itemId: modelItemId("b-1"), threadId: threadId("thread-b"), turnId: turnId("turn-1"), text: "hello beta" },
      }),
    ];
    store.applyConfirmed(first, first.length);
    now = 2_000;
    store.applyConfirmed(second, second.length);

    const response = store.searchThreads({ query: "HELLO" });

    expect(response.truncated).toBe(false);
    expect(response.results.map((result) => result.threadId)).toEqual(["thread-b", "thread-a"]);
    expect(response.results[0]?.matches[0]?.snippet).toBe("hello beta");

    const bounded = store.searchThreads({ query: "hello", limit: 1 });
    expect(bounded.results).toHaveLength(1);
    expect(bounded.truncated).toBe(true);
    expect(store.searchThreads({ query: "missing" }).results).toEqual([]);
  });

  it("returns detached snapshots", () => {
    const store = new InMemoryProjectionStore();
    const factory = createRecordFactory();
    store.applyConfirmed(
      [factory.record({ type: "thread.created", configRevision: "config-1" })],
      1,
    );

    const snapshot = store.readThread(FIXTURE_THREAD_ID)!;
    (snapshot.state.thread as { configRevision: string }).configRevision = "mutated";

    expect(store.readThread(FIXTURE_THREAD_ID)?.state.thread.configRevision).toBe("config-1");
  });
});
