import { describe, expect, it } from "vitest";

import { formatUpdatedAt, toThreadSummary } from "../../src/tui/catalog.js";
import { threadId, turnId } from "../../src/domain/model.js";

describe("thread catalog helpers", () => {
  it("maps projection summaries into picker rows", () => {
    expect(
      toThreadSummary({
        threadId: threadId("thread-1"),
        watermark: 12,
        updatedAtMs: Date.UTC(2026, 9, 30, 10, 15),
        lifecycle: "active",
        activeTurnId: turnId("turn-1"),
        createdAt: "2026-10-30T10:00:00.000Z",
        archivedAt: null,
      }),
    ).toEqual({
      threadId: "thread-1",
      lifecycle: "active",
      updatedAtMs: Date.UTC(2026, 9, 30, 10, 15),
      activeTurnId: "turn-1",
    });
  });

  it("formats timestamps in UTC without machine-specific formatting", () => {
    expect(formatUpdatedAt(Date.UTC(2026, 9, 30, 10, 15, 42))).toBe("2026-10-30 10:15");
    expect(formatUpdatedAt(Number.NaN)).toBe("unknown");
  });
});
