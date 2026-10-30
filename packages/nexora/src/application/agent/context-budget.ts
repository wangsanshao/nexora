import type { TokenEstimator } from "../../ports/token-estimator.js";

/** Window and estimator configuration for automatic pre-turn compaction. */
export interface ThreadContextBudgetPolicy extends ContextWindowBudget {
  readonly estimator: TokenEstimator;
  /** Retained-context budget after compaction; defaults to half the available window. */
  readonly targetTokens?: number;
  /** Newest items always retained by a compaction plan. */
  readonly keepLatestItems?: number;
  /** Compact whenever the captured model differs from the previous step, even below the soft threshold. */
  readonly compactOnModelSwitch?: boolean;
  /** Compaction strategy; summarized falls back to head-drop on any failure. */
  readonly strategy?: "drop_oldest" | "summarized";
  readonly summaryLimits?: Partial<import("./context-summarizer.js").ContextSummaryLimits>;
}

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

export function assertContextBudgetPolicy(policy: ThreadContextBudgetPolicy): void {
  const decision = decideContextBudget({ estimatedTokens: 0, budget: policy });
  if (policy.targetTokens !== undefined) {
    if (!Number.isSafeInteger(policy.targetTokens) || policy.targetTokens <= 0) {
      throw new RangeError("targetTokens must be a positive safe integer");
    }
    if (policy.targetTokens > decision.availableTokens) {
      throw new RangeError("targetTokens must fit the available context window");
    }
  }
  if (policy.keepLatestItems !== undefined && (!Number.isSafeInteger(policy.keepLatestItems) || policy.keepLatestItems < 0)) {
    throw new RangeError("keepLatestItems must be a non-negative safe integer");
  }
  if (policy.compactOnModelSwitch !== undefined && typeof policy.compactOnModelSwitch !== "boolean") {
    throw new RangeError("compactOnModelSwitch must be a boolean");
  }
  if (policy.strategy !== undefined && policy.strategy !== "drop_oldest" && policy.strategy !== "summarized") {
    throw new RangeError("strategy must be drop_oldest or summarized");
  }
  for (const [label, value] of Object.entries(policy.summaryLimits ?? {})) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`summaryLimits.${label} must be a positive safe integer`);
    }
  }
}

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
