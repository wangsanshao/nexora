import { describe, expect, expectTypeOf, it } from "vitest";

import { InMemoryProjectionStore } from "../../src/adapters/persistence/in-memory-projection-store.js";
import { turnId } from "../../src/domain/model.js";
import type { ProjectionStore } from "../../src/ports/projection-store.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../domain/record-fixture.js";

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
