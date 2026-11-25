import {
  DeterministicIdSource,
  FakeClock,
} from "@nexora-codeworks/testkit";
import { describe, expect, it } from "vitest";

import {
  CommandIdCollisionError,
  ThreadActor,
  ThreadActorBusyError,
  ThreadActorFaultedError,
  ThreadActorInternalCommandError,
  ThreadActorLoadingError,
  ThreadActorMailboxFullError,
  ThreadActorStoppedError,
} from "../../../src/application/actor/thread-actor.js";
import {
  StepSnapshotCaptureError,
  StepSnapshotLimitError,
  type StepSnapshotMaterialSource,
  type StepSnapshotMaterialSourceRequest,
} from "../../../src/application/actor/step-snapshot-capture.js";
import type { TurnTaskContext } from "../../../src/application/actor/turn-task.js";
import type {
  ThreadCommand,
  ThreadCommandSubmission,
} from "../../../src/application/actor/thread-command.js";
import { InMemoryProjectionStore } from "../../../src/adapters/persistence/in-memory-projection-store.js";
import { InMemoryThreadJournal } from "../../../src/adapters/persistence/in-memory-thread-journal.js";
import { ThreadProjectionSync } from "../../../src/application/projection/thread-projection-sync.js";
import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import {
  commandId,
  commandRef,
  correlationId,
  eventId,
  eventRef,
  modelItemId,
  samplingStepId,
  threadId,
  toolCallId,
  turnId,
  type CommandId,
  type RecordId,
} from "../../../src/domain/model.js";
import type { ThreadRecord } from "../../../src/domain/records.js";
import type { Clock } from "../../../src/ports/clock.js";
import {
  isValidatedStepSnapshot,
  STORED_STEP_SNAPSHOT_LIMITS,
  type StepSnapshotLimits,
  type ValidatedStepSnapshot,
} from "../../../src/domain/step-snapshot.js";
import type { JournalCloseAck, ThreadJournal } from "../../../src/ports/thread-journal.js";
import { createStepSnapshotInput } from "../../fixtures/step-snapshot-fixture.js";
import { createRecordFactory } from "../../domain/record-fixture.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const NEXT_STEP_ID = samplingStepId("step-2");

const deterministicMaterialSource: StepSnapshotMaterialSource = ({ state }) => ({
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
    windowId: "window-1",
    itemIds: state.modelItems.map(({ id }) => id),
    fragments: [],
    estimatedTokens: 0,
    compactionCheckpointId: null,
  },
  policyRevision: "policy-1",
});

function submission(id: string, command: ThreadCommand): ThreadCommandSubmission {
  return {
    commandId: commandId(id),
    causationId: null,
    correlationId: correlationId("correlation-1"),
    command,
  };
}

function createActor(
  journal: ThreadJournal = new InMemoryThreadJournal(THREAD_ID),
  options: {
    mailboxCapacity?: number;
    completedResultCapacity?: number;
    recordIds?: DeterministicIdSource;
    clock?: Clock;
    stepSnapshotMaterialSource?: StepSnapshotMaterialSource;
    stepSnapshotLimits?: StepSnapshotLimits;
    maxPendingSteerItems?: number;
    maxPendingSteerBytes?: number;
    maxSteerItemBytes?: number;
    projectionSync?: ThreadProjectionSync;
  } = {},
): ThreadActor {
  return new ThreadActor({
    threadId: THREAD_ID,
    mailboxCapacity: options.mailboxCapacity ?? 16,
    completedResultCapacity: options.completedResultCapacity ?? 16,
    journal,
    clock: options.clock ?? new FakeClock("2026-01-01T00:00:00.000Z"),
    recordIds: options.recordIds ?? new DeterministicIdSource("record", 1),
    internalCommandIds: new DeterministicIdSource("internal-command", 1),
    stepSnapshotMaterialSource: options.stepSnapshotMaterialSource ?? deterministicMaterialSource,
    stepSnapshotLimits: options.stepSnapshotLimits ?? STORED_STEP_SNAPSHOT_LIMITS,
    maxPendingSteerItems: options.maxPendingSteerItems ?? 4,
    maxPendingSteerBytes: options.maxPendingSteerBytes ?? 1024,
    maxSteerItemBytes: options.maxSteerItemBytes ?? 256,
    ...(options.projectionSync === undefined ? {} : { projectionSync: options.projectionSync }),
  });
}

async function prepareSamplingTurn(actor: ThreadActor): Promise<void> {
  await actor.submit(submission("setup-create", { type: "thread.create", configRevision: "config-1" }));
  await actor.submit(submission("setup-queue", { type: "turn.queue", turnId: TURN_ID }));
  await actor.submit(
    submission("setup-prepare", {
      type: "turn.changePhase",
      turnId: TURN_ID,
      from: "queued",
      to: "preparing",
    }),
  );
  await actor.submit(
    submission("setup-sampling", {
      type: "turn.changePhase",
      turnId: TURN_ID,
      from: "preparing",
      to: "sampling",
    }),
  );
}

function startedToolExecutionRecords({
  callCount = 1,
  existingOutputIndexes = [],
  includeExecutions = true,
}: {
  readonly callCount?: number;
  readonly existingOutputIndexes?: readonly number[];
  readonly includeExecutions?: boolean;
} = {}): ThreadRecord[] {
  const factory = createRecordFactory({ thread: THREAD_ID });
  const callIds = Array.from({ length: callCount }, (_, index) => toolCallId(`call-${index + 1}`));
  const records: ThreadRecord[] = [
    factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "turn.queued", turnId: TURN_ID }),
    factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "queued", to: "preparing" }),
    factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "preparing", to: "sampling" }),
    factory.record({
      type: "samplingStep.started",
      turnId: TURN_ID,
      stepId: STEP_ID,
      ordinal: 1,
      consumedSteerItemIds: [],
      snapshot: createStepSnapshotInput({ stepId: STEP_ID }),
    }),
  ];
  for (const [index, callId] of callIds.entries()) {
    records.push(
      factory.record({
        type: "modelItem.appended",
        item: {
          itemType: "tool_call",
          itemId: modelItemId(`tool-call-${index + 1}`),
          threadId: THREAD_ID,
          turnId: TURN_ID,
          stepId: STEP_ID,
          callId,
          callIndex: index,
          name: "read_file",
          argumentsJson: JSON.stringify({ path: `${index + 1}.txt` }),
          argumentsHash: `sha256:args-${index + 1}`,
          providerItemId: `provider-item-${index + 1}`,
          providerCallId: `provider-call-${index + 1}`,
          providerOutputIndex: index,
        },
      }),
    );
  }
  records.push(
    factory.record({ type: "samplingStep.completed", turnId: TURN_ID, stepId: STEP_ID }),
    factory.record({ type: "turn.phaseChanged", turnId: TURN_ID, from: "sampling", to: "executingTools" }),
  );
  if (includeExecutions) {
    for (const [index, callId] of callIds.entries()) {
      records.push(
        factory.record({
          type: "toolExecution.started",
          turnId: TURN_ID,
          stepId: STEP_ID,
          callId,
          callIndex: index,
          name: "read_file",
          toolRevision: "tool-1",
          argumentsHash: `sha256:args-${index + 1}`,
        }),
      );
    }
  }
  for (const index of existingOutputIndexes) {
    const callId = callIds[index]!;
    records.push(
      factory.record({
        type: "modelItem.appended",
        item: {
          itemType: "tool_output",
          itemId: modelItemId(`tool-output-${index + 1}`),
          threadId: THREAD_ID,
          turnId: TURN_ID,
          stepId: STEP_ID,
          callId,
          callIndex: index,
          status: "ok",
          output: { content: `${index + 1}` },
          outputHash: hashCanonicalJson({ content: `${index + 1}` }),
        },
      }),
    );
  }
  return records;
}

function actorForRecoveryJournal(journal: ThreadJournal, existingRecords: readonly ThreadRecord[]): ThreadActor {
  return createActor(journal, { recordIds: new DeterministicIdSource("record", existingRecords.length + 1) });
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class FirstAppendBlockingJournal implements ThreadJournal {
  readonly #records: ThreadRecord[] = [];
  readonly #blockStarted = deferred<void>();
  readonly #blockedAppend = deferred<void>();
  readonly #blockedAppendNumber: number;
  #appendCount = 0;

  constructor(blockedAppendNumber = 1) {
    this.#blockedAppendNumber = blockedAppendNumber;
  }

  readAll(): readonly ThreadRecord[] {
    return structuredClone(this.#records);
  }

  findByRecordId(recordId: RecordId): ThreadRecord | null {
    return structuredClone(this.#records.find((record) => record.recordId === recordId) ?? null);
  }

  findByCommandId(id: CommandId): ThreadRecord | null {
    return structuredClone(
      this.#records.find(
        (record) => record.causationId.type === "command" && record.causationId.id === id,
      ) ?? null,
    );
  }

  async append(record: ThreadRecord): Promise<{ readonly recordSequence: number }> {
    this.#appendCount += 1;
    if (this.#appendCount === this.#blockedAppendNumber) {
      this.#blockStarted.resolve();
      await this.#blockedAppend.promise;
    }
    this.#records.push(structuredClone(record));
    return { recordSequence: record.recordSequence };
  }

  barrier({ throughRecordSequence }: { readonly throughRecordSequence: number }): { readonly highestDurableRecordSequence: number } {
    if (throughRecordSequence > this.#records.length) {
      throw new Error("barrier beyond append");
    }
    return { highestDurableRecordSequence: throughRecordSequence };
  }

  close(): JournalCloseAck {
    return { status: "closed", closedRecordSequence: this.#records.length, highestDurableRecordSequence: this.#records.length };
  }

  releaseBlockedAppend(): void {
    this.#blockedAppend.resolve();
  }

  waitUntilBlocked(): Promise<void> {
    return this.#blockStarted.promise;
  }
}

class BlockingBarrierJournal extends InMemoryThreadJournal {
  readonly #blockStarted = deferred<void>();
  readonly #blockedBarrier = deferred<void>();

  override async barrier(request: { readonly throughRecordSequence: number }): Promise<{ readonly highestDurableRecordSequence: number }> {
    this.#blockStarted.resolve();
    await this.#blockedBarrier.promise;
    return super.barrier(request) as { readonly highestDurableRecordSequence: number };
  }

  releaseBlockedBarrier(): void {
    this.#blockedBarrier.resolve();
  }

  waitUntilBarrierBlocked(): Promise<void> {
    return this.#blockStarted.promise;
  }
}

class FailingBarrierJournal extends InMemoryThreadJournal {
  override barrier(): { readonly highestDurableRecordSequence: number } {
    throw new Error("barrier failed");
  }
}

class FailingAppendJournal implements ThreadJournal {
  readonly #records: ThreadRecord[] = [];

  readAll(): readonly ThreadRecord[] {
    return structuredClone(this.#records);
  }

  findByRecordId(): ThreadRecord | null {
    return null;
  }

  findByCommandId(): ThreadRecord | null {
    return null;
  }

  append(): Promise<{ readonly recordSequence: number }> {
    return Promise.reject(new Error("append failed"));
  }

  barrier(): { readonly highestDurableRecordSequence: number } {
    return { highestDurableRecordSequence: 0 };
  }

  close(): JournalCloseAck {
    return { status: "closed", closedRecordSequence: this.#records.length, highestDurableRecordSequence: 0 };
  }
}

class FailBeforeCommitJournal extends InMemoryThreadJournal {
  readonly #failedAppendNumber: number;
  #appendCount = 0;
  #failed = false;

  constructor(failedAppendNumber: number) {
    super(THREAD_ID);
    this.#failedAppendNumber = failedAppendNumber;
  }

  override append(record: ThreadRecord, signal?: AbortSignal): { readonly recordSequence: number } {
    this.#appendCount += 1;
    if (!this.#failed && this.#appendCount === this.#failedAppendNumber) {
      this.#failed = true;
      throw new Error("append failed before commit");
    }
    return super.append(record, signal) as { readonly recordSequence: number };
  }
}

class CommitThenFailJournal extends InMemoryThreadJournal {
  readonly #failedAppendNumber: number;
  #appendCount = 0;
  #failed = false;

  constructor(thread: typeof THREAD_ID, failedAppendNumber = 1) {
    super(thread);
    this.#failedAppendNumber = failedAppendNumber;
  }

  override append(record: ThreadRecord, signal?: AbortSignal): { readonly recordSequence: number } {
    const result = super.append(record, signal) as { readonly recordSequence: number };
    this.#appendCount += 1;
    if (!this.#failed && this.#appendCount === this.#failedAppendNumber) {
      this.#failed = true;
      throw new Error("commit outcome unknown");
    }
    return result;
  }
}

class FailOnceOnRecoverableMarkerJournal extends InMemoryThreadJournal {
  #failed = false;

  constructor(thread: typeof THREAD_ID, records: readonly ThreadRecord[]) {
    super(thread);
    for (const record of records) {
      super.append(record);
    }
  }

  override append(record: ThreadRecord, signal?: AbortSignal): { readonly recordSequence: number } {
    if (!this.#failed && record.payload.type === "turn.recoverable") {
      this.#failed = true;
      throw new Error("recoverable marker append failed");
    }
    return super.append(record, signal) as { readonly recordSequence: number };
  }
}

class HangingReadJournal implements ThreadJournal {
  readAll(): Promise<readonly ThreadRecord[]> {
    return new Promise(() => undefined);
  }

  append(record: ThreadRecord): { readonly recordSequence: number } {
    return { recordSequence: record.recordSequence };
  }

  barrier({ throughRecordSequence }: { readonly throughRecordSequence: number }): { readonly highestDurableRecordSequence: number } {
    return { highestDurableRecordSequence: throughRecordSequence };
  }

  findByRecordId(): ThreadRecord | null {
    return null;
  }

  findByCommandId(): ThreadRecord | null {
    return null;
  }

  close(): Promise<JournalCloseAck> {
    return new Promise(() => undefined);
  }
}

class CloseRecordingJournal extends InMemoryThreadJournal {
  closeCalls = 0;
  failClose = false;

  override close(): JournalCloseAck {
    this.closeCalls += 1;
    if (this.failClose) {
      throw new Error("close failed");
    }
    return super.close();
  }
}

class HangingAppendJournal extends InMemoryThreadJournal {
  readonly #started = deferred<void>();

  override append(_record: ThreadRecord, signal?: AbortSignal): Promise<{ readonly recordSequence: number }> {
    this.#started.resolve();
    return new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }

  waitUntilStarted(): Promise<void> {
    return this.#started.promise;
  }
}

describe("ThreadActor", () => {
  it("drains accepted tool outputs through its task-owned terminal sink during stop", async () => {
    const records = startedToolExecutionRecords({ callCount: 2, includeExecutions: false });
    const journal = new InMemoryThreadJournal(THREAD_ID, records);
    const actor = actorForRecoveryJournal(journal, records);
    await actor.start();
    const ready = deferred<TurnTaskContext>();
    await actor.startTurnTask(TURN_ID, correlationId("correlation-1"), { async run(context) {
      ready.resolve(context);
      await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true }));
      await expect(context.commandSink.submit(submission("forbidden-approval", { type: "approval.request", turnId: TURN_ID, approvalId: "late" as never,
        intentHash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", summary: { title: "late", risk: "read", detailsHash: "hash" } }))).rejects.toBeInstanceOf(ThreadActorStoppedError);
      await expect(context.startSamplingStep(NEXT_STEP_ID, 2)).rejects.toBeDefined();
      for (let index = 0; index < 2; index += 1) {
        const output = { error: { code: "cancelled" } };
        await context.commandSink.submit(submission(`terminal-${index}`, { type: "modelItem.append", item: {
          itemType: "tool_output", itemId: modelItemId(`terminal-output-${index}`), threadId: THREAD_ID, turnId: TURN_ID, stepId: STEP_ID,
          callId: toolCallId(`call-${index + 1}`), callIndex: index, status: "cancelled", output, outputHash: hashCanonicalJson(output),
        } }));
      }
      return { type: "cancelled" };
    } });
    const context = await ready.promise;
    await actor.stop();
    expect(actor.runtimeState).toBe("stopped");
    expect(actor.state()?.turns[0]?.status).toBe("interrupted");
    expect(actor.state()?.modelItems.filter((item) => item.type === "tool_output").map((item) => item.type === "tool_output" ? item.callIndex : -1)).toEqual([0, 1]);
    await expect(context.commandSink.submit(submission("stale", { type: "turn.changePhase", turnId: TURN_ID, from: "executingTools", to: "sampling" }))).rejects.toThrow("stale");
  });

  it("finishes an active sampling step during cancellation before committing the turn terminal", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);
    const ready = deferred<void>();
    await actor.startTurnTask(TURN_ID, correlationId("correlation-1"), { async run(context) {
      await context.startSamplingStep(STEP_ID, 1);
      ready.resolve();
      await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true }));
      await context.failSamplingStep(STEP_ID, { code: "cancelled", message: "cancelled" });
      return { type: "cancelled" };
    } });
    await ready.promise;
    await actor.stop();
    expect(actor.runtimeState).toBe("stopped");
    expect(actor.state()?.samplingSteps[0]?.status).toBe("failed");
    expect(actor.state()?.turns[0]?.status).toBe("interrupted");
  });

  it("refuses new turns while owned resources have not converged", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);
    const resource = deferred<void>();
    await actor.startTurnTask(TURN_ID, correlationId("correlation-1"), { async run(context) {
      context.ownResource(resource.promise);
      return { type: "uncertain", failure: { code: "cleanup_unknown", message: "unknown" } };
    } });
    await actor.waitForTurnTask();
    const queue = submission("new-turn", { type: "turn.queue", turnId: turnId("turn-2") });
    await expect(actor.submit(queue)).rejects.toThrow("resources have not settled");
    resource.resolve();
    await Promise.resolve();
    await expect(actor.submit(queue)).resolves.toMatchObject({ status: "committed" });
    await actor.stop();
  });

  it("loads empty, active, and archived histories into independent runtime states", async () => {
    const empty = createActor();
    expect(empty.runtimeState).toBe("loading");
    await expect(empty.submit(submission("loading", { type: "thread.create", configRevision: "config-1" }))).rejects.toBeInstanceOf(
      ThreadActorLoadingError,
    );
    await empty.start();
    expect(empty.runtimeState).toBe("idle");
    expect(empty.state()).toBeNull();
    await empty.stop();

    const activeFactory = createRecordFactory();
    const activeJournal = new InMemoryThreadJournal(THREAD_ID);
    activeJournal.append(activeFactory.record({ type: "thread.created", configRevision: "config-1" }));
    activeJournal.append(activeFactory.record({ type: "turn.queued", turnId: TURN_ID }));
    const active = createActor(activeJournal);
    await active.start();
    expect(active.runtimeState).toBe("idle");
    expect(active.state()?.thread.activeTurnId).toBe(TURN_ID);
    await active.stop();

    const archivedFactory = createRecordFactory();
    const archivedJournal = new InMemoryThreadJournal(THREAD_ID);
    archivedJournal.append(archivedFactory.record({ type: "thread.created", configRevision: "config-1" }));
    archivedJournal.append(archivedFactory.record({ type: "thread.archived" }));
    const archived = createActor(archivedJournal);
    await archived.start();
    expect(archived.runtimeState).toBe("idle");
    expect(archived.state()?.thread.lifecycle).toBe("archived");
    await archived.stop();
  });

  it("recovers a started tool execution without output as uncertain before marking the Turn recoverable", async () => {
    const records = startedToolExecutionRecords();
    const journal = new InMemoryThreadJournal(THREAD_ID, records);
    const actor = actorForRecoveryJournal(journal, records);

    await actor.start();

    const state = actor.state();
    const toolOutputs = state?.modelItems.filter((item) => item.type === "tool_output") ?? [];
    expect(toolOutputs).toHaveLength(1);
    expect(toolOutputs[0]).toMatchObject({
      callId: toolCallId("call-1"),
      callIndex: 0,
      status: "uncertain",
      outputHash: hashCanonicalJson({
        error: {
          code: "uncertain_tool_execution",
          message: "Tool execution outcome is unknown; automatic retry is disabled.",
        },
      }),
    });
    expect(state?.turns[0]).toMatchObject({
      status: "recoverable",
      terminalFailure: {
        code: "uncertain_tool_execution",
        message: "One or more tool execution outcomes are unknown; automatic retry is disabled.",
      },
    });
    expect(state?.thread.activeTurnId).toBeNull();
    expect(journal.readAll().slice(-2).map((record) => record.payload.type)).toEqual([
      "modelItem.appended",
      "turn.recoverable",
    ]);
    await actor.stop();
  });

  it("recovers multiple missing tool outputs in callIndex order", async () => {
    const records = startedToolExecutionRecords({ callCount: 2 });
    const journal = new InMemoryThreadJournal(THREAD_ID, records);
    const actor = actorForRecoveryJournal(journal, records);

    await actor.start();

    expect(
      journal
        .readAll()
        .slice(-3)
        .map((record) =>
          record.payload.type === "modelItem.appended" && record.payload.item.itemType === "tool_output"
            ? record.payload.item.callIndex
            : record.payload.type,
        ),
    ).toEqual([0, 1, "turn.recoverable"]);
    expect(actor.state()?.modelItems.filter((item) => item.type === "tool_output")).toHaveLength(2);
    await actor.stop();
  });

  it("recovers only missing outputs and is idempotent across reloads", async () => {
    const records = startedToolExecutionRecords({ callCount: 2, existingOutputIndexes: [0] });
    const journal = new InMemoryThreadJournal(THREAD_ID, records);
    const actor = actorForRecoveryJournal(journal, records);

    await actor.start();

    const afterFirstStart = journal.readAll();
    expect(actor.state()?.modelItems.filter((item) => item.type === "tool_output")).toHaveLength(2);
    expect(afterFirstStart.filter((record) => record.payload.type === "turn.recoverable")).toHaveLength(1);
    await actor.stop();

    const reloaded = actorForRecoveryJournal(
      journal,
      afterFirstStart,
    );
    await reloaded.start();

    expect(journal.readAll()).toHaveLength(afterFirstStart.length);
    expect(reloaded.state()?.turns[0]?.status).toBe("recoverable");
    await reloaded.stop();
  });

  it("does not synthesize uncertain output for a tool call that never started executing", async () => {
    const records = startedToolExecutionRecords({ includeExecutions: false });
    const journal = new InMemoryThreadJournal(THREAD_ID, records);
    const actor = actorForRecoveryJournal(journal, records);

    await actor.start();

    expect(actor.state()?.modelItems.filter((item) => item.type === "tool_output")).toHaveLength(0);
    expect(actor.state()?.turns[0]?.status).toBe("executingTools");
    expect(journal.readAll()).toHaveLength(records.length);
    await actor.stop();
  });

  it("can reload after the uncertain output commits but the recoverable marker fails", async () => {
    const records = startedToolExecutionRecords();
    const journal = new FailOnceOnRecoverableMarkerJournal(THREAD_ID, records);
    const actor = actorForRecoveryJournal(journal, records);

    await expect(actor.start()).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(journal.readAll().filter((record) => record.payload.type === "modelItem.appended")).toHaveLength(2);
    expect(journal.readAll().filter((record) => record.payload.type === "turn.recoverable")).toHaveLength(0);

    const reloadedRecords = journal.readAll();
    const reloaded = actorForRecoveryJournal(journal, reloadedRecords);
    await reloaded.start();

    expect(journal.readAll().filter((record) => record.payload.type === "modelItem.appended")).toHaveLength(2);
    expect(journal.readAll().filter((record) => record.payload.type === "turn.recoverable")).toHaveLength(1);
    expect(reloaded.state()?.turns[0]?.status).toBe("recoverable");
    await reloaded.stop();
  });

  it("serializes concurrent commands into one continuous journal", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const actor = createActor(journal);
    await actor.start();
    const commands = [
      submission("command-1", { type: "thread.create", configRevision: "config-1" }),
      submission("command-2", { type: "turn.queue", turnId: TURN_ID }),
      submission("command-3", { type: "turn.changePhase", turnId: TURN_ID, from: "queued", to: "preparing" }),
      submission("command-4", { type: "turn.changePhase", turnId: TURN_ID, from: "preparing", to: "sampling" }),
      submission("command-5", { type: "turn.complete", turnId: TURN_ID }),
      submission("command-6", { type: "thread.archive" }),
    ];

    const results = await Promise.all(commands.map((command) => actor.submit(command)));
    const records = journal.readAll();

    expect(results.map(({ recordSequence }) => recordSequence)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(results.map(({ activitySequence }) => activitySequence)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(records.map(({ recordSequence }) => recordSequence)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(records.map(({ causationId }) => causationId)).toEqual(
      commands.map(({ commandId }) => commandRef(commandId)),
    );
    expect(records.map(({ correlationId }) => correlationId)).toEqual(
      Array.from({ length: 6 }, () => correlationId("correlation-1")),
    );
    expect(actor.runtimeState).toBe("idle");
    expect(actor.state()?.thread.lifecycle).toBe("archived");
    await actor.stop();
  });

  it("loads persisted SamplingStep snapshots", async () => {
    const factory = createRecordFactory();
    const journal = new InMemoryThreadJournal(THREAD_ID);
    journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));
    journal.append(factory.record({ type: "turn.queued", turnId: TURN_ID }));
    journal.append(
      factory.record({
        type: "turn.phaseChanged",
        turnId: TURN_ID,
        from: "queued",
        to: "preparing",
      }),
    );
    journal.append(
      factory.record({
        type: "turn.phaseChanged",
        turnId: TURN_ID,
        from: "preparing",
        to: "sampling",
      }),
    );
    journal.append(
      factory.record({
        type: "samplingStep.started",
        turnId: TURN_ID,
        stepId: STEP_ID,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({ stepId: STEP_ID }),
      }),
    );
    const actor = createActor(journal, {
      recordIds: new DeterministicIdSource("record", 6),
    });

    await expect(actor.start()).resolves.toBeUndefined();
    expect(actor.runtimeState).toBe("idle");
    expect(isValidatedStepSnapshot(actor.state()?.samplingSteps[0]?.snapshot)).toBe(true);
    await actor.stop();
  });

  it("enforces steer capacity and consumes durable steer input at a sampling boundary", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);
    const steerIds = Array.from({ length: 4 }, (_, index) => modelItemId(`steer-${index + 1}`));
    for (const [index, itemId] of steerIds.entries()) {
      await actor.submit(
        submission(`steer-command-${index + 1}`, {
          type: "turn.steer",
          turnId: TURN_ID,
          item: {
            itemType: "user_message",
            itemId,
            threadId: THREAD_ID,
            turnId: TURN_ID,
            text: `steer-${index + 1}`,
          },
        }),
      );
    }
    await expect(
      actor.submit(
        submission("steer-overflow", {
          type: "turn.steer",
          turnId: TURN_ID,
          item: {
            itemType: "user_message",
            itemId: modelItemId("steer-overflow"),
            threadId: THREAD_ID,
            turnId: TURN_ID,
            text: "overflow",
          },
        }),
      ),
    ).rejects.toThrow("Pending steer item capacity is full");
    expect(actor.state()?.pendingSteers.map(({ itemId }) => itemId)).toEqual(steerIds);

    let snapshot: ValidatedStepSnapshot | undefined;
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: async ({ startSamplingStep }) => {
        snapshot = await startSamplingStep(STEP_ID, 1);
        return { type: "failed", failure: { code: "done", message: "fixture complete" } };
      },
    });
    await actor.waitForTurnTask();

    expect(snapshot?.context.consumedSteerItemIds).toEqual(steerIds);
    expect(actor.state()?.pendingSteers).toEqual([]);
    expect(actor.state()?.samplingSteps[0]?.consumedSteerItemIds).toEqual(steerIds);
    await actor.stop();
  });

  it("lets a Turn task atomically capture pending steer at the sampling boundary", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);
    const capture = deferred<void>();
    let snapshot: ValidatedStepSnapshot | undefined;
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: async ({ startSamplingStep }) => {
        await capture.promise;
        snapshot = await startSamplingStep(STEP_ID, 1);
        return { type: "failed", failure: { code: "done", message: "fixture complete" } };
      },
    });
    const steerId = modelItemId("steer-task-boundary");
    await actor.submit(
      submission("steer-before-boundary", {
        type: "turn.steer",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: steerId,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "include this in the next sample",
        },
      }),
    );

    capture.resolve();
    await actor.waitForTurnTask();

    expect(snapshot).toMatchObject({
      id: STEP_ID,
      context: { consumedSteerItemIds: [steerId] },
    });
    expect(actor.state()?.samplingSteps[0]?.consumedSteerItemIds).toEqual([steerId]);
    expect(actor.state()?.pendingSteers).toEqual([]);
    await actor.stop();
  });

  it("gives the material source a detached frozen authority request", async () => {
    let sourceCalls = 0;
    let observedRequest: StepSnapshotMaterialSourceRequest | undefined;
    const actor = createActor(undefined, {
      stepSnapshotMaterialSource: (request) => {
        sourceCalls += 1;
        observedRequest = request;
        return deterministicMaterialSource(request);
      },
    });
    await actor.start();
    await prepareSamplingTurn(actor);
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: async ({ startSamplingStep }) => {
        await startSamplingStep(STEP_ID, 1);
        return { type: "failed", failure: { code: "done", message: "fixture complete" } };
      },
    });
    await actor.waitForTurnTask();

    expect(sourceCalls).toBe(1);
    expect(observedRequest).toMatchObject({
      turnId: TURN_ID,
      stepId: STEP_ID,
      ordinal: 1,
      capturedAt: "2026-01-01T00:00:00.000Z",
      state: {
        thread: {
          id: THREAD_ID,
          activeTurnId: TURN_ID,
          configRevision: "config-1",
        },
      },
    });
    expect(Object.isFrozen(observedRequest)).toBe(true);
    expect(Object.isFrozen(observedRequest?.state)).toBe(true);
    expect(Object.isFrozen(observedRequest?.state.thread)).toBe(true);
    expect(() => {
      const thread = observedRequest?.state.thread as unknown as { configRevision: string };
      thread.configRevision = "mutated";
    }).toThrow(TypeError);
    expect(actor.state()?.thread.configRevision).toBe("config-1");
    await actor.stop();
  });

  it.each(["throws", "returns an invalid Date"] as const)(
    "faults and settles capture when the Clock %s",
    async (mode) => {
      const journal = new InMemoryThreadJournal(THREAD_ID);
      const clockFailure = new Error("clock unavailable");
      let clockCalls = 0;
      const clock: Clock = {
        now: () => {
          clockCalls += 1;
          if (clockCalls <= 8) {
            return new Date("2026-01-01T00:00:00.000Z");
          }
          if (mode === "throws") {
            throw clockFailure;
          }
          return new Date(Number.NaN);
        },
      };
      const actor = createActor(journal, { clock });
      await actor.start();
      await prepareSamplingTurn(actor);
      const captureRejected = deferred<unknown>();
      await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
        run: async ({ startSamplingStep }) => {
          try {
            await startSamplingStep(STEP_ID, 1);
          } catch (error) {
            captureRejected.resolve(error);
            throw error;
          }
          return { type: "completed" };
        },
      });

      const captureError = await captureRejected.promise;
      await actor.waitForTurnTask();

      expect(captureError).toBeInstanceOf(ThreadActorFaultedError);
      expect((captureError as ThreadActorFaultedError).cause).toBe(actor.faultCause);
      expect(actor.runtimeState).toBe("faulted");
      if (mode === "throws") {
        expect(actor.faultCause).toBe(clockFailure);
      } else {
        expect(actor.faultCause).toBeInstanceOf(RangeError);
      }
      expect(journal.readAll().some(({ payload }) => payload.type === "samplingStep.started")).toBe(false);
      await expect(actor.stop()).resolves.toBeUndefined();
    },
  );

  it("keeps pending steer and permits a later capture after the material source throws", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const sourceFailure = new Error("material unavailable");
    let sourceCalls = 0;
    const actor = createActor(journal, {
      stepSnapshotMaterialSource: (request) => {
        sourceCalls += 1;
        if (sourceCalls === 1) {
          throw sourceFailure;
        }
        return deterministicMaterialSource(request);
      },
    });
    await actor.start();
    await prepareSamplingTurn(actor);
    const steerId = modelItemId("steer-after-source-failure");
    await actor.submit(
      submission("steer-after-source-failure-command", {
        type: "turn.steer",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: steerId,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "retain across source failure",
        },
      }),
    );
    let captureError: unknown;
    let failureHadNoStartedRecord = false;
    let pendingBeforeRetry: readonly (typeof steerId)[] = [];
    let successfulSnapshot: ValidatedStepSnapshot | undefined;
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: async ({ startSamplingStep }) => {
        try {
          await startSamplingStep(STEP_ID, 1);
        } catch (error) {
          captureError = error;
        }
        failureHadNoStartedRecord = journal
          .readAll()
          .every(({ payload }) => payload.type !== "samplingStep.started");
        pendingBeforeRetry = actor.state()?.pendingSteers.map(({ itemId }) => itemId) ?? [];
        successfulSnapshot = await startSamplingStep(STEP_ID, 1);
        return { type: "failed", failure: { code: "done", message: "fixture complete" } };
      },
    });
    await actor.waitForTurnTask();

    expect(captureError).toBeInstanceOf(StepSnapshotCaptureError);
    expect((captureError as StepSnapshotCaptureError).cause).toBe(sourceFailure);
    expect(failureHadNoStartedRecord).toBe(true);
    expect(pendingBeforeRetry).toEqual([steerId]);
    expect(successfulSnapshot?.context.consumedSteerItemIds).toEqual([steerId]);
    expect(
      journal.readAll().filter(({ payload }) => payload.type === "samplingStep.started"),
    ).toHaveLength(1);
    expect(actor.runtimeState).toBe("idle");
    await actor.stop();
  });

  it("keeps pending steer and permits a later capture after snapshot limits reject material", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    let sourceCalls = 0;
    const actor = createActor(journal, {
      stepSnapshotMaterialSource: (request) => {
        sourceCalls += 1;
        const material = deterministicMaterialSource(request);
        return sourceCalls === 1
          ? {
              ...material,
              model: {
                ...material.model,
                parameters: { note: "too large" },
              },
            }
          : material;
      },
      stepSnapshotLimits: {
        ...STORED_STEP_SNAPSHOT_LIMITS,
        maxParametersBytes: 4,
      },
    });
    await actor.start();
    await prepareSamplingTurn(actor);
    const steerId = modelItemId("steer-after-limits-failure");
    await actor.submit(
      submission("steer-after-limits-failure-command", {
        type: "turn.steer",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: steerId,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "retain across limits failure",
        },
      }),
    );
    let captureError: unknown;
    let failureHadNoStartedRecord = false;
    let pendingBeforeRetry: readonly (typeof steerId)[] = [];
    let successfulSnapshot: ValidatedStepSnapshot | undefined;
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: async ({ startSamplingStep }) => {
        try {
          await startSamplingStep(STEP_ID, 1);
        } catch (error) {
          captureError = error;
        }
        failureHadNoStartedRecord = journal
          .readAll()
          .every(({ payload }) => payload.type !== "samplingStep.started");
        pendingBeforeRetry = actor.state()?.pendingSteers.map(({ itemId }) => itemId) ?? [];
        successfulSnapshot = await startSamplingStep(STEP_ID, 1);
        return { type: "failed", failure: { code: "done", message: "fixture complete" } };
      },
    });
    await actor.waitForTurnTask();

    expect(captureError).toBeInstanceOf(StepSnapshotLimitError);
    expect(failureHadNoStartedRecord).toBe(true);
    expect(pendingBeforeRetry).toEqual([steerId]);
    expect(successfulSnapshot?.context.consumedSteerItemIds).toEqual([steerId]);
    expect(
      journal.readAll().filter(({ payload }) => payload.type === "samplingStep.started"),
    ).toHaveLength(1);
    expect(actor.runtimeState).toBe("idle");
    await actor.stop();
  });

  it("rejects external SamplingStep lifecycle commands without reserving command IDs", async () => {
    const actor = createActor();
    await actor.start();
    const startCommand = {
      type: "samplingStep.start",
      turnId: TURN_ID,
      stepId: STEP_ID,
      ordinal: 1,
      consumedSteerItemIds: [],
    } as unknown as ThreadCommand;

    await expect(actor.submit(submission("reusable-command", startCommand))).rejects.toBeInstanceOf(
      ThreadActorInternalCommandError,
    );
    await expect(
      actor.submit(
        submission("reusable-command", {
          type: "samplingStep.complete",
          turnId: TURN_ID,
          stepId: STEP_ID,
          usage: null,
          requestId: null,
        }),
      ),
    ).rejects.toBeInstanceOf(ThreadActorInternalCommandError);
    await expect(
      actor.submit(
        submission("reusable-command", {
          type: "samplingStep.fail",
          turnId: TURN_ID,
          stepId: STEP_ID,
          failure: { code: "failed", message: "failed" },
        }),
      ),
    ).rejects.toBeInstanceOf(ThreadActorInternalCommandError);

    await expect(
      actor.submit(
        submission("reusable-command", { type: "thread.create", configRevision: "config-1" }),
      ),
    ).resolves.toMatchObject({ recordSequence: 1 });
    expect(actor.runtimeState).toBe("idle");
    await actor.stop();
  });

  it("does not resolve capture until the SamplingStep record append is acknowledged", async () => {
    const journal = new FirstAppendBlockingJournal(5);
    const actor = createActor(journal);
    await actor.start();
    await prepareSamplingTurn(actor);
    let captureSettled = false;
    let snapshot: ValidatedStepSnapshot | undefined;
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: async ({ startSamplingStep }) => {
        const capture = startSamplingStep(STEP_ID, 1);
        void capture.then(
          () => {
            captureSettled = true;
          },
          () => {
            captureSettled = true;
          },
        );
        snapshot = await capture;
        return { type: "failed", failure: { code: "done", message: "fixture complete" } };
      },
    });
    await journal.waitUntilBlocked();
    await Promise.resolve();

    expect(captureSettled).toBe(false);
    expect(snapshot).toBeUndefined();
    expect(journal.readAll()).toHaveLength(4);
    expect(() => actor.state()).toThrow(ThreadActorBusyError);

    journal.releaseBlockedAppend();
    await actor.waitForTurnTask();
    const startedRecord = journal
      .readAll()
      .find(({ payload }) => payload.type === "samplingStep.started");
    if (startedRecord?.payload.type !== "samplingStep.started") {
      throw new Error("Expected the acknowledged SamplingStep record");
    }
    expect(snapshot).toEqual(startedRecord.payload.snapshot);
    expect(actor.state()?.samplingSteps[0]?.snapshot).toEqual(snapshot);
    await actor.stop();
  });

  it("preserves pending steer when the SamplingStep append fails before commit", async () => {
    const journal = new FailBeforeCommitJournal(6);
    const actor = createActor(journal);
    await actor.start();
    await prepareSamplingTurn(actor);
    const steerId = modelItemId("steer-before-failed-append");
    await actor.submit(
      submission("steer-before-failed-append-command", {
        type: "turn.steer",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: steerId,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "keep pending",
        },
      }),
    );
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: async ({ startSamplingStep }) => {
        await startSamplingStep(STEP_ID, 1);
        return { type: "completed" };
      },
    });
    await actor.waitForTurnTask();

    expect(actor.runtimeState).toBe("faulted");
    expect(actor.faultCause).toEqual(new Error("append failed before commit"));
    await expect(
      actor.submit(submission("after-step-append-failure", { type: "thread.archive" })),
    ).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(actor.runtimeState).toBe("faulted");
    expect(journal.readAll()).toHaveLength(5);
    expect(journal.readAll().at(-1)?.payload.type).toBe("turn.steerQueued");

    const reloaded = createActor(journal, {
      recordIds: new DeterministicIdSource("record", 6),
    });
    await reloaded.start();
    expect(reloaded.state()?.samplingSteps).toEqual([]);
    expect(reloaded.state()?.pendingSteers.map(({ itemId }) => itemId)).toEqual([steerId]);
    await reloaded.stop();
  });

  it("replays a committed SamplingStep after its append reports an unknown outcome", async () => {
    const journal = new CommitThenFailJournal(THREAD_ID, 6);
    const actor = createActor(journal);
    await actor.start();
    await prepareSamplingTurn(actor);
    const steerId = modelItemId("steer-before-uncertain-append");
    await actor.submit(
      submission("steer-before-uncertain-append-command", {
        type: "turn.steer",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: steerId,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "consume durably",
        },
      }),
    );
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: async ({ startSamplingStep }) => {
        await startSamplingStep(STEP_ID, 1);
        return { type: "completed" };
      },
    });
    await actor.waitForTurnTask();

    expect(actor.runtimeState).toBe("faulted");
    expect(actor.faultCause).toEqual(new Error("commit outcome unknown"));
    await expect(
      actor.submit(submission("after-uncertain-step-append", { type: "thread.archive" })),
    ).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(actor.runtimeState).toBe("faulted");
    expect(journal.readAll()).toHaveLength(6);
    expect(journal.readAll().at(-1)).toMatchObject({
      payload: {
        type: "samplingStep.started",
        stepId: STEP_ID,
        consumedSteerItemIds: [steerId],
        snapshot: {
          id: STEP_ID,
          context: { consumedSteerItemIds: [steerId] },
        },
      },
    });

    const reloaded = createActor(journal, {
      recordIds: new DeterministicIdSource("record", 7),
    });
    await reloaded.start();
    expect(reloaded.state()?.samplingSteps[0]).toMatchObject({
      id: STEP_ID,
      status: "active",
      consumedSteerItemIds: [steerId],
      snapshot: {
        id: STEP_ID,
        context: { consumedSteerItemIds: [steerId] },
      },
    });
    expect(reloaded.state()?.pendingSteers).toEqual([]);
    expect(isValidatedStepSnapshot(reloaded.state()?.samplingSteps[0]?.snapshot)).toBe(true);
    await reloaded.stop();
  });

  it("leaves steer accepted after the capture boundary for the next SamplingStep", async () => {
    const journal = new FirstAppendBlockingJournal(6);
    const actor = createActor(journal);
    await actor.start();
    await prepareSamplingTurn(actor);
    const capturedSteerId = modelItemId("steer-captured");
    await actor.submit(
      submission("steer-captured-command", {
        type: "turn.steer",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: capturedSteerId,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "capture now",
        },
      }),
    );
    const continueTask = deferred<void>();
    const firstCaptureCompleted = deferred<ValidatedStepSnapshot>();
    let secondSnapshot: ValidatedStepSnapshot | undefined;
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: async ({ startSamplingStep, completeSamplingStep }) => {
        const firstSnapshot = await startSamplingStep(STEP_ID, 1);
        firstCaptureCompleted.resolve(firstSnapshot);
        await continueTask.promise;
        await completeSamplingStep(STEP_ID, null, null);
        secondSnapshot = await startSamplingStep(NEXT_STEP_ID, 2);
        return { type: "failed", failure: { code: "done", message: "fixture complete" } };
      },
    });
    await journal.waitUntilBlocked();

    const lateSteerId = modelItemId("steer-late-boundary");
    const lateSteer = actor.submit(
      submission("steer-late-boundary-command", {
        type: "turn.steer",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: lateSteerId,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "capture next",
        },
      }),
    );
    journal.releaseBlockedAppend();
    const firstSnapshot = await firstCaptureCompleted.promise;
    await lateSteer;

    expect(firstSnapshot.context.consumedSteerItemIds).toEqual([capturedSteerId]);
    expect(actor.state()?.samplingSteps[0]?.consumedSteerItemIds).toEqual([capturedSteerId]);
    expect(actor.state()?.pendingSteers.map(({ itemId }) => itemId)).toEqual([lateSteerId]);

    continueTask.resolve();
    await actor.waitForTurnTask();
    expect(secondSnapshot).toMatchObject({
      id: NEXT_STEP_ID,
      context: { consumedSteerItemIds: [lateSteerId] },
    });
    expect(actor.state()?.samplingSteps[1]?.consumedSteerItemIds).toEqual([lateSteerId]);
    expect(actor.state()?.pendingSteers).toEqual([]);
    await actor.stop();
  });

  it("enforces UTF-8 steer byte limits without consuming command identity", async () => {
    const actor = createActor(undefined, {
      maxPendingSteerItems: 4,
      maxSteerItemBytes: 6,
      maxPendingSteerBytes: 8,
    });
    await actor.start();
    await prepareSamplingTurn(actor);
    await expect(
      actor.submit(
        submission("steer-byte-id", {
          type: "turn.steer",
          turnId: TURN_ID,
          item: {
            itemType: "user_message",
            itemId: modelItemId("steer-too-large"),
            threadId: THREAD_ID,
            turnId: TURN_ID,
            text: "你好呀",
          },
        }),
      ),
    ).rejects.toThrow("per-item byte limit");
    const accepted = await actor.submit(
      submission("steer-byte-id", {
        type: "turn.steer",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: modelItemId("steer-small"),
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "你",
        },
      }),
    );
    expect(accepted.recordSequence).toBe(5);
    expect(accepted.activitySequence).toBe(5);
    await expect(
      actor.submit(
        submission("steer-total-overflow", {
          type: "turn.steer",
          turnId: TURN_ID,
          item: {
            itemType: "user_message",
            itemId: modelItemId("steer-total-overflow"),
            threadId: THREAD_ID,
            turnId: TURN_ID,
            text: "好呀",
          },
        }),
      ),
    ).rejects.toThrow("Pending steer byte capacity is full");
    await actor.stop();
  });

  it("keeps processing commands while a Turn task runs and commits interrupt completion", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const actor = createActor(journal);
    await actor.start();
    await prepareSamplingTurn(actor);
    let observedSignal: AbortSignal | undefined;
    const runner = {
      run: ({ signal }: { signal: AbortSignal }) => {
        observedSignal = signal;
        return new Promise<{ type: "cancelled" }>((resolve) => {
          signal.addEventListener("abort", () => resolve({ type: "cancelled" }), { once: true });
        });
      },
    };

    await actor.startTurnTask(TURN_ID, correlationId("correlation-1"), runner);
    expect(actor.runtimeState).toBe("running");
    await actor.submit(
      submission("command-user-item", {
        type: "turn.steer",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: modelItemId("model-user-1"),
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "steer input",
        },
      }),
    );

    const interruptRequest = {
      commandId: commandId("command-interrupt"),
      turnId: TURN_ID,
      reason: "user" as const,
      correlationId: correlationId("correlation-interrupt"),
    };
    const interrupt = actor.interruptTurn(interruptRequest);
    const duplicates = Array.from({ length: 100 }, () =>
      actor.interruptTurn(structuredClone(interruptRequest)),
    );
    expect(duplicates.every((duplicate) => duplicate === interrupt)).toBe(true);
    await interrupt;

    expect(observedSignal?.aborted).toBe(true);
    expect(actor.runtimeState).toBe("idle");
    expect(actor.state()?.turns[0]).toMatchObject({
      status: "interrupted",
      interruptionReason: "user",
    });
    expect(journal.readAll().at(-1)).toMatchObject({
      causationId: commandRef(commandId("command-interrupt")),
      correlationId: correlationId("correlation-interrupt"),
      payload: {
        type: "turn.interrupted",
        turnId: TURN_ID,
        reason: "user",
      },
    });
    await expect(actor.interruptTurn(structuredClone(interruptRequest))).resolves.toBeUndefined();
    await expect(
      actor.interruptTurn({ ...interruptRequest, reason: "shutdown" }),
    ).rejects.toBeInstanceOf(CommandIdCollisionError);
    await actor.stop();

    const reloaded = createActor(journal, {
      recordIds: new DeterministicIdSource("record", 7),
    });
    await reloaded.start();
    await expect(reloaded.interruptTurn(structuredClone(interruptRequest))).resolves.toBeUndefined();
    expect(journal.readAll()).toHaveLength(6);
    await reloaded.stop();
  });

  it("fails an active SamplingStep atomically when the Turn task fails", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: async ({ startSamplingStep }) => {
        await startSamplingStep(STEP_ID, 1);
        return {
          type: "failed",
          failure: { code: "model_failed", message: "Model request failed" },
        };
      },
    });
    await actor.waitForTurnTask();

    expect(actor.state()?.turns[0]).toMatchObject({
      status: "failed",
      terminalFailure: { code: "model_failed", message: "Model request failed" },
    });
    expect(actor.state()?.samplingSteps[0]).toMatchObject({
      status: "failed",
      terminalFailure: { code: "model_failed", message: "Model request failed" },
    });
    expect(actor.runtimeState).toBe("idle");
    await actor.stop();
  });

  it("marks an interrupted Turn recoverable when task cancellation is uncertain", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);
    const runner = {
      run: ({ signal }: { signal: AbortSignal }) =>
        new Promise<{ type: "uncertain"; failure: { code: string; message: string } }>((resolve) => {
          signal.addEventListener(
            "abort",
            () =>
              resolve({
                type: "uncertain",
                failure: { code: "uncertain", message: "Process termination was not confirmed" },
              }),
            { once: true },
          );
        }),
    };

    await actor.startTurnTask(TURN_ID, correlationId("correlation-1"), runner);
    await actor.interruptTurn({
      commandId: commandId("command-interrupt"),
      turnId: TURN_ID,
      reason: "user",
      correlationId: correlationId("correlation-interrupt"),
    });

    expect(actor.state()?.turns[0]).toMatchObject({
      status: "recoverable",
      terminalFailure: { code: "uncertain", message: "Process termination was not confirmed" },
    });
    expect(actor.runtimeState).toBe("idle");
    await actor.stop();
  });

  it("commits a natural Turn task completion through the actor mailbox", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);

    await actor.startTurnTask(TURN_ID, correlationId("correlation-1"), {
      run: async ({ startSamplingStep, completeSamplingStep }) => {
        await startSamplingStep(STEP_ID, 1);
        await completeSamplingStep(STEP_ID, null, null);
        return { type: "completed" };
      },
    });
    await actor.waitForTurnTask();

    expect(actor.state()?.turns[0]?.status).toBe("completed");
    expect(actor.runtimeState).toBe("idle");
    await actor.stop();
  });

  it("keeps an accepted late steer pending instead of faulting on natural completion", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);
    const outcome = deferred<{ type: "completed" }>();
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: () => outcome.promise,
    });
    const steerId = modelItemId("steer-late");
    await actor.submit(
      submission("steer-late-command", {
        type: "turn.steer",
        turnId: TURN_ID,
        item: {
          itemType: "user_message",
          itemId: steerId,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "continue with this input",
        },
      }),
    );

    outcome.resolve({ type: "completed" });
    await actor.waitForTurnTask();

    expect(actor.runtimeState).toBe("idle");
    expect(actor.state()?.thread.activeTurnId).toBe(TURN_ID);
    expect(actor.state()?.pendingSteers.map(({ itemId }) => itemId)).toEqual([steerId]);
    await actor.stop();
  });

  it("does not let an unprocessed interrupt overtake an earlier completion", async () => {
    const journal = new FirstAppendBlockingJournal(5);
    const actor = createActor(journal);
    await actor.start();
    await prepareSamplingTurn(actor);
    const outcome = deferred<{ type: "completed" }>();
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: () => outcome.promise,
    });
    const appending = actor.submit(
      submission("command-user-item", {
        type: "modelItem.append",
        item: {
          itemType: "user_message",
          itemId: modelItemId("model-user-race"),
          threadId: THREAD_ID,
          turnId: TURN_ID,
          text: "queued before completion",
        },
      }),
    );
    await journal.waitUntilBlocked();
    outcome.resolve({ type: "completed" });
    await Promise.resolve();
    const interrupt = actor.interruptTurn({
      commandId: commandId("command-interrupt-late"),
      turnId: TURN_ID,
      reason: "user",
      correlationId: correlationId("correlation-interrupt"),
    });

    journal.releaseBlockedAppend();
    await appending;
    await actor.waitForTurnTask();
    await expect(interrupt).rejects.toThrow(`Turn is not active: ${TURN_ID}`);
    expect(actor.state()?.turns[0]?.status).toBe("completed");
    expect(actor.runtimeState).toBe("idle");
    await actor.stop();
  });

  it("rejects interrupt when task completion wins the terminal race", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);
    const outcome = deferred<{ type: "completed" }>();
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: () => outcome.promise,
    });
    const interrupt = actor.interruptTurn({
      commandId: commandId("command-interrupt-race"),
      turnId: TURN_ID,
      reason: "user",
      correlationId: correlationId("correlation-interrupt"),
    });
    await Promise.resolve();
    outcome.resolve({ type: "completed" });

    await expect(interrupt).rejects.toThrow("Turn reached completed before interrupt took effect");
    await actor.waitForTurnTask();
    expect(actor.state()?.turns[0]?.status).toBe("completed");
    await expect(
      actor.interruptTurn({
        commandId: commandId("command-interrupt-race"),
        turnId: TURN_ID,
        reason: "user",
        correlationId: correlationId("correlation-interrupt"),
      }),
    ).rejects.toThrow(`Turn is not active: ${TURN_ID}`);
    await actor.stop();
  });

  it("rejects an interrupt command ID collision before cancelling the task", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);
    const outcome = deferred<{ type: "completed" }>();
    let taskSignal: AbortSignal | undefined;
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: ({ signal }) => {
        taskSignal = signal;
        return outcome.promise;
      },
    });

    await expect(
      actor.interruptTurn({
        commandId: commandId("setup-create"),
        turnId: TURN_ID,
        reason: "user",
        correlationId: correlationId("correlation-task"),
      }),
    ).rejects.toBeInstanceOf(CommandIdCollisionError);
    expect(taskSignal?.aborted).toBe(false);
    expect(actor.runtimeState).toBe("running");

    outcome.resolve({ type: "completed" });
    await actor.waitForTurnTask();
    expect(actor.runtimeState).toBe("idle");
    await actor.stop();
  });

  it("reserves an accepted interrupt command ID until terminal commit", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);
    const cancelled = deferred<{ type: "cancelled" }>();
    const interrupted = deferred<void>();
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: ({ signal }) => {
        signal.addEventListener("abort", () => interrupted.resolve(), { once: true });
        return cancelled.promise;
      },
    });
    const request = {
      commandId: commandId("command-reserved-interrupt"),
      turnId: TURN_ID,
      reason: "user" as const,
      correlationId: correlationId("correlation-interrupt"),
    };
    const interrupt = actor.interruptTurn(request);
    await interrupted.promise;

    await expect(
      actor.submit({
        commandId: request.commandId,
        causationId: null,
        correlationId: correlationId("correlation-other"),
        command: {
          type: "modelItem.append",
          item: {
            itemType: "user_message",
            itemId: modelItemId("model-collision"),
            threadId: THREAD_ID,
            turnId: TURN_ID,
            text: "collision",
          },
        },
      }),
    ).rejects.toBeInstanceOf(CommandIdCollisionError);

    cancelled.resolve({ type: "cancelled" });
    await expect(interrupt).resolves.toBeUndefined();
    expect(actor.runtimeState).toBe("idle");
    await actor.stop();
  });

  it("rejects external terminal commands while a live task owns the Turn", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);
    const outcome = deferred<{ type: "completed" }>();
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: () => outcome.promise,
    });

    await expect(
      actor.submit(submission("external-complete", { type: "turn.complete", turnId: TURN_ID })),
    ).rejects.toThrow("live Turn task owns terminal state transitions");
    outcome.resolve({ type: "completed" });
    await actor.waitForTurnTask();

    expect(actor.runtimeState).toBe("idle");
    expect(actor.state()?.turns[0]?.status).toBe("completed");
    await actor.stop();
  });

  it("interrupts the active Turn task before graceful shutdown", async () => {
    const actor = createActor();
    await actor.start();
    await prepareSamplingTurn(actor);
    await actor.startTurnTask(TURN_ID, correlationId("correlation-1"), {
      run: ({ signal }) =>
        new Promise<{ type: "cancelled" }>((resolve) => {
          signal.addEventListener("abort", () => resolve({ type: "cancelled" }), { once: true });
        }),
    });

    await actor.stop();

    expect(actor.runtimeState).toBe("stopped");
    expect(actor.state()?.turns[0]).toMatchObject({
      status: "interrupted",
      interruptionReason: "shutdown",
    });
  });

  it("does not expose reducer state before journal commit", async () => {
    const journal = new FirstAppendBlockingJournal(2);
    const actor = createActor(journal);
    await actor.start();
    await actor.submit(
      submission("command-create", { type: "thread.create", configRevision: "config-1" }),
    );
    const queueing = actor.submit(
      submission("command-queue", { type: "turn.queue", turnId: TURN_ID }),
    );
    await journal.waitUntilBlocked();

    expect(() => actor.state()).toThrow(ThreadActorBusyError);
    expect(actor.runtimeState).toBe("idle");
    expect(journal.readAll()).toHaveLength(1);

    journal.releaseBlockedAppend();
    await queueing;
    expect(actor.state()?.thread.activeTurnId).toBe(TURN_ID);
    expect(actor.runtimeState).toBe("idle");
    await actor.stop();
  });

  it("reuses pending and completed command results without duplicate records", async () => {
    const journal = new FirstAppendBlockingJournal();
    const actor = createActor(journal);
    await actor.start();
    const command = submission("command-1", { type: "thread.create", configRevision: "config-1" });

    const first = actor.submit(command);
    const duplicatePending = actor.submit(structuredClone(command));
    expect(duplicatePending).toBe(first);
    await expect(
      actor.submit(submission("command-1", { type: "thread.create", configRevision: "different" })),
    ).rejects.toBeInstanceOf(CommandIdCollisionError);

    journal.releaseBlockedAppend();
    const firstResult = await first;
    expect(await actor.submit(structuredClone(command))).toBe(firstResult);
    expect(journal.readAll()).toHaveLength(1);
    await actor.stop();
  });

  it("rejects invalid commands without faulting or consuming sequences", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const actor = createActor(journal);
    await actor.start();
    const invalid = submission("command-invalid", { type: "turn.queue", turnId: TURN_ID });

    const firstError = await actor.submit(invalid).catch((error: unknown) => error);
    const secondError = await actor.submit(structuredClone(invalid)).catch((error: unknown) => error);

    expect(firstError).toBeInstanceOf(Error);
    expect(secondError).toBeInstanceOf(Error);
    expect(secondError).not.toBe(firstError);
    expect(actor.runtimeState).toBe("idle");
    expect(journal.readAll()).toEqual([]);
    const created = await actor.submit(
      submission("command-create", { type: "thread.create", configRevision: "config-1" }),
    );
    expect(created.recordSequence).toBe(1);
    expect(created.activitySequence).toBe(1);
    await actor.stop();
  });

  it("rejects overflow immediately without caching the command ID", async () => {
    const journal = new FirstAppendBlockingJournal();
    const actor = createActor(journal, { mailboxCapacity: 1 });
    await actor.start();

    const creating = actor.submit(
      submission("command-create", { type: "thread.create", configRevision: "config-1" }),
    );
    const queueing = actor.submit(submission("command-queue", { type: "turn.queue", turnId: TURN_ID }));
    const phase = submission("command-phase", {
      type: "turn.changePhase",
      turnId: TURN_ID,
      from: "queued",
      to: "preparing",
    });
    await expect(actor.submit(phase)).rejects.toBeInstanceOf(ThreadActorMailboxFullError);

    journal.releaseBlockedAppend();
    await creating;
    await queueing;
    await expect(actor.submit(phase)).resolves.toMatchObject({ recordSequence: 3 });
    await actor.stop();
  });

  it("drains accepted commands on stop without archiving the Thread", async () => {
    const journal = new FirstAppendBlockingJournal();
    const actor = createActor(journal);
    await actor.start();
    const creating = actor.submit(
      submission("command-create", { type: "thread.create", configRevision: "config-1" }),
    );
    const queueing = actor.submit(submission("command-queue", { type: "turn.queue", turnId: TURN_ID }));
    const stopping = actor.stop();

    await expect(
      actor.submit(submission("command-late", { type: "thread.archive" })),
    ).rejects.toBeInstanceOf(ThreadActorStoppedError);
    journal.releaseBlockedAppend();
    await Promise.all([creating, queueing, stopping]);

    expect(actor.runtimeState).toBe("stopped");
    expect(actor.state()?.thread.lifecycle).toBe("active");
    expect(journal.readAll()).toHaveLength(2);
  });

  it("faults on append failure and rejects all accepted commands", async () => {
    const actor = createActor(new FailingAppendJournal());
    await actor.start();
    const creating = actor.submit(
      submission("command-create", { type: "thread.create", configRevision: "config-1" }),
    );
    const queueing = actor.submit(submission("command-queue", { type: "turn.queue", turnId: TURN_ID }));

    await expect(creating).rejects.toBeInstanceOf(ThreadActorFaultedError);
    await expect(queueing).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(actor.runtimeState).toBe("faulted");
    expect(actor.faultCause).toEqual(new Error("append failed"));
    await expect(
      actor.submit(submission("command-late", { type: "thread.archive" })),
    ).rejects.toBeInstanceOf(ThreadActorFaultedError);
    await actor.stop();
    expect(actor.runtimeState).toBe("faulted");
  });

  it("faults when the record ID source reuses an existing ID", async () => {
    const duplicateIds = {
      next: () => "record-1",
    };
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const factory = createRecordFactory();
    journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));
    const reloaded = new ThreadActor({
      threadId: THREAD_ID,
      mailboxCapacity: 4,
      completedResultCapacity: 4,
      journal,
      clock: new FakeClock("2026-01-01T00:00:00.000Z"),
      recordIds: duplicateIds,
      internalCommandIds: new DeterministicIdSource("internal-command", 1),
      stepSnapshotMaterialSource: deterministicMaterialSource,
      stepSnapshotLimits: STORED_STEP_SNAPSHOT_LIMITS,
      maxPendingSteerItems: 4,
      maxPendingSteerBytes: 1024,
      maxSteerItemBytes: 256,
    });
    await reloaded.start();

    await expect(
      reloaded.submit(submission("command-archive", { type: "thread.archive" })),
    ).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(reloaded.runtimeState).toBe("faulted");
  });

  it("uses the durable journal to deduplicate commands after cache eviction and restart", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const create = submission("command-create", { type: "thread.create", configRevision: "config-1" });
    const actor = createActor(journal, { completedResultCapacity: 1 });
    await actor.start();
    const original = await actor.submit(create);
    await actor.submit(submission("command-archive", { type: "thread.archive" }));

    await expect(
      actor.submit(submission("command-create", { type: "thread.archive" })),
    ).rejects.toBeInstanceOf(CommandIdCollisionError);
    const retryFromAnotherRoute = {
      ...structuredClone(create),
      causationId: eventRef(eventId("event-retry")),
    };
    expect(await actor.submit(retryFromAnotherRoute)).toEqual({
      ...original,
      activitySequence: null,
    });
    expect(journal.readAll()).toHaveLength(2);
    await actor.stop();

    const reloaded = createActor(journal, {
      completedResultCapacity: 1,
      recordIds: new DeterministicIdSource("record", 3),
    });
    await reloaded.start();
    expect(await reloaded.submit(structuredClone(create))).toEqual({
      ...original,
      activitySequence: null,
    });
    expect(journal.readAll()).toHaveLength(2);
    await reloaded.stop();
  });

  it("continues activitySequence after loading durable history", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const first = createActor(journal);
    await first.start();
    await expect(
      first.submit(submission("command-invalid", { type: "turn.queue", turnId: TURN_ID })),
    ).rejects.toBeInstanceOf(Error);
    await first.submit(
      submission("command-create", { type: "thread.create", configRevision: "config-1" }),
    );
    await first.stop();

    const reloaded = createActor(journal, {
      recordIds: new DeterministicIdSource("record", 3),
    });
    await reloaded.start();
    const queued = await reloaded.submit(
      submission("command-queue", { type: "turn.queue", turnId: TURN_ID }),
    );
    expect(queued.activitySequence).toBe(2);
    await reloaded.stop();
  });

  it("fails loading when the journal belongs to another Thread", async () => {
    const otherThread = threadId("thread-other");
    const factory = createRecordFactory({ thread: otherThread });
    const journal = new InMemoryThreadJournal(otherThread, [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
    ]);
    const actor = createActor(journal);

    await expect(actor.start()).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(actor.runtimeState).toBe("faulted");
  });

  it("recovers an uncertain append through durable command lookup", async () => {
    const journal = new CommitThenFailJournal(THREAD_ID);
    const create = submission("command-create", { type: "thread.create", configRevision: "config-1" });
    const actor = createActor(journal);
    await actor.start();

    await expect(actor.submit(create)).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(actor.runtimeState).toBe("faulted");
    expect(actor.state()).toBeNull();
    expect(journal.readAll()).toHaveLength(1);

    const reloaded = createActor(journal, {
      recordIds: new DeterministicIdSource("record", 2),
    });
    await reloaded.start();
    await expect(reloaded.submit(structuredClone(create))).resolves.toMatchObject({
      recordSequence: 1,
      activitySequence: null,
    });
    expect(journal.readAll()).toHaveLength(1);
    await reloaded.stop();
  });

  it("settles a command handed directly to the mailbox consumer when abort races", async () => {
    const actor = createActor();
    await actor.start();

    const creating = actor.submit(
      submission("command-create", { type: "thread.create", configRevision: "config-1" }),
    );
    actor.abort(new Error("forced shutdown"));

    await expect(creating).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(actor.runtimeState).toBe("faulted");
  });

  it("aborts a stuck journal load and settles start", async () => {
    const actor = createActor(new HangingReadJournal());
    const starting = actor.start();

    actor.abort(new Error("forced shutdown"));

    await expect(starting).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(actor.runtimeState).toBe("faulted");
  });

  it("aborts a stuck append and settles accepted commands", async () => {
    const journal = new HangingAppendJournal(THREAD_ID);
    const actor = createActor(journal);
    await actor.start();
    const creating = actor.submit(
      submission("command-create", { type: "thread.create", configRevision: "config-1" }),
    );
    const queueing = actor.submit(
      submission("command-queue", { type: "turn.queue", turnId: TURN_ID }),
    );
    await journal.waitUntilStarted();

    actor.abort(new Error("forced shutdown"));

    await expect(creating).rejects.toBeInstanceOf(ThreadActorFaultedError);
    await expect(queueing).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(actor.runtimeState).toBe("faulted");
    await actor.stop();
  });

  it("closes the journal on clean stop and surfaces close failures", async () => {
    const journal = new CloseRecordingJournal(THREAD_ID);
    const actor = createActor(journal);
    await actor.start();
    await actor.stop();
    expect(journal.closeCalls).toBe(1);
    expect(actor.runtimeState).toBe("stopped");

    const failingJournal = new CloseRecordingJournal(THREAD_ID);
    failingJournal.failClose = true;
    const failingActor = createActor(failingJournal);
    await failingActor.start();
    await expect(failingActor.stop()).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(failingActor.runtimeState).toBe("faulted");
  });

  it("does not resolve commands until journal barrier completes", async () => {
    const journal = new BlockingBarrierJournal(THREAD_ID);
    const actor = createActor(journal);
    await actor.start();
    let settled = false;
    const creating = actor
      .submit(submission("command-create", { type: "thread.create", configRevision: "config-1" }))
      .finally(() => {
        settled = true;
      });
    await journal.waitUntilBarrierBlocked();
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(() => actor.state()).toThrow(ThreadActorBusyError);

    journal.releaseBlockedBarrier();
    await creating;
    expect(actor.state()?.thread.configRevision).toBe("config-1");
    await actor.stop();
  });

  it("faults when journal barrier fails", async () => {
    const actor = createActor(new FailingBarrierJournal(THREAD_ID));
    await actor.start();

    await expect(
      actor.submit(submission("command-create", { type: "thread.create", configRevision: "config-1" })),
    ).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(actor.runtimeState).toBe("faulted");
    await expect(
      actor.submit(submission("command-queue", { type: "turn.queue", turnId: TURN_ID })),
    ).rejects.toBeInstanceOf(ThreadActorFaultedError);
    await actor.stop();
  });

  it("does not restart after a graceful stop", async () => {
    const actor = createActor();
    await actor.start();
    await actor.stop();

    await expect(actor.start()).rejects.toBeInstanceOf(ThreadActorStoppedError);
  });

  it("faults when existing journal history cannot be replayed", async () => {
    const factory = createRecordFactory();
    const invalid = factory.record({ type: "thread.created", configRevision: "config-1" });
    const journal: ThreadJournal = {
      readAll: () => [{ ...invalid, recordSequence: 2 }],
      append: () => ({ recordSequence: 1 }),
      barrier: () => ({ highestDurableRecordSequence: 1 }),
      findByRecordId: () => null,
      findByCommandId: () => null,
      close: () => ({ status: "closed", closedRecordSequence: 0, highestDurableRecordSequence: 0 }),
    };
    const actor = createActor(journal);

    await expect(actor.start()).rejects.toBeInstanceOf(ThreadActorFaultedError);
    expect(actor.runtimeState).toBe("faulted");
    await expect(actor.start()).rejects.toBeInstanceOf(ThreadActorFaultedError);
  });

  it("validates actor capacities", () => {
    expect(() =>
      new ThreadActor({
        threadId: THREAD_ID,
        mailboxCapacity: 1,
        completedResultCapacity: 0,
        journal: new InMemoryThreadJournal(THREAD_ID),
        clock: new FakeClock("2026-01-01T00:00:00.000Z"),
        recordIds: new DeterministicIdSource("record", 1),
        internalCommandIds: new DeterministicIdSource("internal-command", 1),
        stepSnapshotMaterialSource: deterministicMaterialSource,
        stepSnapshotLimits: STORED_STEP_SNAPSHOT_LIMITS,
        maxPendingSteerItems: 4,
        maxPendingSteerBytes: 1024,
        maxSteerItemBytes: 256,
      }),
    ).toThrow("completed result capacity must be a positive safe integer");
    expect(() =>
      createActor(undefined, {
        maxPendingSteerItems: 5,
        stepSnapshotLimits: { ...STORED_STEP_SNAPSHOT_LIMITS, maxContextItems: 4 },
      }),
    ).toThrow("maxPendingSteerItems must fit the StepSnapshot context and JSON array limits");
    expect(() =>
      createActor(undefined, {
        stepSnapshotLimits: {
          ...STORED_STEP_SNAPSHOT_LIMITS,
          maxContextItems: STORED_STEP_SNAPSHOT_LIMITS.maxContextItems + 1,
        },
      }),
    ).toThrow("maxContextItems exceeds the storage schema v1 limit");
    expect(() =>
      createActor(undefined, {
        stepSnapshotLimits: {
          ...STORED_STEP_SNAPSHOT_LIMITS,
          jsonValue: { ...STORED_STEP_SNAPSHOT_LIMITS.jsonValue, maxDepth: 0 },
        },
      }),
    ).toThrow("jsonValue.maxDepth must be a positive safe integer");
    expect(() =>
      createActor(undefined, {
        stepSnapshotLimits: {
          ...STORED_STEP_SNAPSHOT_LIMITS,
          jsonValue: {
            ...STORED_STEP_SNAPSHOT_LIMITS.jsonValue,
            maxTotalBytes: STORED_STEP_SNAPSHOT_LIMITS.jsonValue.maxTotalBytes + 1,
          },
        },
      }),
    ).toThrow("jsonValue.maxTotalBytes exceeds the storage schema v1 limit");
  });

  it("owns the StepSnapshot limit configuration", async () => {
    const stepSnapshotLimits = structuredClone(STORED_STEP_SNAPSHOT_LIMITS);
    const actor = createActor(undefined, { stepSnapshotLimits });
    (stepSnapshotLimits as { maxContextItems: number }).maxContextItems = 0;

    await actor.start();
    await prepareSamplingTurn(actor);
    await actor.startTurnTask(TURN_ID, correlationId("correlation-owned-limits"), {
      run: async ({ startSamplingStep }) => {
        await startSamplingStep(STEP_ID, 1);
        return { type: "failed", failure: { code: "done", message: "fixture complete" } };
      },
    });
    await actor.waitForTurnTask();

    expect(actor.state()?.samplingSteps).toHaveLength(1);
    await actor.stop();
  });

  it("projects barrier-confirmed commits and catches up a lost projection on restart", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const projection = new InMemoryProjectionStore();
    const actor = createActor(journal, {
      projectionSync: new ThreadProjectionSync({ journal, projectionStore: projection }),
    });

    await actor.start();
    await actor.submit(submission("projection-create", { type: "thread.create", configRevision: "config-1" }));

    expect(projection.getWatermark(THREAD_ID)).toBe(1);
    expect(projection.readThread(THREAD_ID)?.state.thread.id).toBe(THREAD_ID);
    expect(actor.projectionFailure).toBeNull();
    await actor.stop();

    const freshProjection = new InMemoryProjectionStore();
    const restarted = createActor(journal, {
      projectionSync: new ThreadProjectionSync({ journal, projectionStore: freshProjection }),
    });
    await restarted.start();

    expect(freshProjection.getWatermark(THREAD_ID)).toBe(1);
    expect(freshProjection.readThread(THREAD_ID)?.state.thread.configRevision).toBe("config-1");
    await restarted.stop();
  });

  it("keeps journal commits successful when the projection write fails", async () => {
    const journal = new InMemoryThreadJournal(THREAD_ID);
    const failingProjection = new InMemoryProjectionStore();
    failingProjection.applyConfirmed = () => {
      throw new Error("projection write failed");
    };
    const actor = createActor(journal, {
      projectionSync: new ThreadProjectionSync({ journal, projectionStore: failingProjection }),
    });

    await actor.start();
    await expect(
      actor.submit(submission("projection-failure", { type: "thread.create", configRevision: "config-1" })),
    ).resolves.toMatchObject({ status: "committed" });

    expect(journal.readAll()).toHaveLength(1);
    expect(actor.projectionFailure?.message).toBe("projection write failed");
    await actor.stop();
  });
});
