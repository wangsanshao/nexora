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
 * DeepSeek native search/fetch backend (ADR-0058, "主动 API" 形态).
 *
 * Calls the official endpoints `POST /v1/tools/search` and `POST /v1/tools/fetch`
 * with the user's existing `DEEPSEEK_API_KEY` (or the variable named by
 * `providers.deepseek.credential.env`), so no extra registration is needed.
 * HTTP, credential mapping and truncation live in `WebSearchHttpClient`.
 */

export interface DeepSeekWebSearchBackendOptions {
  readonly credentialProvider: CredentialProvider;
  readonly credentialRef?: CredentialRef;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  /** Cap for fetched page Markdown and any per-result content; excess is truncated. */
  readonly maxContentBytes?: number;
  /** Cap for search snippet/summary fields. */
  readonly maxTextBytes?: number;
}

const defaultBaseUrl = "https://api.deepseek.com";
const defaultTimeoutMs = 30_000;
const defaultMaxContentBytes = 200_000;
const defaultMaxTextBytes = 8_000;

export class DeepSeekWebSearchBackend implements WebSearchBackend {
  readonly available: boolean;
  readonly capabilities = Object.freeze({ search: true as const, fetch: true });

  readonly #http: WebSearchHttpClient;
  readonly #maxContentBytes: number;
  readonly #maxTextBytes: number;

  constructor(options: DeepSeekWebSearchBackendOptions) {
    this.#http = new WebSearchHttpClient({
      credentialProvider: options.credentialProvider,
      credentialRef: options.credentialRef ?? "deepseek",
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
      { query, count: options.count, need_content: false },
      apiKey,
      signal,
      "web_search_failed",
    );
    const results = (payload as { readonly results?: unknown }).results;
    if (!Array.isArray(results)) throw new WebSearchBackendError("web_search_invalid_response");
    return {
      results: results.map((item) => this.#parseResult(item)),
    };
  }

  async fetch(url: string, signal: AbortSignal): Promise<WebFetchResult> {
    const apiKey = await this.#http.resolveApiKey(signal);
    const payload = await this.#http.postJson("/v1/tools/fetch", { url }, apiKey, signal, "web_fetch_failed");
    if (typeof payload !== "object" || payload === null) throw new WebSearchBackendError("web_search_invalid_response");
    const record = payload as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title : "";
    const rawContent = typeof record.content === "string" ? record.content : "";
    return { title, content: truncateUtf8(rawContent, this.#maxContentBytes).text };
  }

  #parseResult(item: unknown): WebSearchResult {
    if (typeof item !== "object" || item === null) throw new WebSearchBackendError("web_search_invalid_response");
    const record = item as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title : "";
    const url = typeof record.url === "string" ? record.url : "";
    const snippet = typeof record.snippet === "string" ? truncateUtf8(record.snippet, this.#maxTextBytes).text : "";
    const summary = typeof record.summary === "string" ? truncateUtf8(record.summary, this.#maxTextBytes).text : undefined;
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
