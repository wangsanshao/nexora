import type { ModelItem, ModelItemId } from "../../domain/model.js";
import { imageInputsFitBudget, type ImageInputBudget } from "../../domain/image-input.js";
import type { TokenEstimator } from "../../ports/token-estimator.js";

export interface ContextCompactionInput {
  readonly items: readonly ModelItem[];
  /** Token budget for the retained context. */
  readonly targetTokens: number;
  readonly estimator: TokenEstimator;
  /** Newest items that are always retained, even when they exceed the target. */
  readonly keepLatestItems?: number;
  /** Items that must stay in the window regardless of budget (for example pending steer). */
  readonly requiredItemIds?: readonly ModelItemId[];
  /** Hard image limits override soft newest-item retention. */
  readonly imageBudget?: ImageInputBudget;
  /**
   * Cap on the number of retained items, independent of the token budget. The
   * oldest items beyond this cap are dropped even when their tokens still fit,
   * so a window of many tiny items can be shrunk before it hits the snapshot's
   * `maxContextItems` hard limit. Newest/required items always win, so this is
   * a soft ceiling, not a guarantee the retained count never exceeds it.
   */
  readonly maxRetainedItems?: number;
}

export interface ContextCompactionPlan {
  readonly strategy: "drop_oldest";
  readonly retainedItemIds: readonly ModelItemId[];
  readonly droppedItemIds: readonly ModelItemId[];
  readonly estimatedTokens: number;
}

const defaultKeepLatestItems = 2;

/**
 * Deterministic head-drop compaction. It never splits a tool call from its output
 * and always keeps the newest items, so a plan is valid input for a durable
 * checkpoint record rather than an in-memory-only view.
 */
export function planContextCompaction(input: ContextCompactionInput): ContextCompactionPlan | null {
  if (!Number.isSafeInteger(input.targetTokens) || input.targetTokens < 0) {
    throw new RangeError("targetTokens must be a non-negative safe integer");
  }
  const keepLatestItems = input.keepLatestItems ?? defaultKeepLatestItems;
  if (!Number.isSafeInteger(keepLatestItems) || keepLatestItems < 0) {
    throw new RangeError("keepLatestItems must be a non-negative safe integer");
  }
  if (input.maxRetainedItems !== undefined && (!Number.isSafeInteger(input.maxRetainedItems) || input.maxRetainedItems < 1)) {
    throw new RangeError("maxRetainedItems must be a positive safe integer");
  }
  const items = input.items;
  if (items.length === 0) {
    return null;
  }
  const minimumRetained = Math.max(1, keepLatestItems);
  const callsByCallId = new Map<string, ModelItem>();
  for (const item of items) {
    if (item.type === "tool_call") {
      callsByCallId.set(item.callId, item);
    }
  }

  const retained = new Set<ModelItemId>();
  const imageSizes: number[] = [];
  let estimatedTokens = 0;
  const retain = (item: ModelItem): void => {
    if (retained.has(item.id)) return;
    retained.add(item.id);
    estimatedTokens += input.estimator.estimateItem(item);
    if (item.type === "user_message") imageSizes.push(...(item.images ?? []).map((image) => image.artifact.sizeBytes));
  };
  for (const item of items) {
    if (!input.requiredItemIds?.includes(item.id)) continue;
    retain(item);
    if (item.type === "tool_output") {
      const call = callsByCallId.get(item.callId);
      if (call) retain(call);
    }
  }
  if (input.imageBudget && !imageInputsFitBudget(imageSizes, input.imageBudget)) {
    throw new RangeError("image_request_limits_exceeded");
  }
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (retained.has(item.id)) {
      continue;
    }
    const call = item.type === "tool_output" ? callsByCallId.get(item.callId) : undefined;
    const dependency = call && !retained.has(call.id) ? call : undefined;
    const cost = input.estimator.estimateItem(item) + (dependency ? input.estimator.estimateItem(dependency) : 0);
    const mustRetain = items.length - index <= minimumRetained;
    if (!mustRetain && estimatedTokens + cost > input.targetTokens) {
      break;
    }
    const addedCount = 1 + (dependency ? 1 : 0);
    if (!mustRetain && input.maxRetainedItems !== undefined && retained.size + addedCount > input.maxRetainedItems) {
      break;
    }
    const addedSizes = item.type === "user_message" ? (item.images ?? []).map((image) => image.artifact.sizeBytes) : [];
    if (input.imageBudget && !imageInputsFitBudget([...imageSizes, ...addedSizes], input.imageBudget)) {
      break;
    }
    retain(item);
    if (dependency) retain(dependency);
  }
  if (retained.size === 0) throw new RangeError("image_request_limits_exceeded");
  if (retained.size === items.length) {
    return null;
  }
  return {
    strategy: "drop_oldest",
    retainedItemIds: items.filter((item) => retained.has(item.id)).map((item) => item.id),
    droppedItemIds: items.filter((item) => !retained.has(item.id)).map((item) => item.id),
    estimatedTokens,
  };
}
