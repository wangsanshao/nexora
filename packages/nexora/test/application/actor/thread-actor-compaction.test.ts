import { DeterministicIdSource, FakeClock } from "@nexora-codeworks/testkit";
import { describe, expect, it } from "vitest";

import { ThreadActor, type ThreadActorOptions } from "../../../src/application/actor/thread-actor.js";
import { imageInputLimits } from "../../../src/domain/image-input.js";
import type { StepSnapshotMaterialSource } from "../../../src/application/actor/step-snapshot-capture.js";
import type { TurnTaskContext } from "../../../src/application/actor/turn-task.js";
import type { ContextSummarizer } from "../../../src/application/agent/context-summarizer.js";
import type { ThreadCommandSubmission } from "../../../src/application/actor/thread-command.js";
import { InMemoryThreadJournal } from "../../../src/adapters/persistence/in-memory-thread-journal.js";
import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import {
  commandId,
  correlationId,
  modelItemId,
  samplingStepId,
  threadId,
  turnId,
} from "../../../src/domain/model.js";
import { ContextBudgetError } from "../../../src/application/agent/context-budget.js";
import { StepSnapshotLimitError } from "../../../src/application/actor/step-snapshot-capture.js";
import { hashText } from "../../../src/domain/canonical-hash.js";
import { STORED_STEP_SNAPSHOT_LIMITS } from "../../../src/domain/step-snapshot.js";
import type { ThreadRecord } from "../../../src/domain/records.js";
import type { TokenEstimator } from "../../../src/ports/token-estimator.js";
import type {
  Awaitable,
  JournalAppendAck,
  JournalBarrierAck,
  JournalBarrierRequest,
  JournalCloseAck,
  ThreadJournal,
} from "../../../src/ports/thread-journal.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ONE = samplingStepId("step-1");
const STEP_TWO = samplingStepId("step-2");
const CORRELATION = correlationId("correlation-1");

/** 100 tokens per item keeps the budget assertions structural. */
const estimator: TokenEstimator = {
  estimateText: () => 0,
  estimateItem: () => 100,
  estimateItems: (items) => items.length * 100,
  estimateFragments: () => 0,
  estimateToolSpecs: () => 0,
};

const materialSource: StepSnapshotMaterialSource = ({ state, stepId }) => ({
  model: {
    provider: "test-provider",
    model: "test-model",
    capabilities: {
      toolCalls: false,
      parallelToolCalls: false,
      reasoningSummaries: false,
      providerOpaqueState: false,
      structuredOutput: false,
      imageInput: false,
    },
    opaqueStateCompatibilityKey: null,
    parameters: {},
    outputSchema: null,
  },
  tools: {
    catalogRevision: "tools-1",
    visibleSpecsHash: hashCanonicalJson([]),
    entries: [],
    visibleSpecs: [],
  },
  environment: {
    cwd: "/workspace",
    workspaceRoots: ["/workspace"],
    platform: "linux",
    shell: "/bin/sh",
    gitHead: null,
  },
  context: {
    windowId: `window-${stepId}`,
    itemIds: state.modelItems.map(({ id }) => id),
    fragments: [],
    estimatedTokens: 0,
    compactionCheckpointId: null,
  },
  policyRevision: "policy-1",
});

function submission(id: string, command: ThreadCommandSubmission["command"]): ThreadCommandSubmission {
  return { commandId: commandId(id), causationId: null, correlationId: CORRELATION, command };
}

function createActor(
  journal: ThreadJournal,
  contextWindowTokens?: number,
  extraBudget: {
    readonly keepLatestItems?: number;
    readonly compactOnModelSwitch?: boolean;
    readonly targetTokens?: number;
    readonly strategy?: "drop_oldest" | "summarized";
  } = {},
  source: StepSnapshotMaterialSource = materialSource,
  summarizer?: ContextSummarizer,
  imageInputBudget?: ThreadActorOptions["imageInputBudget"],
): ThreadActor {
  return new ThreadActor({
    threadId: THREAD_ID,
    mailboxCapacity: 16,
    completedResultCapacity: 16,
    journal,
    clock: new FakeClock("2026-01-01T00:00:00.000Z"),
    recordIds: new DeterministicIdSource("record", 1),
    internalCommandIds: new DeterministicIdSource("internal-command", 1),
    stepSnapshotMaterialSource: source,
    stepSnapshotLimits: STORED_STEP_SNAPSHOT_LIMITS,
    maxPendingSteerItems: 4,
    maxPendingSteerBytes: 1024,
    maxSteerItemBytes: 256,
    ...(summarizer === undefined ? {} : { contextSummarizer: summarizer }),
    ...(imageInputBudget ? { imageInputBudget } : {}),
    ...(contextWindowTokens === undefined
      ? {}
      : {
          contextBudget: {
            estimator,
            contextWindowTokens,
            reserveOutputTokens: 0,
            compactAtRatio: 0.8,
            ...(extraBudget.keepLatestItems === undefined ? {} : { keepLatestItems: extraBudget.keepLatestItems }),
            ...(extraBudget.compactOnModelSwitch === undefined ? {} : { compactOnModelSwitch: extraBudget.compactOnModelSwitch }),
            ...(extraBudget.targetTokens === undefined ? {} : { targetTokens: extraBudget.targetTokens }),
            ...(extraBudget.strategy === undefined ? {} : { strategy: extraBudget.strategy }),
          },
        }),
  });
}

async function prepareTurn(actor: ThreadActor, withImage = false): Promise<void> {
  await actor.start();
  await actor.submit(submission("create", { type: "thread.create", configRevision: "config-1" }));
  await actor.submit(submission("queue", { type: "turn.queue", turnId: TURN_ID }));
  for (const index of [1, 2]) {
    await actor.submit(
      submission(`steer-${index}`, {
        type: "turn.steer",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: modelItemId(`steer-${index}`),
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: `steer ${index}`,
          ...(withImage && index === 1 ? { images: [{
            mediaType: "image/png" as const, width: 1, height: 1, detail: "low" as const,
            artifact: { schemaVersion: 1 as const, artifactId: `sha256:${"a".repeat(64)}` as const,
              hash: `sha256:${"a".repeat(64)}` as const, threadId: THREAD_ID, sizeBytes: 69,
              relativePath: `threads/thread-1/artifacts/sha256/aa/${"a".repeat(64)}.bin` },
          }] } : {}),
        },
      }),
    );
  }
  await actor.submit(submission("prepare", { type: "turn.changePhase", turnId: TURN_ID, from: "queued", to: "preparing" }));
  await actor.submit(submission("sampling", { type: "turn.changePhase", turnId: TURN_ID, from: "preparing", to: "sampling" }));
}

async function runTurn(actor: ThreadActor): Promise<void> {
  await actor.startTurnTask(TURN_ID, CORRELATION, {
    run: async ({ startSamplingStep, completeSamplingStep, commandSink }: TurnTaskContext) => {
      await startSamplingStep(STEP_ONE, 1);
      for (const index of [1, 2]) {
        await commandSink.submit({
          commandId: commandId(`append-reply-${index}`),
          causationId: null,
          correlationId: CORRELATION,
          command: {
            type: "modelItem.append",
            item: {
              itemType: "assistant_message",
              itemId: modelItemId(`assistant-${index}`),
              threadId: THREAD_ID,
              turnId: TURN_ID,
              stepId: STEP_ONE,
              text: `reply ${index}`,
            },
          },
        });
      }
      await completeSamplingStep(STEP_ONE, null, null);
      await startSamplingStep(STEP_TWO, 2);
      return { type: "failed", failure: { code: "done", message: "fixture complete" } };
    },
  });
  await actor.waitForTurnTask();
}

/** Fragments cost 100 tokens each and tool specs 50, so fixed overhead is easy to size. */
const overheadEstimator: TokenEstimator = {
  ...estimator,
  estimateFragments: (fragments) => fragments.length * 100,
  estimateToolSpecs: (specs) => specs.length * 50,
};

function overheadMaterialSource(fragmentCount: number, toolCount: number): StepSnapshotMaterialSource {
  return (request) => {
    const base = materialSource(request);
    const specs = Array.from({ length: toolCount }, (_, index) => ({
      name: `tool_${index}`, description: "d", inputSchema: { type: "object" },
    }));
    return {
      ...base,
      model: { ...base.model, capabilities: { ...base.model.capabilities, toolCalls: toolCount > 0 } },
      tools: {
        catalogRevision: "tools-1",
        visibleSpecsHash: hashCanonicalJson(specs),
        entries: specs.map(({ name }) => ({ name, revision: "r1" })),
        visibleSpecs: specs,
      },
      context: {
        ...base.context,
        fragments: Array.from({ length: fragmentCount }, (_, index) => ({
          key: `rule:${index}`, role: "system" as const, priority: index, content: `rule ${index}`, contentHash: hashText(`rule ${index}`),
        })),
      },
    };
  };
}

/** Runs the two-step Turn and returns what the first startSamplingStep that rejected threw. */
async function runTurnCapturingFirstError(actor: ThreadActor): Promise<unknown> {
  let captured: unknown = null;
  await actor.startTurnTask(TURN_ID, CORRELATION, {
    run: async ({ startSamplingStep, completeSamplingStep, commandSink }: TurnTaskContext) => {
      try { await startSamplingStep(STEP_ONE, 1); } catch (error) {
        captured = error;
        return { type: "failed", failure: { code: "done", message: "fixture complete" } };
      }
      for (const index of [1, 2]) {
        await commandSink.submit({
          commandId: commandId(`append-reply-${index}`), causationId: null, correlationId: CORRELATION,
          command: { type: "modelItem.append", item: {
            itemType: "assistant_message", itemId: modelItemId(`assistant-${index}`), threadId: THREAD_ID,
            turnId: TURN_ID, stepId: STEP_ONE, text: `reply ${index}`,
          } },
        });
      }
      await completeSamplingStep(STEP_ONE, null, null);
      try { await startSamplingStep(STEP_TWO, 2); } catch (error) { captured = error; }
      return { type: "failed", failure: { code: "done", message: "fixture complete" } };
    },
  });
  await actor.waitForTurnTask();
  return captured;
}

function createOverheadActor(
  journal: ThreadJournal, window: number, source: StepSnapshotMaterialSource, keepLatestItems?: number,
): ThreadActor {
  return new ThreadActor({
    threadId: THREAD_ID, mailboxCapacity: 16, completedResultCapacity: 16, journal,
    clock: new FakeClock("2026-01-01T00:00:00.000Z"),
    recordIds: new DeterministicIdSource("record", 1),
    internalCommandIds: new DeterministicIdSource("internal-command", 1),
    stepSnapshotMaterialSource: source, stepSnapshotLimits: STORED_STEP_SNAPSHOT_LIMITS,
    maxPendingSteerItems: 4, maxPendingSteerBytes: 1024, maxSteerItemBytes: 256,
    contextBudget: {
      estimator: overheadEstimator, contextWindowTokens: window, reserveOutputTokens: 0, compactAtRatio: 0.8,
      ...(keepLatestItems === undefined ? {} : { keepLatestItems }),
    },
  });
}

/** Same window, but the model changes between step 1 and step 2. */
const switchingMaterialSource: StepSnapshotMaterialSource = (request) => {
  const base = materialSource(request);
  return {
    ...base,
    model: {
      ...base.model,
      model: request.stepId === STEP_TWO ? "test-model-2" : "test-model",
    },
  };
};

const imageMaterialSource: StepSnapshotMaterialSource = (request) => {
  const base = materialSource(request);
  return { ...base, model: { ...base.model, capabilities: { ...base.model.capabilities, imageInput: true } } };
};
const imageBudget = { limits: { ...imageInputLimits, maxImageStringBytes: 1_048_576 }, estimator };

describe("ThreadActor pre-turn compaction", () => {
  it("retains current images after the first sampling consumed their steer", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const actor = createActor(journal, 350, {}, imageMaterialSource, undefined, imageBudget);
    await prepareTurn(actor, true);
    await runTurn(actor);
    expect(actor.state()!.samplingSteps).toHaveLength(2);
    expect(actor.state()!.checkpoints[0]!.retainedItemIds).toContain(modelItemId("steer-1"));
    expect(actor.state()!.samplingSteps[1]!.snapshot.context.itemIds).toContain(modelItemId("steer-1"));
    expect(actor.state()!.pendingSteers).toHaveLength(0);
    await actor.stop();
  });

  it("never starts the next image sampling when its checkpoint barrier fails", async () => {
    const journal = new BarrierFailingCheckpointJournal(new InMemoryThreadJournal(THREAD_ID));
    const actor = createActor(journal, 350, {}, imageMaterialSource, undefined, imageBudget);
    await prepareTurn(actor, true);
    await runTurn(actor);
    expect(journal.delegate.readAll().some((record) => record.payload.type === "context.compacted")).toBe(true);
    expect(journal.delegate.readAll().filter((record) => record.payload.type === "samplingStep.started")).toHaveLength(1);
    expect(actor.runtimeState).toBe("faulted");
  });
  it("compacts before a sampling step and records a durable checkpoint", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const actor = createActor(journal, 250);
    await prepareTurn(actor);
    await runTurn(actor);

    const records = journal.readAll();
    const checkpoints = records.filter((record) => record.payload.type === "context.compacted");
    expect(checkpoints).toHaveLength(1);
    const checkpoint = checkpoints[0]!.payload.type === "context.compacted" ? checkpoints[0]!.payload.checkpoint : null;
    expect(checkpoint).not.toBeNull();
    expect(checkpoint!.retainedItemIds).toEqual([modelItemId("assistant-1"), modelItemId("assistant-2")]);
    expect(checkpoint!.droppedItemIds).toEqual([modelItemId("steer-1"), modelItemId("steer-2")]);
    expect(checkpoint!.phase).toBe("mid_turn");
    expect(checkpoint!.reason).toBe("context_limit");

    const state = actor.state()!;
    expect(state.samplingSteps[1]?.snapshot.context.compactionCheckpointId).toBe(checkpoint!.checkpointId);
    expect(state.samplingSteps[1]?.snapshot.context.itemIds).toEqual(checkpoint!.retainedItemIds);
    expect(state.checkpoints).toHaveLength(1);
    await actor.stop();
  });

  it("labels a budget-triggered compaction after a model switch", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const actor = createActor(journal, 250, {}, switchingMaterialSource);
    await prepareTurn(actor);
    await runTurn(actor);

    const checkpoints = journal.readAll().filter((record) => record.payload.type === "context.compacted");
    expect(checkpoints).toHaveLength(1);
    const checkpoint = checkpoints[0]!.payload.type === "context.compacted" ? checkpoints[0]!.payload.checkpoint : null;
    expect(checkpoint).toMatchObject({ reason: "model_switch", phase: "mid_turn" });
    await actor.stop();
  });

  it("summarizes dropped items and injects a bounded summary fragment", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const summarizer: ContextSummarizer = {
      summarize: async ({ texts }) => ({ text: `summary of ${texts.length} items` }),
    };
    const actor = createActor(journal, 250, { strategy: "summarized" }, materialSource, summarizer);
    await prepareTurn(actor);
    await runTurn(actor);

    const checkpoints = journal.readAll().filter((record) => record.payload.type === "context.compacted");
    const checkpoint = checkpoints[0]!.payload.type === "context.compacted" ? checkpoints[0]!.payload.checkpoint : null;
    expect(checkpoint).toMatchObject({ strategy: "summarized", summary: { text: "summary of 2 items" } });
    const snapshot = actor.state()!.samplingSteps[1]!.snapshot;
    const fragment = snapshot.context.fragments.find((candidate) => candidate.key === `compaction_summary:${checkpoint!.checkpointId}`);
    expect(fragment).toMatchObject({ role: "system", content: "summary of 2 items", contentHash: checkpoint!.summary!.sha256 });
    expect(snapshot.context.itemIds).toEqual(checkpoint!.retainedItemIds);
    await actor.stop();
  });

  it("falls back to head-drop when the summarizer fails", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const summarizer: ContextSummarizer = {
      summarize: async () => {
        throw new Error("provider unavailable");
      },
    };
    const actor = createActor(journal, 250, { strategy: "summarized" }, materialSource, summarizer);
    await prepareTurn(actor);
    await runTurn(actor);

    const checkpoints = journal.readAll().filter((record) => record.payload.type === "context.compacted");
    const checkpoint = checkpoints[0]!.payload.type === "context.compacted" ? checkpoints[0]!.payload.checkpoint : null;
    expect(checkpoint).toMatchObject({ strategy: "drop_oldest", summary: null });
    expect(actor.state()!.samplingSteps[1]!.snapshot.context.fragments).toEqual([]);
    await actor.stop();
  });

  it("falls back when the summary output exceeds the output limit", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const summarizer: ContextSummarizer = {
      summarize: async () => ({ text: "x".repeat(8_000) }),
    };
    const actor = createActor(
      journal,
      250,
      { strategy: "summarized", targetTokens: 125 },
      materialSource,
      summarizer,
    );
    await prepareTurn(actor);
    await runTurn(actor);

    const checkpoints = journal.readAll().filter((record) => record.payload.type === "context.compacted");
    const checkpoint = checkpoints[0]!.payload.type === "context.compacted" ? checkpoints[0]!.payload.checkpoint : null;
    expect(checkpoint).toMatchObject({ strategy: "drop_oldest", summary: null });
    await actor.stop();
  });

  it("compacts on a model switch even below the soft threshold when configured", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const actor = createActor(journal, 10_000, { compactOnModelSwitch: true, targetTokens: 250 }, switchingMaterialSource);
    await prepareTurn(actor);
    await runTurn(actor);

    const checkpoints = journal.readAll().filter((record) => record.payload.type === "context.compacted");
    expect(checkpoints).toHaveLength(1);
    const checkpoint = checkpoints[0]!.payload.type === "context.compacted" ? checkpoints[0]!.payload.checkpoint : null;
    expect(checkpoint).toMatchObject({
      reason: "model_switch",
      phase: "mid_turn",
      retainedItemIds: [modelItemId("assistant-1"), modelItemId("assistant-2")],
    });
    expect(actor.state()?.samplingSteps[1]?.snapshot.context.compactionCheckpointId).toBe(checkpoint!.checkpointId);
    await actor.stop();
  });

  it("does not compact while the context fits the soft threshold", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const actor = createActor(journal, 1_000);
    await prepareTurn(actor);
    await runTurn(actor);

    expect(journal.readAll().some((record) => record.payload.type === "context.compacted")).toBe(false);
    expect(actor.state()?.samplingSteps[1]?.snapshot.context.compactionCheckpointId).toBeNull();
    await actor.stop();
  });

  it("fails closed when the window cannot hold the retained items", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const actor = createActor(journal, 250, { keepLatestItems: 3 });
    await prepareTurn(actor);
    await runTurn(actor);

    expect(journal.readAll().some((record) => record.payload.type === "context.compacted")).toBe(false);
    expect(actor.state()?.turns.at(-1)?.status).toBe("failed");
    expect(actor.state()?.samplingSteps).toHaveLength(1);
    await actor.stop();
  });

  describe("fragments and tool specs count toward the budget (ADR-0050)", () => {
    it("triggers compaction that the conversation alone would not need", async () => {
      // Step 2 window: 4 items = 400 tokens, soft threshold 800 of 1000.
      const plain = new InMemoryThreadJournal(THREAD_ID);
      const plainActor = createOverheadActor(plain, 1_000, overheadMaterialSource(0, 0));
      await prepareTurn(plainActor);
      await runTurn(plainActor);
      expect(plain.readAll().some((record) => record.payload.type === "context.compacted")).toBe(false);
      await plainActor.stop();

      // 5 fragments (500) + 4 tool specs (200) push the same window to 1100 > 1000.
      const loaded = new InMemoryThreadJournal(THREAD_ID);
      const loadedActor = createOverheadActor(loaded, 1_000, overheadMaterialSource(5, 4));
      await prepareTurn(loadedActor);
      await runTurn(loadedActor);
      expect(loaded.readAll().some((record) => record.payload.type === "context.compacted")).toBe(true);
      await loadedActor.stop();
    });

    it("keeps every standing fragment untouched across a compaction and records the fixed overhead", async () => {
      const journal = new InMemoryThreadJournal(THREAD_ID);
      // Step 2: 400 + 300 = 700 > 640 (80% of 800) compacts; step 1 (500) does not.
      const actor = createOverheadActor(journal, 800, overheadMaterialSource(3, 0));
      await prepareTurn(actor);
      await runTurn(actor);
      const checkpoint = actor.state()!.checkpoints[0]!;
      const snapshot = actor.state()!.samplingSteps[1]!.snapshot;
      expect(snapshot.context.fragments.map(({ key }) => key)).toEqual(["rule:0", "rule:1", "rule:2"]);
      // 3 x 100 fragments count on both sides; the dropped items are the only thing that shrinks.
      expect(checkpoint.tokenAccounting.estimatedTokensBefore).toBe(400 + 300);
      expect(checkpoint.tokenAccounting.estimatedTokensAfter).toBe(200 + 300);
      expect(snapshot.context.estimatedTokens).toBe(checkpoint.tokenAccounting.estimatedTokensAfter);
      await actor.stop();
    });

    it.each([
      ["fragments", overheadMaterialSource(12, 0)],
      ["tool specs", overheadMaterialSource(0, 24)],
      ["fragments and tool specs together", overheadMaterialSource(6, 12)],
    ])("fails closed with a fixed code when %s alone exceed the window", async (_name, source) => {
      const journal = new InMemoryThreadJournal(THREAD_ID);
      const actor = createOverheadActor(journal, 1_000, source);
      await prepareTurn(actor);
      const error = await runTurnCapturingFirstError(actor);
      expect(error).toBeInstanceOf(ContextBudgetError);
      expect(error).toMatchObject({ code: "context_overhead_exceeded" });
      // Nothing was silently truncated or compacted away to make it fit.
      expect(journal.readAll().some((record) => record.payload.type === "context.compacted")).toBe(false);
      expect(actor.state()?.samplingSteps).toHaveLength(0);
      await actor.stop();
    });

    it("keeps context_window_exceeded for a conversation that cannot fit even with the overhead", async () => {
      const journal = new InMemoryThreadJournal(THREAD_ID);
      // Step 2: 4 items (400) + 3 fragments (300) = 700 > 650, and keeping all 4 latest items leaves nothing to drop.
      const actor = createOverheadActor(journal, 650, overheadMaterialSource(3, 0), 4);
      await prepareTurn(actor);
      const error = await runTurnCapturingFirstError(actor);
      expect(error).toBeInstanceOf(ContextBudgetError);
      expect(error).toMatchObject({ code: "context_window_exceeded" });
      await actor.stop();
    });
  });

  it("never uses a checkpoint whose barrier failed", async () => {
    const journal = new BarrierFailingCheckpointJournal(new InMemoryThreadJournal(THREAD_ID));
    const actor = createActor(journal, 250);
    await prepareTurn(actor);
    await runTurn(actor);

    const records = journal.delegate.readAll();
    expect(records.some((record) => record.payload.type === "context.compacted")).toBe(true);
    expect(records.some((record) => record.payload.type === "samplingStep.started" && record.payload.stepId === STEP_TWO)).toBe(false);
    expect(actor.runtimeState).toBe("faulted");
  });
});

/** Reports a durable prefix but fails the barrier after a checkpoint append. */
class BarrierFailingCheckpointJournal implements ThreadJournal {
  #lastPayloadType: string | null = null;

  constructor(readonly delegate: InMemoryThreadJournal) {}

  readAll(signal?: AbortSignal): Awaitable<readonly ThreadRecord[]> {
    return this.delegate.readAll(signal);
  }

  append(record: ThreadRecord, signal?: AbortSignal): Awaitable<JournalAppendAck> {
    this.#lastPayloadType = record.payload.type;
    return this.delegate.append(record, signal);
  }

  barrier(request: JournalBarrierRequest): Awaitable<JournalBarrierAck> {
    if (this.#lastPayloadType === "context.compacted") {
      throw new Error("barrier failed");
    }
    return this.delegate.barrier(request);
  }

  findByRecordId(id: Parameters<ThreadJournal["findByRecordId"]>[0], signal?: AbortSignal): Awaitable<ThreadRecord | null> {
    return this.delegate.findByRecordId(id, signal);
  }

  findByCommandId(id: Parameters<ThreadJournal["findByCommandId"]>[0], signal?: AbortSignal): Awaitable<ThreadRecord | null> {
    return this.delegate.findByCommandId(id, signal);
  }

  close(): Awaitable<JournalCloseAck> {
    return this.delegate.close();
  }
}

/** 1 token per item keeps a large window far below any token threshold. */
const tinyEstimator: TokenEstimator = {
  estimateText: () => 0,
  estimateItem: () => 1,
  estimateItems: (items) => items.length,
  estimateFragments: () => 0,
  estimateToolSpecs: () => 0,
};

function createItemCountActor(
  journal: ThreadJournal,
  maxContextItems: number,
  extraBudget: { readonly keepLatestItems?: number } = {},
): ThreadActor {
  return new ThreadActor({
    threadId: THREAD_ID,
    mailboxCapacity: 16,
    completedResultCapacity: 16,
    journal,
    clock: new FakeClock("2026-01-01T00:00:00.000Z"),
    recordIds: new DeterministicIdSource("record", 1),
    internalCommandIds: new DeterministicIdSource("internal-command", 1),
    stepSnapshotMaterialSource: materialSource,
    stepSnapshotLimits: { ...STORED_STEP_SNAPSHOT_LIMITS, maxContextItems },
    maxPendingSteerItems: 4,
    maxPendingSteerBytes: 1024,
    maxSteerItemBytes: 256,
    contextBudget: {
      estimator: tinyEstimator,
      contextWindowTokens: 1_000_000,
      reserveOutputTokens: 0,
      compactAtRatio: 0.8,
      ...(extraBudget.keepLatestItems === undefined ? {} : { keepLatestItems: extraBudget.keepLatestItems }),
    },
  });
}

/** Appends many tiny assistant messages before capturing the second step, then reports any capture error. */
async function runManyItemTurn(actor: ThreadActor, itemCount: number): Promise<unknown> {
  let captured: unknown = null;
  await actor.startTurnTask(TURN_ID, CORRELATION, {
    run: async ({ startSamplingStep, completeSamplingStep, commandSink }: TurnTaskContext) => {
      await startSamplingStep(STEP_ONE, 1);
      for (let index = 0; index < itemCount; index += 1) {
        await commandSink.submit({
          commandId: commandId(`append-${index}`),
          causationId: null,
          correlationId: CORRELATION,
          command: {
            type: "modelItem.append",
            item: {
              itemType: "assistant_message",
              itemId: modelItemId(`assistant-${index}`),
              threadId: THREAD_ID,
              turnId: TURN_ID,
              stepId: STEP_ONE,
              text: `reply ${index}`,
            },
          },
        });
      }
      await completeSamplingStep(STEP_ONE, null, null);
      try {
        await startSamplingStep(STEP_TWO, 2);
      } catch (error) {
        captured = error;
      }
      return { type: "failed", failure: { code: "done", message: "fixture complete" } };
    },
  });
  await actor.waitForTurnTask();
  return captured;
}

describe("ThreadActor item-count-driven compaction", () => {
  it("compacts on item count alone when many tiny items fill the window below the token threshold", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const actor = createItemCountActor(journal, 10);
    await prepareTurn(actor);
    const error = await runManyItemTurn(actor, 30);

    // The second capture succeeds (no step_snapshot_limit_exceeded) because the
    // item count alone triggered a compaction first.
    expect(error).toBeNull();
    expect(journal.readAll().some((record) => record.payload.type === "context.compacted")).toBe(true);
    const stepTwo = actor.state()!.samplingSteps[1]!.snapshot;
    expect(stepTwo.context.itemIds.length).toBeLessThanOrEqual(10);
    await actor.stop();
  });

  it("does not compact a window that fits the item cap", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const actor = createItemCountActor(journal, 100);
    await prepareTurn(actor);
    const error = await runManyItemTurn(actor, 3);

    expect(error).toBeNull();
    expect(journal.readAll().some((record) => record.payload.type === "context.compacted")).toBe(false);
    await actor.stop();
  });

  it("still hard-fails with step_snapshot_limit_exceeded when retention cannot fit the cap", async () => {
    // maxContextItems=4 but keepLatestItems=10 forces the plan to retain more
    // items than the snapshot cap, so the cap remains a true last line of defense.
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const actor = createItemCountActor(journal, 4, { keepLatestItems: 10 });
    await prepareTurn(actor);
    const error = await runManyItemTurn(actor, 20);

    expect(error).toBeInstanceOf(StepSnapshotLimitError);
    expect(error).toMatchObject({ code: "step_snapshot_limit_exceeded" });
    await actor.stop();
  });
});
