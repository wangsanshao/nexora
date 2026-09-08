import { describe, expect, expectTypeOf, it } from "vitest";

import { InMemoryThreadJournal } from "../../src/adapters/persistence/in-memory-thread-journal.js";
import { commandId } from "../../src/domain/model.js";
import type { ThreadJournal } from "../../src/ports/thread-journal.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../domain/record-fixture.js";

describe("ThreadJournal port", () => {
  it("supports append, replay reads, and durable identity lookup", async () => {
    expectTypeOf<InMemoryThreadJournal>().toMatchTypeOf<ThreadJournal>();
    const journal: ThreadJournal = new InMemoryThreadJournal(FIXTURE_THREAD_ID);
    const factory = createRecordFactory();
    const record = factory.record({ type: "thread.created", configRevision: "config-1" });

    await journal.append(record);

    expect(await journal.readAll()).toEqual([record]);
    expect(await journal.findByRecordId(record.recordId)).toEqual(record);
    expect(await journal.findByCommandId(commandId("command-1"))).toEqual(record);
  });

  it("rejects duplicate record and command identities without mutation", () => {
    const journal = new InMemoryThreadJournal(FIXTURE_THREAD_ID);
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    journal.append(first);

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
