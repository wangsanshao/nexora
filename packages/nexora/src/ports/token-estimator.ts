import type { ModelItem } from "../domain/model.js";

/**
 * Deterministic context-size estimation. Estimates are advisory budget inputs and
 * must never be reported as provider usage; exact usage comes from ModelUsage.
 */
export interface TokenEstimator {
  estimateText(text: string): number;
  estimateItem(item: ModelItem): number;
  estimateItems(items: readonly ModelItem[]): number;
}
