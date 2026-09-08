import { describe, expect, it } from "vitest";

import { assertPositiveSafeSequence } from "../../src/domain/envelopes.js";
import {
  commandId,
  commandRef,
  correlationId,
  eventId,
  eventRef,
  recordId,
  recordRef,
} from "../../src/domain/model.js";

describe("domain envelope primitives", () => {
  it.each([1, 2, Number.MAX_SAFE_INTEGER])("accepts positive safe sequence %s", (sequence) => {
    expect(() => assertPositiveSafeSequence(sequence, "sequence")).not.toThrow();
  });

  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid sequence %s",
    (sequence) => {
      expect(() => assertPositiveSafeSequence(sequence, "sequence")).toThrow(
        "sequence must be a positive safe integer",
      );
    },
  );

  it("keeps command, event, record, and correlation IDs independently constructed", () => {
    expect({
      command: commandId("command-1"),
      event: eventId("event-1"),
      record: recordId("record-1"),
      correlation: correlationId("correlation-1"),
    }).toEqual({
      command: "command-1",
      event: "event-1",
      record: "record-1",
      correlation: "correlation-1",
    });
  });

  it("preserves causation identity categories after serialization", () => {
    const refs = [
      commandRef(commandId("same")),
      eventRef(eventId("same")),
      recordRef(recordId("same")),
    ];

    expect(JSON.parse(JSON.stringify(refs))).toEqual([
      { type: "command", id: "same" },
      { type: "event", id: "same" },
      { type: "record", id: "same" },
    ]);
  });
});
