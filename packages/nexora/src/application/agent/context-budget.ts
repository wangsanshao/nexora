import { DomainRecordError } from "../../domain/model.js";
import type { TokenEstimator } from "../../ports/token-estimator.js";

/**
 * Stable machine codes for a Step that cannot be sampled within the window.
 * `context_window_exceeded` matches the code a Provider rejection maps to.
 */
export type ContextBudgetFailureCode = "context_window_exceeded" | "context_overhead_exceeded";

export const contextBudgetFailureMessages: Readonly<Record<ContextBudgetFailureCode, string>> = Object.freeze({
  context_window_exceeded: "The conversation does not fit the model context window",
  context_overhead_exceeded: "Standing instructions and tool definitions alone do not fit the model context window",
});

/**
 * Fail-closed budget failure. Fragments and tool specs are never truncated or
 * dropped to make a request fit; the Step is refused with this code instead.
 */
export class ContextBudgetError extends DomainRecordError {
  readonly code: ContextBudgetFailureCode;
  constructor(code: ContextBudgetFailureCode, message: string = code) {
    super(message);
    this.name = "ContextBudgetError";
    this.code = code;
  }
}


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
  /**
   * Absolute estimated-token threshold, mutually exclusive with `compactAtRatio`
   * (supplying both is a RangeError, never a silent pick). Evaluated against the
   * window at decision time, so it needs no conversion and no window knowledge
   * at configuration time. A value at or above the available window leaves no
   * compaction zone: the hard `exceeded` limit applies first.
   */
  readonly compactAtTokens?: number;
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

/**
 * Fraction of the snapshot's `maxContextItems` at which the context item count
 * alone triggers compaction. The token budget normally bounds the window, but a
 * stream of tiny items (e.g. many tool call/output pairs) can exhaust the item
 * count long before tokens; this keeps the window below the hard item cap.
 */
export const contextItemCompactionRatio = 0.8;

/** Item-count compaction threshold for a given `maxContextItems` cap. */
export function resolveContextItemCompactionThreshold(maxContextItems: number): number {
  if (!Number.isSafeInteger(maxContextItems) || maxContextItems <= 0) {
    throw new RangeError("maxContextItems must be a positive safe integer");
  }
  return Math.max(1, Math.floor(maxContextItems * contextItemCompactionRatio));
}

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
  const availableTokens = window - reserve;
  const compactAtTokens = resolveCompactAtTokens(input.budget, availableTokens);
  if (estimatedTokens > availableTokens) {
    return { outcome: "exceeded", estimatedTokens, availableTokens, reasonCode: "context_window_exceeded" };
  }
  if (estimatedTokens > compactAtTokens) {
    return { outcome: "compact", estimatedTokens, availableTokens, compactAtTokens };
  }
  return { outcome: "ok", estimatedTokens, availableTokens, compactAtTokens };
}

function resolveCompactAtTokens(budget: ContextWindowBudget, availableTokens: number): number {
  if (budget.compactAtTokens !== undefined) {
    if (budget.compactAtRatio !== undefined) {
      throw new RangeError("compactAtRatio and compactAtTokens are mutually exclusive");
    }
    const tokens = budget.compactAtTokens;
    if (!Number.isSafeInteger(tokens) || tokens < 1) {
      throw new RangeError("compactAtTokens must be a positive safe integer");
    }
    return Math.min(tokens, availableTokens);
  }
  const ratio = budget.compactAtRatio ?? defaultCompactAtRatio;
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
    throw new RangeError("compactAtRatio must be greater than 0 and at most 1");
  }
  return Math.max(1, Math.floor(availableTokens * ratio));
}
