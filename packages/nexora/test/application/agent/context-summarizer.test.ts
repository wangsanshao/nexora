import { describe, expect, it } from "vitest";

import {
  buildSummaryTexts,
  createCompactionSummary,
  sanitizeSummaryText,
} from "../../../src/application/agent/context-summarizer.js";
import { modelItemId } from "../../../src/domain/model.js";
import {
  toolCallFixture,
  toolOutputFixture,
  userMessageFixture,
} from "../../fixtures/model-items.js";

describe("buildSummaryTexts", () => {
  it("keeps text and tool names but skips tool outputs and opaque payloads", () => {
    const items = [
      userMessageFixture("hello"),
      toolCallFixture("call-1", "read_file", '{"path":"a.txt"}'),
      toolOutputFixture("call-1", { content: "secret output" }),
    ];

    const texts = buildSummaryTexts(items, 1_024);

    expect(texts).toEqual(["hello", "tool read_file"]);
  });

  it("redacts credential-like substrings", () => {
    const items = [userMessageFixture("token sk-abcdefghijklmnopqrstuvwx and Bearer abcdefghijklmnop1234")];

    const texts = buildSummaryTexts(items, 1_024);

    expect(texts[0]).toContain("[REDACTED]");
    expect(texts[0]).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(texts[0]).not.toContain("abcdefghijklmnop1234");
  });

  it("respects the input byte cap", () => {
    const items = [userMessageFixture("a".repeat(100)), userMessageFixture("b".repeat(100))];

    const texts = buildSummaryTexts(items, 120);

    expect(Buffer.byteLength(texts.join(""), "utf8")).toBeLessThanOrEqual(120);
    expect(texts[0]).toBe("a".repeat(100));
    expect(texts[1]).toBe("b".repeat(20));
  });
});

describe("sanitizeSummaryText", () => {
  it("normalizes control characters and rejects empty or oversized output", () => {
    expect(sanitizeSummaryText(" hello\u0000world ", 128)).toBe("hello world");
    expect(sanitizeSummaryText("   ", 128)).toBeNull();
    expect(sanitizeSummaryText(42, 128)).toBeNull();
    expect(sanitizeSummaryText("x".repeat(200), 100)).toBeNull();
  });
});

describe("createCompactionSummary", () => {
  it("hashes the text and freezes the source item list", () => {
    const summary = createCompactionSummary("text", 3, [modelItemId("m1"), modelItemId("m2")]);

    expect(summary.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(summary.estimatedTokens).toBe(3);
    expect(summary.sourceItemIds).toEqual(["m1", "m2"]);
    expect(Object.isFrozen(summary.sourceItemIds)).toBe(true);
  });
});
