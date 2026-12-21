/**
 * Shared safety plumbing for the web_search / web_fetch tools (ADR-0058).
 *
 * The per-turn budget bounds outbound search/fetch calls so an agent cannot loop
 * searching to run up the bill; both tools share one budget per invocation. URL
 * validation accepts only http/https without embedded credentials.
 */

/** Per-turn call budget; exceeds fail closed (the tool returns an error code). */
export class WebSearchBudget {
  readonly maxSearch: number;
  readonly maxFetch: number;
  #searchUsed = 0;
  #fetchUsed = 0;

  constructor(options: { readonly maxSearch?: number; readonly maxFetch?: number } = {}) {
    this.maxSearch = options.maxSearch ?? 5;
    this.maxFetch = options.maxFetch ?? 10;
    if (!Number.isSafeInteger(this.maxSearch) || this.maxSearch < 1) throw new RangeError("maxSearch must be a positive safe integer");
    if (!Number.isSafeInteger(this.maxFetch) || this.maxFetch < 1) throw new RangeError("maxFetch must be a positive safe integer");
  }

  trySearch(): boolean {
    if (this.#searchUsed >= this.maxSearch) return false;
    this.#searchUsed += 1;
    return true;
  }

  tryFetch(): boolean {
    if (this.#fetchUsed >= this.maxFetch) return false;
    this.#fetchUsed += 1;
    return true;
  }
}

/**
 * Fetchable URL: http/https only and no userinfo (username/password). Rejects
 * `file:`, `javascript:`, `data:` and any URL carrying embedded credentials.
 */
export function isSafeFetchUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.hostname === "") return false;
  return true;
}
