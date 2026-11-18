import type { ModelItem } from "../../domain/model.js";
import type { EstimableFragment, EstimableToolSpec, TokenEstimator } from "../../ports/token-estimator.js";

export interface HeuristicTokenEstimatorOptions {
  /**
   * UTF-8 bytes per token. 3 biases upward for CJK (~1 token per 3 bytes) and
   * ASCII prose (~1 token per 4 bytes) without claiming an exact bound.
   */
  readonly bytesPerToken?: number;
  /** Fixed per-item framing cost (role markers, separators). */
  readonly itemOverheadTokens?: number;
  /** Fixed per-tool-call framing cost for name/call identifiers. */
  readonly toolCallOverheadTokens?: number;
}

const defaultBytesPerToken = 3;
const defaultItemOverheadTokens = 4;
const defaultToolCallOverheadTokens = 8;
/** Fixed framing per tool definition (type/function wrapper, strictness flags). */
const toolSpecOverheadTokens = 12;

/**
 * Deterministic byte heuristic for unknown tokenizer encodings (ADR-0037). It
 * biases upward for CJK and structured JSON but is not a proven upper bound and
 * must never be reported as provider usage.
 */
export class HeuristicTokenEstimator implements TokenEstimator {
  readonly #bytesPerToken: number;
  readonly #itemOverheadTokens: number;
  readonly #toolCallOverheadTokens: number;

  constructor(options: HeuristicTokenEstimatorOptions = {}) {
    this.#bytesPerToken = positiveInteger(options.bytesPerToken ?? defaultBytesPerToken, "bytesPerToken");
    this.#itemOverheadTokens = nonNegativeInteger(options.itemOverheadTokens ?? defaultItemOverheadTokens, "itemOverheadTokens");
    this.#toolCallOverheadTokens = nonNegativeInteger(options.toolCallOverheadTokens ?? defaultToolCallOverheadTokens, "toolCallOverheadTokens");
  }

  estimateText(text: string): number {
    if (text.length === 0) {
      return 0;
    }
    return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / this.#bytesPerToken));
  }

  estimateItem(item: ModelItem): number {
    const body = (() => {
      switch (item.type) {
        case "user_message":
          // Conservative low-detail allowance, not provider token usage or pricing.
          return saturatingAdd(this.estimateText(item.text), (item.images?.length ?? 0) * 1024);
        case "assistant_message":
        case "reasoning_summary":
          return this.estimateText(item.text);
        case "tool_call":
          return this.estimateText(item.argumentsJson) + this.estimateText(item.name) + this.#toolCallOverheadTokens;
        case "tool_output":
          return this.estimateText(JSON.stringify(item.output));
        case "provider_opaque_state":
          return this.estimateText(JSON.stringify(item.payload));
      }
    })();
    return saturatingAdd(body, this.#itemOverheadTokens);
  }

  estimateFragments(fragments: readonly EstimableFragment[]): number {
    let total = 0;
    for (const fragment of fragments) {
      total = saturatingAdd(total, saturatingAdd(this.estimateText(fragment.content), this.#itemOverheadTokens));
    }
    return total;
  }

  estimateToolSpecs(specs: readonly EstimableToolSpec[]): number {
    let total = 0;
    for (const spec of specs) {
      const body = this.estimateText(spec.name) + this.estimateText(spec.description)
        + this.estimateText(JSON.stringify(spec.inputSchema));
      total = saturatingAdd(total, saturatingAdd(body, toolSpecOverheadTokens));
    }
    return total;
  }

  estimateItems(items: readonly ModelItem[]): number {
    let total = 0;
    for (const item of items) {
      total = saturatingAdd(total, this.estimateItem(item));
    }
    return total;
  }
}

function saturatingAdd(left: number, right: number): number {
  const sum = left + right;
  return sum > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : sum;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
  return value;
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}
