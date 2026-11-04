import { DeterministicIdSource, FakeClock } from "@nexora-codeworks/testkit";
import { describe, expect, it } from "vitest";

import { InMemoryThreadJournal } from "../../../src/adapters/persistence/in-memory-thread-journal.js";
import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import type { StepSnapshotMaterialSource } from "../../../src/application/actor/step-snapshot-capture.js";
import {
  ThreadActor,
  ThreadActorInternalCommandError,
} from "../../../src/application/actor/thread-actor.js";
import type { ThreadCommand } from "../../../src/application/actor/thread-command.js";
import {
  ThreadSupervisor,
  ThreadSupervisorCapacityError,
  ThreadSupervisorStoppedError,
  ThreadSupervisorThreadBusyError,
} from "../../../src/application/actor/thread-supervisor.js";
import {
  commandId,
  correlationId,
  samplingStepId,
  threadId,
  turnId,
  type ThreadId,
} from "../../../src/domain/model.js";
import { STORED_STEP_SNAPSHOT_LIMITS } from "../../../src/domain/step-snapshot.js";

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

const FIRST_THREAD_ID = threadId("thread-1");
const SECOND_THREAD_ID = threadId("thread-2");
const TURN_ID = turnId("turn-1");

function createHarness(maxLoadedThreads = 2): {
  readonly supervisor: ThreadSupervisor;
  readonly journals: Map<ThreadId, InMemoryThreadJournal>;
  readonly creationCounts: Map<ThreadId, number>;
} {
  const journals = new Map<ThreadId, InMemoryThreadJournal>();
  const creationCounts = new Map<ThreadId, number>();
  const supervisor = new ThreadSupervisor({
    maxLoadedThreads,
    createActor: (id) => {
      creationCounts.set(id, (creationCounts.get(id) ?? 0) + 1);
      let journal = journals.get(id);
      if (!journal) {
        journal = new InMemoryThreadJournal(id);
        journals.set(id, journal);
      }
      const generation = creationCounts.get(id)!;
      return new ThreadActor({
        threadId: id,
        mailboxCapacity: 8,
        completedResultCapacity: 8,
        journal,
        clock: new FakeClock("2026-01-01T00:00:00.000Z"),
        recordIds: new DeterministicIdSource(`${id}-record-generation-${generation}`, 1),
        internalCommandIds: new DeterministicIdSource(`${id}-internal-generation-${generation}`, 1),
        stepSnapshotMaterialSource: deterministicMaterialSource,
        stepSnapshotLimits: STORED_STEP_SNAPSHOT_LIMITS,
        maxPendingSteerItems: 4,
        maxPendingSteerBytes: 1024,
        maxSteerItemBytes: 256,
      });
    },
  });
  return { supervisor, journals, creationCounts };
}

function submission(id: string, command: ThreadCommand) {
  return {
    commandId: commandId(id),
    causationId: null,
    correlationId: correlationId(`correlation-${id}`),
    command,
  };
}

describe("ThreadSupervisor", () => {
  it("deduplicates concurrent loads of the same Thread", async () => {
    const { supervisor, creationCounts } = createHarness();

    const [first, second] = await Promise.all([
      supervisor.load(FIRST_THREAD_ID),
      supervisor.load(FIRST_THREAD_ID),
    ]);

    expect(second).toBe(first);
    expect(creationCounts.get(FIRST_THREAD_ID)).toBe(1);
    expect(supervisor.loadedThreadCount).toBe(1);
    await supervisor.stop();
  });

  it("enforces a hard loaded Thread capacity without eviction", async () => {
    const { supervisor } = createHarness(1);
    await supervisor.load(FIRST_THREAD_ID);

    await expect(supervisor.load(SECOND_THREAD_ID)).rejects.toBeInstanceOf(
      ThreadSupervisorCapacityError,
    );
    expect(supervisor.get(FIRST_THREAD_ID)).not.toBeNull();
    await supervisor.stop();
  });

  it("rejects internal-only commands before loading a Thread", async () => {
    const { supervisor, creationCounts } = createHarness(1);

    await expect(
      supervisor.submit(
        FIRST_THREAD_ID,
        submission("internal-step", {
          type: "samplingStep.complete",
          turnId: TURN_ID,
          stepId: samplingStepId("step-1"),
          usage: null,
          requestId: null,
        }),
      ),
    ).rejects.toBeInstanceOf(ThreadActorInternalCommandError);

    expect(supervisor.loadedThreadCount).toBe(0);
    expect(creationCounts.get(FIRST_THREAD_ID)).toBeUndefined();
    await expect(supervisor.load(SECOND_THREAD_ID)).resolves.toBeInstanceOf(ThreadActor);
    await supervisor.stop();
  });

  it("isolates Thread state and command ordering", async () => {
    const { supervisor, journals } = createHarness();

    await Promise.all([
      supervisor.submit(
        FIRST_THREAD_ID,
        submission("first-create", { type: "thread.create", configRevision: "config-1" }),
      ),
      supervisor.submit(
        SECOND_THREAD_ID,
        submission("second-create", { type: "thread.create", configRevision: "config-2" }),
      ),
    ]);

    expect(journals.get(FIRST_THREAD_ID)?.readAll().map(({ recordSequence }) => recordSequence)).toEqual([1]);
    expect(journals.get(SECOND_THREAD_ID)?.readAll().map(({ recordSequence }) => recordSequence)).toEqual([1]);
    expect(supervisor.get(FIRST_THREAD_ID)?.state()?.thread.configRevision).toBe("config-1");
    expect(supervisor.get(SECOND_THREAD_ID)?.state()?.thread.configRevision).toBe("config-2");
    await supervisor.stop();
  });

  it("does not unload a Thread with a live Turn task", async () => {
    const { supervisor } = createHarness();
    const actor = await supervisor.load(FIRST_THREAD_ID);
    await actor.submit(
      submission("create", { type: "thread.create", configRevision: "config-1" }),
    );
    await actor.submit(submission("queue", { type: "turn.queue", turnId: TURN_ID }));
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: ({ signal }) =>
        new Promise<{ type: "cancelled" }>((resolve) => {
          signal.addEventListener("abort", () => resolve({ type: "cancelled" }), { once: true });
        }),
    });

    await expect(supervisor.unload(FIRST_THREAD_ID)).rejects.toBeInstanceOf(
      ThreadSupervisorThreadBusyError,
    );
    await supervisor.stop();
  });

  it("isolates actor faults and explicitly restarts a faulted entry", async () => {
    const { supervisor, creationCounts } = createHarness();
    const first = await supervisor.load(FIRST_THREAD_ID);
    const second = await supervisor.load(SECOND_THREAD_ID);
    first.abort(new Error("thread fault"));

    expect(supervisor.runtimeState).toBe("running");
    expect(second.runtimeState).toBe("idle");
    const restarted = await supervisor.restartFaulted(FIRST_THREAD_ID);
    expect(restarted).not.toBe(first);
    expect(creationCounts.get(FIRST_THREAD_ID)).toBe(2);
    await supervisor.stop();
  });

  it("retains a failed initial load as a faulted capacity entry until explicit unload", async () => {
    const supervisor = new ThreadSupervisor({
      maxLoadedThreads: 1,
      createActor: (id) =>
        new ThreadActor({
          threadId: id,
          mailboxCapacity: 4,
          completedResultCapacity: 4,
          journal:
            id === FIRST_THREAD_ID
              ? {
                  readAll: () => Promise.reject(new Error("load failed")),
                  append: () => ({ recordSequence: 1 }),
                  barrier: () => ({ highestDurableRecordSequence: 1 }),
                  findByRecordId: () => null,
                  findByCommandId: () => null,
                  close: () => ({ status: "closed", closedRecordSequence: 0, highestDurableRecordSequence: 0 }),
                }
              : new InMemoryThreadJournal(id),
          clock: new FakeClock("2026-01-01T00:00:00.000Z"),
          recordIds: new DeterministicIdSource(`${id}-record`, 1),
          internalCommandIds: new DeterministicIdSource(`${id}-internal`, 1),
          stepSnapshotMaterialSource: deterministicMaterialSource,
          stepSnapshotLimits: STORED_STEP_SNAPSHOT_LIMITS,
          maxPendingSteerItems: 4,
          maxPendingSteerBytes: 1024,
          maxSteerItemBytes: 256,
        }),
    });

    await expect(supervisor.load(FIRST_THREAD_ID)).rejects.toThrow("ThreadActor is faulted");
    expect(supervisor.get(FIRST_THREAD_ID)?.runtimeState).toBe("faulted");
    await expect(supervisor.load(SECOND_THREAD_ID)).rejects.toBeInstanceOf(
      ThreadSupervisorCapacityError,
    );
    await supervisor.unload(FIRST_THREAD_ID);
    await expect(supervisor.load(SECOND_THREAD_ID)).resolves.toBeInstanceOf(ThreadActor);
    await supervisor.stop();
  });

  it("does not let an overlapping unload delete a restarted actor", async () => {
    const { supervisor } = createHarness();
    const original = await supervisor.load(FIRST_THREAD_ID);
    original.abort(new Error("thread fault"));

    const unloading = supervisor.unload(FIRST_THREAD_ID);
    const restarted = await supervisor.restartFaulted(FIRST_THREAD_ID);
    await unloading;

    expect(supervisor.get(FIRST_THREAD_ID)).toBe(restarted);
    expect(supervisor.loadedThreadCount).toBe(1);
    await supervisor.stop();
  });

  it("keeps supervisor fault sticky when abort races with stop", async () => {
    const { supervisor } = createHarness();
    const actor = await supervisor.load(FIRST_THREAD_ID);
    await actor.submit(
      submission("create", { type: "thread.create", configRevision: "config-1" }),
    );
    await actor.submit(submission("queue", { type: "turn.queue", turnId: TURN_ID }));
    await actor.startTurnTask(TURN_ID, correlationId("correlation-task"), {
      run: ({ signal }) =>
        new Promise<{ type: "cancelled" }>((resolve) => {
          signal.addEventListener("abort", () => resolve({ type: "cancelled" }), { once: true });
        }),
    });

    const stopping = supervisor.stop();
    supervisor.abort(new Error("forced shutdown"));
    await stopping;

    expect(supervisor.runtimeState).toBe("faulted");
    expect(actor.runtimeState).toBe("faulted");
  });

  it("rejects new work after shutdown begins", async () => {
    const { supervisor } = createHarness();
    await supervisor.load(FIRST_THREAD_ID);
    await supervisor.stop();

    expect(supervisor.runtimeState).toBe("stopped");
    await expect(supervisor.load(SECOND_THREAD_ID)).rejects.toBeInstanceOf(
      ThreadSupervisorStoppedError,
    );
  });
});
