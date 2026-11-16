import { describe, expect, it } from "vitest";

import {
  availableTokens,
  buildUsageView,
  displayWidth,
  formatCompactionLine,
  formatContextLine,
  formatTokens,
  formatUsageLine,
  sanitize,
  separatorWidth,
  truncateToColumns,
  type TuiUsageView,
} from "../../src/tui/status.js";

function usageView(overrides: Partial<TuiUsageView> = {}): TuiUsageView {
  return {
    modelName: "scripted-chat",
    estimatedTokens: null,
    availableTokens: null,
    compactAtRatio: null,
    compaction: null,
    exact: null,
    ...overrides,
  };
}

describe("tui status projection", () => {
  it("formats token counts compactly", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1_000)).toBe("1k");
    expect(formatTokens(12_345)).toBe("12.3k");
    expect(formatTokens(119_808)).toBe("119.8k");
    expect(formatTokens(1_500_000)).toBe("1.5M");
    expect(formatTokens(Number.NaN)).toBe("?");
  });

  it("derives available tokens from the window and output reserve", () => {
    expect(availableTokens({ contextWindowTokens: 128_000, reserveOutputTokens: 8_192 })).toBe(119_808);
    expect(availableTokens({ contextWindowTokens: 16_000 })).toBe(16_000);
    expect(availableTokens({ contextWindowTokens: 1_000, reserveOutputTokens: 2_000 })).toBe(0);
  });

  it("builds a usage view from durable estimates and the last checkpoint", () => {
    const view = buildUsageView(
      {
        samplingSteps: [],
        checkpoints: [
          {
            reason: "context_limit",
            phase: "pre_turn",
            strategy: "summarized",
            tokenAccounting: { estimatedTokensBefore: 12_345, estimatedTokensAfter: 4_100, targetTokens: 4_100 },
          },
        ],
      } as never,
      { contextWindowTokens: 128_000, reserveOutputTokens: 8_192 },
      "scripted-chat",
    );
    expect(view).toEqual({
      modelName: "scripted-chat",
      exact: null,
      estimatedTokens: 4_100,
      availableTokens: 119_808,
      compactAtRatio: 0.8,
      compaction: {
        reason: "context_limit",
        phase: "pre_turn",
        strategy: "summarized",
        before: 12_345,
        after: 4_100,
        target: 4_100,
      },
    });
  });

  it("falls back to an explicit unavailable label without state or budget", () => {
    const view = buildUsageView(null, null, "scripted-chat");
    expect(view.estimatedTokens).toBeNull();
    expect(formatContextLine(view, 80)).toBe("context: unavailable (no sampling step yet)");
    expect(formatCompactionLine(view, 80)).toBeNull();
  });

  it("renders the context line with a percentage and compaction threshold", () => {
    const line = formatContextLine(
      usageView({ estimatedTokens: 12_345, availableTokens: 119_808, compactAtRatio: 0.8 }),
      80,
    );
    expect(line).toBe("context: ~12.3k / 119.8k (10%) · compact at 80%");
  });

  it("renders an estimate-only line when the window is unknown", () => {
    expect(formatContextLine(usageView({ estimatedTokens: 2_500 }), 80)).toBe(
      "context: ~2.5k tokens (estimated)",
    );
  });

  it("clamps separator width and truncates by display width", () => {
    expect(separatorWidth(80)).toBe(79);
    expect(separatorWidth(4)).toBe(10);
    expect(separatorWidth(1_000)).toBe(200);
    expect(separatorWidth(Number.NaN)).toBe(10);

    expect(truncateToColumns("你好世界", 5)).toBe("你好…");
    expect(truncateToColumns("abcdef", 10)).toBe("abcdef");
    expect(truncateToColumns("abcdef", 4)).toBe("abc…");
    expect(displayWidth("你好 world")).toBe(10);
  });

  it("reads exact usage from the latest sampling step only", () => {
    const view = buildUsageView(
      {
        samplingSteps: [
          {
            snapshot: { context: { estimatedTokens: 900 } },
            usage: {
              inputTokens: 10,
              outputTokens: 5,
              totalTokens: 15,
              cachedInputTokens: null,
              reasoningOutputTokens: null,
              serviceTier: null,
            },
          },
          {
            snapshot: { context: { estimatedTokens: 1_200 } },
            usage: {
              inputTokens: 400,
              outputTokens: 120,
              totalTokens: 520,
              cachedInputTokens: 300,
              reasoningOutputTokens: 60,
              serviceTier: "flex",
            },
          },
        ],
        checkpoints: [],
      } as never,
      { contextWindowTokens: 128_000, reserveOutputTokens: 8_192 },
      "scripted-chat",
    );

    expect(view.estimatedTokens).toBe(1_200);
    expect(view.exact).toEqual({
      inputTokens: 400,
      outputTokens: 120,
      totalTokens: 520,
      cachedInputTokens: 300,
      reasoningOutputTokens: 60,
      serviceTier: "flex",
    });
  });

  it("formats exact usage separately from the context estimate", () => {
    expect(formatUsageLine(usageView(), 80)).toBeNull();
    expect(
      formatUsageLine(
        usageView({
          exact: {
            inputTokens: 400,
            outputTokens: 120,
            totalTokens: 520,
            cachedInputTokens: 300,
            reasoningOutputTokens: 60,
            serviceTier: "flex",
          },
        }),
        80,
      ),
    ).toBe("tokens: 400 in (300 cached) · 120 out (60 reasoning) · 520 total · tier flex");
    expect(
      formatUsageLine(
        usageView({
          exact: {
            inputTokens: 1_000,
            outputTokens: 50,
            totalTokens: 1_050,
            cachedInputTokens: null,
            reasoningOutputTokens: null,
            serviceTier: null,
          },
        }),
        80,
      ),
    ).toBe("tokens: 1k in · 50 out · 1.1k total");
    expect(
      formatUsageLine(
        usageView({
          exact: {
            inputTokens: 400,
            outputTokens: 120,
            totalTokens: 520,
            cachedInputTokens: 300,
            reasoningOutputTokens: 60,
            serviceTier: "flex",
          },
        }),
        24,
      ),
    ).toBe("tokens: 400 in (300 cac…");
  });

  it("strips control characters that would corrupt a frame", () => {
    expect(sanitize("a\u0000b\u001bc\td")).toBe("abc\td");
    expect(truncateToColumns("ab\u0000cd", 80)).toBe("abcd");
  });
});

describe("tui status with an absolute compaction threshold", () => {
  it("shows the token threshold as its share of the available window", () => {
    const view = (budget: Parameters<typeof buildUsageView>[1]) => buildUsageView(null, budget, "m").compactAtRatio;
    expect(view({ contextWindowTokens: 1_000, reserveOutputTokens: 200, compactAtTokens: 400 })).toBe(0.5);
    expect(view({ contextWindowTokens: 1_000, compactAtTokens: 5_000 })).toBe(1);
    expect(view({ contextWindowTokens: 1_000, reserveOutputTokens: 999, compactAtTokens: 1 })).toBe(1);
    expect(view({ contextWindowTokens: 1_000, compactAtRatio: 0.7 })).toBe(0.7);
    expect(view({ contextWindowTokens: 1_000 })).toBe(0.8);
  });
});
