import { describe, expect, it } from "vitest";

import { assertContextBudgetPolicy, decideContextBudget, resolveContextItemCompactionThreshold } from "../../../src/application/agent/context-budget.js";
import type { TokenEstimator } from "../../../src/ports/token-estimator.js";

const estimator: TokenEstimator = {
  estimateText: () => 0,
  estimateItem: () => 0,
  estimateItems: () => 0,
  estimateFragments: () => 0,
  estimateToolSpecs: () => 0,
};

describe("assertContextBudgetPolicy", () => {
  it("validates target, retention and switch options", () => {
    expect(() =>
      assertContextBudgetPolicy({ estimator, contextWindowTokens: 100, targetTokens: 101 }),
    ).toThrow("targetTokens");
    expect(() =>
      assertContextBudgetPolicy({ estimator, contextWindowTokens: 100, keepLatestItems: -1 }),
    ).toThrow("keepLatestItems");
    expect(() =>
      assertContextBudgetPolicy({ estimator, contextWindowTokens: 100, compactOnModelSwitch: "yes" as never }),
    ).toThrow("compactOnModelSwitch");
    expect(() =>
      assertContextBudgetPolicy({ estimator, contextWindowTokens: 100, compactOnModelSwitch: true }),
    ).not.toThrow();
  });
});

describe("resolveContextItemCompactionThreshold", () => {
  it("resolves the item-count compaction threshold as 80% of the context item cap", () => {
    expect(resolveContextItemCompactionThreshold(1_024)).toBe(819);
    expect(resolveContextItemCompactionThreshold(10)).toBe(8);
    expect(resolveContextItemCompactionThreshold(4)).toBe(3);
    expect(resolveContextItemCompactionThreshold(1)).toBe(1);
  });

  it("rejects an invalid context item cap", () => {
    for (const maxContextItems of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => resolveContextItemCompactionThreshold(maxContextItems)).toThrow(RangeError);
    }
  });
});

describe("decideContextBudget", () => {
  it("distinguishes ok, compact and exceeded against the same window", () => {
    const budget = { contextWindowTokens: 100 };

    expect(decideContextBudget({ estimatedTokens: 50, budget })).toEqual({
      outcome: "ok",
      estimatedTokens: 50,
      availableTokens: 100,
      compactAtTokens: 80,
    });
    expect(decideContextBudget({ estimatedTokens: 80, budget })).toMatchObject({ outcome: "ok" });
    expect(decideContextBudget({ estimatedTokens: 81, budget })).toEqual({
      outcome: "compact",
      estimatedTokens: 81,
      availableTokens: 100,
      compactAtTokens: 80,
    });
    expect(decideContextBudget({ estimatedTokens: 101, budget })).toEqual({
      outcome: "exceeded",
      estimatedTokens: 101,
      availableTokens: 100,
      reasonCode: "context_window_exceeded",
    });
  });

  it("reserves output tokens before computing thresholds", () => {
    const budget = { contextWindowTokens: 100, reserveOutputTokens: 20, compactAtRatio: 0.5 };

    expect(decideContextBudget({ estimatedTokens: 40, budget })).toEqual({
      outcome: "ok",
      estimatedTokens: 40,
      availableTokens: 80,
      compactAtTokens: 40,
    });
    expect(decideContextBudget({ estimatedTokens: 41, budget })).toMatchObject({ outcome: "compact" });
    expect(decideContextBudget({ estimatedTokens: 81, budget })).toMatchObject({
      outcome: "exceeded",
      availableTokens: 80,
    });
  });

  it("rejects invalid budgets and estimates", () => {
    expect(() => decideContextBudget({ estimatedTokens: -1, budget: { contextWindowTokens: 100 } })).toThrow(RangeError);
    expect(() => decideContextBudget({ estimatedTokens: 1, budget: { contextWindowTokens: 0 } })).toThrow(RangeError);
    expect(() => decideContextBudget({ estimatedTokens: 1, budget: { contextWindowTokens: 10, reserveOutputTokens: 10 } })).toThrow(RangeError);
    expect(() => decideContextBudget({ estimatedTokens: 1, budget: { contextWindowTokens: 10, compactAtRatio: 0 } })).toThrow(RangeError);
    expect(() => decideContextBudget({ estimatedTokens: 1, budget: { contextWindowTokens: 10, compactAtRatio: 1.1 } })).toThrow(RangeError);
  });
});

describe("decideContextBudget with an absolute compactAtTokens", () => {
  it("compacts once the estimate passes the token threshold, independent of the window", () => {
    const budget = { contextWindowTokens: 1_000, compactAtTokens: 300 };
    expect(decideContextBudget({ estimatedTokens: 300, budget })).toEqual({
      outcome: "ok", estimatedTokens: 300, availableTokens: 1_000, compactAtTokens: 300,
    });
    expect(decideContextBudget({ estimatedTokens: 301, budget })).toMatchObject({ outcome: "compact", compactAtTokens: 300 });
    // The same absolute value holds when a model switch changes the window.
    expect(decideContextBudget({ estimatedTokens: 301, budget: { ...budget, contextWindowTokens: 1_000_000 } }))
      .toMatchObject({ outcome: "compact", compactAtTokens: 300 });
  });

  it("measures the threshold against the window after the output reserve", () => {
    const budget = { contextWindowTokens: 1_000, reserveOutputTokens: 400, compactAtTokens: 900 };
    // 900 > 600 available: clamped, so there is no compaction zone and `exceeded` wins.
    expect(decideContextBudget({ estimatedTokens: 600, budget })).toMatchObject({ outcome: "ok", compactAtTokens: 600 });
    expect(decideContextBudget({ estimatedTokens: 601, budget })).toMatchObject({ outcome: "exceeded" });
  });

  it("covers the conversion boundaries: window 1, huge values and ratio 1", () => {
    // Window of one token: the threshold can only be that token.
    expect(decideContextBudget({ estimatedTokens: 1, budget: { contextWindowTokens: 1, compactAtTokens: 1 } }))
      .toMatchObject({ outcome: "ok", compactAtTokens: 1, availableTokens: 1 });
    expect(decideContextBudget({ estimatedTokens: 2, budget: { contextWindowTokens: 1, compactAtTokens: 1 } }))
      .toMatchObject({ outcome: "exceeded" });
    expect(decideContextBudget({ estimatedTokens: 1, budget: { contextWindowTokens: 1, compactAtRatio: 1 } }))
      .toMatchObject({ outcome: "ok", compactAtTokens: 1 });
    // A huge limit is clamped to the available window rather than overflowing.
    const huge = { contextWindowTokens: 1_048_576, compactAtTokens: Number.MAX_SAFE_INTEGER };
    expect(decideContextBudget({ estimatedTokens: 1_048_576, budget: huge })).toMatchObject({ outcome: "ok", compactAtTokens: 1_048_576 });
    expect(decideContextBudget({ estimatedTokens: 1_048_577, budget: huge })).toMatchObject({ outcome: "exceeded" });
    // Ratio 1 leaves no compaction zone either.
    expect(decideContextBudget({ estimatedTokens: 100, budget: { contextWindowTokens: 100, compactAtRatio: 1 } }))
      .toMatchObject({ outcome: "ok", compactAtTokens: 100 });
    expect(decideContextBudget({ estimatedTokens: 101, budget: { contextWindowTokens: 100, compactAtRatio: 1 } }))
      .toMatchObject({ outcome: "exceeded" });
  });

  it("rejects both thresholds together and invalid token thresholds instead of picking one", () => {
    expect(() => decideContextBudget({ estimatedTokens: 0, budget: { contextWindowTokens: 100, compactAtRatio: 0.5, compactAtTokens: 50 } }))
      .toThrow("mutually exclusive");
    for (const compactAtTokens of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => decideContextBudget({ estimatedTokens: 0, budget: { contextWindowTokens: 100, compactAtTokens } }))
        .toThrow("compactAtTokens");
    }
    expect(() => assertContextBudgetPolicy({ estimator, contextWindowTokens: 100, compactAtTokens: 0 })).toThrow("compactAtTokens");
  });
});
