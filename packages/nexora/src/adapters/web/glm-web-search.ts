import type { CredentialProvider, CredentialRef } from "../../ports/credential-provider.js";
import {
  WebSearchBackendError,
  type WebFetchResult,
  type WebSearchBackend,
  type WebSearchResponse,
  type WebSearchResult,
} from "../../ports/web-search.js";
import type { GlmSearchEngine } from "../../application/model/provider-registry.js";
import { truncateUtf8, WebSearchHttpClient } from "./http-web-search.js";

/**
 * GLM (Zhipu) native search/reader backend (ADR-0058, "主动 API" 形态).
 *
 * Calls `POST /web_search` and `POST /reader` under the versioned API base
 * (`https://open.bigmodel.cn/api/paas/v4` by default, or the international
 * `https://api.z.ai/api/paas/v4` via `webSearch.baseUrl`) with the user's
 * existing `ZHIPU_API_KEY` (or the provider's configured credential env).
 * HTTP, credential mapping and truncation live in `WebSearchHttpClient`.
 */

export interface GlmWebSearchBackendOptions {
  readonly credentialProvider: CredentialProvider;
  readonly credentialRef?: CredentialRef;
  readonly baseUrl?: string;
  /** GLM search engine; defaults to `search_std` to control cost. */
  readonly searchEngine?: GlmSearchEngine;
  readonly timeoutMs?: number;
  /** Cap for fetched page Markdown content. */
  readonly maxContentBytes?: number;
  /** Cap for search result content snippets. */
  readonly maxTextBytes?: number;
}

const defaultBaseUrl = "https://open.bigmodel.cn/api/paas/v4";
const defaultSearchEngine: GlmSearchEngine = "search_std";
const defaultTimeoutMs = 30_000;
const defaultMaxContentBytes = 200_000;
const defaultMaxTextBytes = 8_000;
const minCount = 1;
const maxCount = 50;

export class GlmWebSearchBackend implements WebSearchBackend {
  readonly available: boolean;
  readonly capabilities = Object.freeze({ search: true as const, fetch: true });

  readonly #http: WebSearchHttpClient;
  readonly #searchEngine: GlmSearchEngine;
  readonly #maxContentBytes: number;
  readonly #maxTextBytes: number;

  constructor(options: GlmWebSearchBackendOptions) {
    this.#http = new WebSearchHttpClient({
      credentialProvider: options.credentialProvider,
      credentialRef: options.credentialRef ?? "glm",
      baseUrl: options.baseUrl ?? defaultBaseUrl,
      timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
    });
    this.#searchEngine = options.searchEngine ?? defaultSearchEngine;
    this.#maxContentBytes = options.maxContentBytes ?? defaultMaxContentBytes;
    this.#maxTextBytes = options.maxTextBytes ?? defaultMaxTextBytes;
    this.available = this.#http.available;
  }

  async search(query: string, options: { readonly count: number }, signal: AbortSignal): Promise<WebSearchResponse> {
    const apiKey = await this.#http.resolveApiKey(signal);
    const payload = await this.#http.postJson(
      "/web_search",
      {
        search_query: query,
        search_engine: this.#searchEngine,
        count: clampCount(options.count),
        content_size: "high",
      },
      apiKey,
      signal,
      "web_search_failed",
    );
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new WebSearchBackendError("web_search_invalid_response");
    }
    const results = (payload as { readonly search_result?: unknown }).search_result;
    if (!Array.isArray(results)) throw new WebSearchBackendError("web_search_invalid_response");
    return {
      results: results.map((item) => this.#parseResult(item)),
    };
  }

  async fetch(url: string, signal: AbortSignal): Promise<WebFetchResult> {
    const apiKey = await this.#http.resolveApiKey(signal);
    const payload = await this.#http.postJson(
      "/reader",
      { url, return_format: "markdown", timeout: 20 },
      apiKey,
      signal,
      "web_fetch_failed",
    );
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new WebSearchBackendError("web_search_invalid_response");
    }
    const readerResult = (payload as { readonly reader_result?: unknown }).reader_result;
    if (typeof readerResult !== "object" || readerResult === null || Array.isArray(readerResult)) {
      throw new WebSearchBackendError("web_search_invalid_response");
    }
    const record = readerResult as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title : "";
    const rawContent = typeof record.content === "string" ? record.content : "";
    return { title, content: truncateUtf8(rawContent, this.#maxContentBytes).text };
  }

  #parseResult(item: unknown): WebSearchResult {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new WebSearchBackendError("web_search_invalid_response");
    }
    const record = item as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title : "";
    const url = typeof record.link === "string" ? record.link : "";
    const snippet = typeof record.content === "string"
      ? truncateUtf8(record.content, this.#maxTextBytes).text
      : "";
    const siteName = typeof record.media === "string" ? record.media : undefined;
    const date = typeof record.publish_date === "string" ? record.publish_date : undefined;
    return {
      title,
      url,
      snippet,
      ...(siteName === undefined ? {} : { siteName }),
      ...(date === undefined ? {} : { date }),
    };
  }
}

function clampCount(count: number): number {
  if (!Number.isFinite(count)) return minCount;
  return Math.min(maxCount, Math.max(minCount, Math.trunc(count)));
}
