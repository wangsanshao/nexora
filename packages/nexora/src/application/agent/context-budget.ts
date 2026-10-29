export interface ContextWindowBudget {
  /** Total model context window in tokens. */
  readonly contextWindowTokens: number;
  /** Tokens reserved for the response and tool schemas. */
  readonly reserveOutputTokens?: number;
  /** Fraction of the available window that may be used before compaction. */
  readonly compactAtRatio?: number;
}

export type ContextBudgetDecision =
  | {
      readonly outcome: "ok";
      readonly estimatedTokens: number;
      readonly availableTokens: number;
      readonly compactAtTokens: number;
    }
  | {
      readonly outcome: "compact";
      readonly estimatedTokens: number;
      readonly availableTokens: number;
      readonly compactAtTokens: number;
    }
  | {
      readonly outcome: "exceeded";
      readonly estimatedTokens: number;
      readonly availableTokens: number;
      readonly reasonCode: "context_window_exceeded";
    };

const defaultCompactAtRatio = 0.8;

export function decideContextBudget(input: {
  readonly estimatedTokens: number;
  readonly budget: ContextWindowBudget;
}): ContextBudgetDecision {
  const estimatedTokens = input.estimatedTokens;
  if (!Number.isSafeInteger(estimatedTokens) || estimatedTokens < 0) {
    throw new RangeError("estimatedTokens must be a non-negative safe integer");
  }
  const window = input.budget.contextWindowTokens;
  if (!Number.isSafeInteger(window) || window <= 0) {
    throw new RangeError("contextWindowTokens must be a positive safe integer");
  }
  const reserve = input.budget.reserveOutputTokens ?? 0;
  if (!Number.isSafeInteger(reserve) || reserve < 0 || reserve >= window) {
    throw new RangeError("reserveOutputTokens must be a non-negative safe integer below the context window");
  }
  const ratio = input.budget.compactAtRatio ?? defaultCompactAtRatio;
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
    throw new RangeError("compactAtRatio must be greater than 0 and at most 1");
  }
  const availableTokens = window - reserve;
  const compactAtTokens = Math.max(1, Math.floor(availableTokens * ratio));
  if (estimatedTokens > availableTokens) {
    return { outcome: "exceeded", estimatedTokens, availableTokens, reasonCode: "context_window_exceeded" };
  }
  if (estimatedTokens > compactAtTokens) {
    return { outcome: "compact", estimatedTokens, availableTokens, compactAtTokens };
  }
  return { outcome: "ok", estimatedTokens, availableTokens, compactAtTokens };
}
