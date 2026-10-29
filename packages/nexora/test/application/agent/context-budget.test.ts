import { describe, expect, it } from "vitest";

import { decideContextBudget } from "../../../src/application/agent/context-budget.js";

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
