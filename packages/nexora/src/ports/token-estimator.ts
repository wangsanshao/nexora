import type { ModelItem } from "../domain/model.js";

/** The text a context fragment contributes to a request. */
export interface EstimableFragment {
  readonly content: string;
}

/** The parts of a tool spec a Provider renders into the request. */
export interface EstimableToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

/**
 * Deterministic context-size estimation. Estimates are advisory budget inputs and
 * must never be reported as provider usage; exact usage comes from ModelUsage.
 */
export interface TokenEstimator {
  estimateText(text: string): number;
  estimateItem(item: ModelItem): number;
  estimateItems(items: readonly ModelItem[]): number;
  /** Fragments are re-sent on every request, so they count like conversation text. */
  estimateFragments(fragments: readonly EstimableFragment[]): number;
  /** Tool specs are re-sent on every request and are not part of the window items. */
  estimateToolSpecs(specs: readonly EstimableToolSpec[]): number;
}
