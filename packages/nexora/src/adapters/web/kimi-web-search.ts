import type { CredentialProvider, CredentialRef } from "../../ports/credential-provider.js";
import {
  WebSearchBackendError,
  type WebFetchResult,
  type WebSearchBackend,
  type WebSearchResponse,
  type WebSearchResult,
} from "../../ports/web-search.js";
import { truncateUtf8, WebSearchHttpClient } from "./http-web-search.js";

/**
 * Kimi / Moonshot native search/fetch backend (ADR-0058, "主动 API" 形态).
 *
 * Calls `POST /v1/tools/search` and `POST /v1/tools/fetch` on the Moonshot API
 * (or `providers.<name>.webSearch.baseUrl` when configured) with the provider's
 * own credential (typically `MOONSHOT_API_KEY`). HTTP, credential mapping and
 * truncation live in `WebSearchHttpClient`.
 */

export interface KimiWebSearchBackendOptions {
  readonly credentialProvider: CredentialProvider;
  /** Defaults to the provider ref passed at construction (never a hardcoded vendor id at the call site). */
  readonly credentialRef?: CredentialRef;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  /** Cap for fetched page Markdown; excess is truncated. */
  readonly maxContentBytes?: number;
  /** Cap for search snippet/text fields. */
  readonly maxTextBytes?: number;
}

const defaultBaseUrl = "https://api.moonshot.cn";
const defaultTimeoutMs = 30_000;
const defaultMaxContentBytes = 200_000;
const defaultMaxTextBytes = 8_000;
const defaultSearchLimit = 5;
const minSearchLimit = 1;
const maxSearchLimit = 20;

function clampLimit(count: number): number {
  if (!Number.isFinite(count)) return defaultSearchLimit;
  return Math.min(maxSearchLimit, Math.max(minSearchLimit, Math.trunc(count)));
}

export class KimiWebSearchBackend implements WebSearchBackend {
  readonly available: boolean;
  readonly capabilities = Object.freeze({ search: true as const, fetch: true });

  readonly #http: WebSearchHttpClient;
  readonly #maxContentBytes: number;
  readonly #maxTextBytes: number;

  constructor(options: KimiWebSearchBackendOptions) {
    this.#http = new WebSearchHttpClient({
      credentialProvider: options.credentialProvider,
      credentialRef: options.credentialRef ?? "moonshot",
      baseUrl: options.baseUrl ?? defaultBaseUrl,
      timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
    });
    this.#maxContentBytes = options.maxContentBytes ?? defaultMaxContentBytes;
    this.#maxTextBytes = options.maxTextBytes ?? defaultMaxTextBytes;
    this.available = this.#http.available;
  }

  async search(query: string, options: { readonly count: number }, signal: AbortSignal): Promise<WebSearchResponse> {
    const apiKey = await this.#http.resolveApiKey(signal);
    const payload = await this.#http.postJson(
      "/v1/tools/search",
      { text_query: query, limit: clampLimit(options.count) },
      apiKey,
      signal,
      "web_search_failed",
    );
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new WebSearchBackendError("web_search_invalid_response");
    }
    const searchResults = (payload as { readonly search_results?: unknown }).search_results;
    if (!Array.isArray(searchResults)) throw new WebSearchBackendError("web_search_invalid_response");
    return {
      results: searchResults.map((item) => this.#parseResult(item)),
    };
  }

  async fetch(url: string, signal: AbortSignal): Promise<WebFetchResult> {
    const apiKey = await this.#http.resolveApiKey(signal);
    const payload = await this.#http.postJson("/v1/tools/fetch", { url }, apiKey, signal, "web_fetch_failed");
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new WebSearchBackendError("web_search_invalid_response");
    }
    const record = payload as Record<string, unknown>;
    if (typeof record.markdown !== "string") throw new WebSearchBackendError("web_search_invalid_response");
    const title = typeof record.title === "string" ? record.title : "";
    return { title, content: truncateUtf8(record.markdown, this.#maxContentBytes).text };
  }

  #parseResult(item: unknown): WebSearchResult {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new WebSearchBackendError("web_search_invalid_response");
    }
    const record = item as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title : "";
    const url = typeof record.url === "string" ? record.url : "";
    const rawSnippet = typeof record.snippet === "string" ? record.snippet : undefined;
    const rawText = typeof record.text === "string" ? record.text : undefined;
    const snippet = rawSnippet === undefined ? "" : truncateUtf8(rawSnippet, this.#maxTextBytes).text;
    // Kimi's `text` is the richer body; it maps to `summary` and falls back to `snippet`.
    const summarySource = rawText ?? rawSnippet;
    const summary = summarySource === undefined ? undefined : truncateUtf8(summarySource, this.#maxTextBytes).text;
    const siteName = typeof record.site_name === "string" ? record.site_name : undefined;
    const date = typeof record.date === "string" ? record.date : undefined;
    const authority = typeof record.authority === "number" && Number.isFinite(record.authority) ? record.authority : undefined;
    return {
      title,
      url,
      snippet,
      ...(summary === undefined ? {} : { summary }),
      ...(siteName === undefined ? {} : { siteName }),
      ...(date === undefined ? {} : { date }),
      ...(authority === undefined ? {} : { authority }),
    };
  }
}
