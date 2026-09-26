import { describe, expect, expectTypeOf, it } from "vitest";

import { InMemoryThreadJournal } from "../../src/adapters/persistence/in-memory-thread-journal.js";
import { commandId, modelItemId, samplingStepId, turnId } from "../../src/domain/model.js";
import type { ThreadJournal } from "../../src/ports/thread-journal.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../domain/record-fixture.js";
import { createStepSnapshotInput } from "../fixtures/step-snapshot-fixture.js";

describe("ThreadJournal port", () => {
  it("supports append, replay reads, and durable identity lookup", async () => {
    expectTypeOf<InMemoryThreadJournal>().toMatchTypeOf<ThreadJournal>();
    const journal: ThreadJournal = new InMemoryThreadJournal(FIXTURE_THREAD_ID);
    const factory = createRecordFactory();
    const record = factory.record({ type: "thread.created", configRevision: "config-1" });

    expect(await journal.append(record)).toEqual({ recordSequence: 1 });
    expect(await journal.barrier({ throughRecordSequence: 1 })).toEqual({
      highestDurableRecordSequence: 1,
    });

    expect(await journal.readAll()).toEqual([record]);
    expect(await journal.findByRecordId(record.recordId)).toEqual(record);
    expect(await journal.findByCommandId(commandId("command-1"))).toEqual(record);
  });

  it("deeply detaches stored StepSnapshots without granting validated runtime identity", async () => {
    const journal = new InMemoryThreadJournal(FIXTURE_THREAD_ID);
    const factory = createRecordFactory();
    const currentTurnId = turnId("turn-snapshot");
    const currentStepId = samplingStepId("step-snapshot");
    const contextItemId = modelItemId("context-snapshot");
    const snapshot = createStepSnapshotInput({
      stepId: currentStepId,
      itemIds: [contextItemId],
      parameters: { nested: { value: "before" } },
    });
    const expectedSnapshot = structuredClone(snapshot);
    const created = factory.record({ type: "thread.created", configRevision: "config-1" });
    const started = factory.record({
      type: "samplingStep.started",
      turnId: currentTurnId,
      stepId: currentStepId,
      ordinal: 1,
      consumedSteerItemIds: [],
      snapshot,
    });

    await journal.append(created);
    await journal.barrier({ throughRecordSequence: created.recordSequence });
    await journal.append(started);
    await journal.barrier({ throughRecordSequence: started.recordSequence });
    (snapshot.model.parameters.nested as { value: string }).value = "mutated source";
    (snapshot.tools.entries[0] as { revision: string }).revision = "mutated source";
    (snapshot.environment.workspaceRoots as string[])[0] = "/mutated-source";
    (snapshot.context.fragments[0] as { content: string }).content = "mutated source";

    const firstRead = (await journal.readAll())[1]!;
    if (firstRead.payload.type !== "samplingStep.started" || !firstRead.payload.snapshot) {
      throw new Error("Expected a SamplingStep start record with a snapshot");
    }
    const firstSnapshot = firstRead.payload.snapshot;
    expect(firstSnapshot).toEqual(expectedSnapshot);

    (firstSnapshot.model.parameters.nested as { value: string }).value = "mutated read";
    (firstSnapshot.tools.visibleSpecs[0]!.inputSchema as { type: string }).type =
      "mutated read";
    (firstSnapshot.context.itemIds as unknown as string[])[0] = "mutated-read";

    const byRecordId = await journal.findByRecordId(started.recordId);
    const byCommandId = await journal.findByCommandId(commandId("command-2"));
    if (
      byRecordId?.payload.type !== "samplingStep.started" ||
      !byRecordId.payload.snapshot ||
      byCommandId?.payload.type !== "samplingStep.started" ||
      !byCommandId.payload.snapshot
    ) {
      throw new Error("Expected SamplingStep records with snapshots from identity lookup");
    }
    const recordSnapshot = byRecordId.payload.snapshot;
    const commandSnapshot = byCommandId.payload.snapshot;
    (recordSnapshot.environment.workspaceRoots as string[])[0] = "/mutated-lookup";
    (recordSnapshot.tools.entries[0] as { revision: string }).revision = "mutated-lookup";
    (commandSnapshot.context.fragments[0] as { content: string }).content = "mutated-lookup";
    (commandSnapshot.model.parameters.nested as { value: string }).value = "mutated-lookup";

    const secondRead = (await journal.readAll())[1]!;
    const secondByRecordId = await journal.findByRecordId(started.recordId);
    const secondByCommandId = await journal.findByCommandId(commandId("command-2"));
    if (
      secondRead.payload.type !== "samplingStep.started" ||
      !secondRead.payload.snapshot ||
      secondByRecordId?.payload.type !== "samplingStep.started" ||
      !secondByRecordId.payload.snapshot ||
      secondByCommandId?.payload.type !== "samplingStep.started" ||
      !secondByCommandId.payload.snapshot
    ) {
      throw new Error("Expected detached SamplingStep records with snapshots");
    }
    expect(secondRead.payload.snapshot).toEqual(expectedSnapshot);
    expect(secondByRecordId.payload.snapshot).toEqual(expectedSnapshot);
    expect(secondByCommandId.payload.snapshot).toEqual(expectedSnapshot);
  });

  it("rejects duplicate record and command identities without mutation", () => {
    const journal = new InMemoryThreadJournal(FIXTURE_THREAD_ID);
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    journal.append(first);
    journal.barrier({ throughRecordSequence: first.recordSequence });

    expect(() => journal.barrier({ throughRecordSequence: 2 })).toThrow(/Cannot barrier beyond appended records/);
    expect(() => journal.append({ ...first, recordSequence: 2 })).toThrow(/Duplicate recordId/);
    expect(() =>
      journal.append({
        ...factory.record({ type: "thread.archived" }),
        causationId: first.causationId,
      }),
    ).toThrow(/Duplicate commandId/);
    expect(journal.readAll()).toEqual([first]);
  });
});
