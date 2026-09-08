import { describe, expect, it } from "vitest";

import {
  DeterministicIdSource,
  FakeClock,
  InMemoryJournal,
} from "@nexora-codeworks/testkit";

describe("DeterministicIdSource", () => {
  it("generates repeatable IDs from the requested starting index", () => {
    const first = new DeterministicIdSource("thread", 7);
    const second = new DeterministicIdSource("thread", 7);

    expect([first.next(), first.next(), first.next()]).toEqual([
      "thread-7",
      "thread-8",
      "thread-9",
    ]);
    expect([second.next(), second.next(), second.next()]).toEqual([
      "thread-7",
      "thread-8",
      "thread-9",
    ]);
  });

  it("rejects invalid namespaces and starting indexes", () => {
    expect(() => new DeterministicIdSource("", 0)).toThrow(
      "namespace must be a non-empty string",
    );
    expect(() => new DeterministicIdSource("   ", 0)).toThrow(
      "namespace must be a non-empty string",
    );
    expect(() => new DeterministicIdSource("thread", -1)).toThrow(
      "startingIndex must be a non-negative safe integer",
    );
    expect(() => new DeterministicIdSource("thread", 1.5)).toThrow(
      "startingIndex must be a non-negative safe integer",
    );
    expect(() => new DeterministicIdSource("thread", Number.MAX_SAFE_INTEGER + 1)).toThrow(
      "startingIndex must be a non-negative safe integer",
    );
  });

  it("fails rather than emitting an unsafe index", () => {
    const source = new DeterministicIdSource("thread", Number.MAX_SAFE_INTEGER);

    expect(source.next()).toBe(`thread-${Number.MAX_SAFE_INTEGER}`);
    expect(() => source.next()).toThrow(
      "deterministic ID index exceeds Number.MAX_SAFE_INTEGER",
    );
  });
});

describe("FakeClock", () => {
  it("returns fresh Date values and advances deterministically", () => {
    const clock = new FakeClock("2026-01-02T03:04:05.000Z");
    const observed = clock.now();
    observed.setUTCFullYear(2030);

    expect(clock.now()).toEqual(new Date("2026-01-02T03:04:05.000Z"));

    clock.advanceBy(1_500);

    expect(clock.now()).toEqual(new Date("2026-01-02T03:04:06.500Z"));
  });

  it("sets the time forward but never backward", () => {
    const clock = new FakeClock(new Date("2026-01-02T03:04:05.000Z"));

    clock.set("2026-01-02T03:04:05.000Z");
    clock.set(new Date("2026-01-02T03:05:00.000Z"));

    expect(clock.now()).toEqual(new Date("2026-01-02T03:05:00.000Z"));
    expect(() => clock.set("2026-01-02T03:04:59.999Z")).toThrow(
      "the clock cannot move backward",
    );
    expect(clock.now()).toEqual(new Date("2026-01-02T03:05:00.000Z"));
  });

  it("rejects invalid times and advances", () => {
    expect(() => new FakeClock("not-a-date")).toThrow(
      "initial must be a valid Date or date string",
    );

    const clock = new FakeClock("2026-01-02T03:04:05.000Z");

    expect(() => clock.advanceBy(-1)).toThrow(
      "milliseconds must be a non-negative safe integer",
    );
    expect(() => clock.advanceBy(0.5)).toThrow(
      "milliseconds must be a non-negative safe integer",
    );
    expect(() => clock.advanceBy(Number.MAX_SAFE_INTEGER)).toThrow(
      "advancing the clock would produce an invalid time",
    );
    expect(() => clock.set(new Date(Number.NaN))).toThrow(
      "value must be a valid Date or date string",
    );
    expect(clock.now()).toEqual(new Date("2026-01-02T03:04:05.000Z"));
  });
});

describe("InMemoryJournal", () => {
  it("stores contiguous records and returns complete snapshots", () => {
    const journal = new InMemoryJournal<{
      recordSequence: number;
      kind: string;
      payload: { text: string };
    }>();
    const first = {
      recordSequence: 1,
      kind: "thread.started",
      payload: { text: "first" },
    };
    const second = {
      recordSequence: 2,
      kind: "turn.started",
      payload: { text: "second" },
    };

    journal.append(first);
    const firstSnapshot = journal.readAll();
    journal.append(second);

    expect(firstSnapshot).toEqual([first]);
    expect(journal.readAll()).toEqual([first, second]);
    expect(Object.isFrozen(firstSnapshot)).toBe(true);
  });

  it("does not retain mutable references from append or snapshots", () => {
    const journal = new InMemoryJournal<{
      recordSequence: number;
      payload: { text: string };
    }>();
    const input = { recordSequence: 1, payload: { text: "original" } };
    journal.append(input);
    input.recordSequence = 99;
    input.payload.text = "mutated input";

    const snapshot = journal.readAll();
    snapshot[0]!.payload.text = "mutated snapshot";

    expect(journal.readAll()).toEqual([
      { recordSequence: 1, payload: { text: "original" } },
    ]);
    journal.append({ recordSequence: 2, payload: { text: "second" } });
    expect(journal.readAll()).toEqual([
      { recordSequence: 1, payload: { text: "original" } },
      { recordSequence: 2, payload: { text: "second" } },
    ]);
  });

  it("rejects unsafe and non-contiguous record sequences without mutation", () => {
    const journal = new InMemoryJournal<{ recordSequence: number; kind: string }>();

    expect(() => journal.append({ recordSequence: 1.5, kind: "invalid" })).toThrow(
      "recordSequence must be a safe integer",
    );
    expect(() => journal.append({ recordSequence: 2, kind: "out-of-order" })).toThrow(
      "recordSequence must be 1; received 2",
    );
    expect(journal.readAll()).toEqual([]);

    journal.append({ recordSequence: 1, kind: "first" });

    expect(() => journal.append({ recordSequence: 1, kind: "duplicate" })).toThrow(
      "recordSequence must be 2; received 1",
    );
    expect(() => journal.append({ recordSequence: 3, kind: "gap" })).toThrow(
      "recordSequence must be 2; received 3",
    );
    expect(journal.readAll()).toEqual([{ recordSequence: 1, kind: "first" }]);
  });
});
