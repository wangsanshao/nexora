import type { CredentialProvider, CredentialRef } from "../../ports/credential-provider.js";
import {
  WebSearchBackendError,
  type WebSearchBackend,
  type WebSearchResponse,
  type WebSearchResult,
} from "../../ports/web-search.js";
import type { StepFunSearchCategory } from "../../application/model/provider-registry.js";
import { truncateUtf8, WebSearchHttpClient } from "./http-web-search.js";

/**
 * StepFun (阶跃星辰) native search backend (ADR-0058, "主动 API" 形态).
 *
 * Calls `POST /v1/search` on the StepFun API (or the provider's
 * `webSearch.baseUrl` override) with the provider's own credential (typically
 * `STEP_API_KEY` / `STEPFUN_API_KEY`). StepFun exposes no official REST fetch
 * endpoint (web_fetch exists only in the StepSearch MCP server), so this
 * backend declares `capabilities.fetch = false` and provides no `fetch`.
 * HTTP, credential mapping and truncation live in `WebSearchHttpClient`.
 */

export interface StepfunWebSearchBackendOptions {
  readonly credentialProvider: CredentialProvider;
  readonly credentialRef?: CredentialRef;
  readonly baseUrl?: string;
  readonly category?: StepFunSearchCategory;
  readonly timeoutMs?: number;
  /** Cap for per-result snippet/summary fields; excess is truncated. */
  readonly maxTextBytes?: number;
}

const defaultBaseUrl = "https://api.stepfun.com";
const defaultTimeoutMs = 30_000;
const defaultMaxTextBytes = 8_000;
const defaultSearchCount = 10;
const minSearchCount = 1;
const maxSearchCount = 20;

function clampCount(count: number): number {
  if (!Number.isFinite(count)) return defaultSearchCount;
  return Math.min(maxSearchCount, Math.max(minSearchCount, Math.trunc(count)));
}

/** Appends `/v1/search` without duplicating a version already present in baseUrl. */
function searchPath(baseUrl: string): string {
  return baseUrl.endsWith("/v1") ? "/search" : "/v1/search";
}

export class StepfunWebSearchBackend implements WebSearchBackend {
  readonly available: boolean;
  readonly capabilities = Object.freeze({ search: true as const, fetch: false as const });

  readonly #http: WebSearchHttpClient;
  readonly #category: StepFunSearchCategory | undefined;
  readonly #maxTextBytes: number;

  constructor(options: StepfunWebSearchBackendOptions) {
    this.#http = new WebSearchHttpClient({
      credentialProvider: options.credentialProvider,
      credentialRef: options.credentialRef ?? "stepfun",
      baseUrl: options.baseUrl ?? defaultBaseUrl,
      timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
    });
    this.#category = options.category;
    this.#maxTextBytes = options.maxTextBytes ?? defaultMaxTextBytes;
    this.available = this.#http.available;
  }

  async search(query: string, options: { readonly count: number }, signal: AbortSignal): Promise<WebSearchResponse> {
    const apiKey = await this.#http.resolveApiKey(signal);
    const body: Record<string, unknown> = {
      query,
      n: clampCount(options.count),
      ...(this.#category === undefined ? {} : { category: this.#category }),
    };
    const payload = await this.#http.postJson(
      searchPath(this.#http.baseUrl),
      body,
      apiKey,
      signal,
      "web_search_failed",
    );
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new WebSearchBackendError("web_search_invalid_response");
    }
    const results = (payload as { readonly results?: unknown }).results;
    if (!Array.isArray(results)) throw new WebSearchBackendError("web_search_invalid_response");
    return {
      results: results.map((item) => this.#parseResult(item)),
    };
  }

  #parseResult(item: unknown): WebSearchResult {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new WebSearchBackendError("web_search_invalid_response");
    }
    const record = item as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title : "";
    const url = typeof record.url === "string" ? record.url : "";
    const snippet = typeof record.snippet === "string" ? truncateUtf8(record.snippet, this.#maxTextBytes).text : "";
    const summary = typeof record.content === "string"
      ? truncateUtf8(record.content, this.#maxTextBytes).text
      : undefined;
    const date = typeof record.time === "string" ? record.time : undefined;
    return {
      title,
      url,
      snippet,
      ...(summary === undefined ? {} : { summary }),
      ...(date === undefined ? {} : { date }),
    };
  }
}
