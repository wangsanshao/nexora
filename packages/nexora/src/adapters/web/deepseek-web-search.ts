import { boundedFetch } from "../mcp/bounded-fetch.js";
import {
  CredentialProviderError,
  type CredentialProvider,
  type CredentialRef,
} from "../../ports/credential-provider.js";
import {
  WebSearchBackendError,
  type WebFetchResult,
  type WebSearchBackend,
  type WebSearchResponse,
  type WebSearchResult,
} from "../../ports/web-search.js";

/**
 * DeepSeek native search/fetch backend (ADR-0058, "主动 API" 形态).
 *
 * Calls the official endpoints `POST /v1/tools/search` and `POST /v1/tools/fetch`
 * with the user's existing `DEEPSEEK_API_KEY` (or the variable named by
 * `providers.deepseek.credential.env`), so no extra registration is needed.
 * Reuses `boundedFetch` (redirect:error, credentials:omit, hard timeout) and the
 * built-in `fetch`; no new runtime dependency.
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

  readonly #credentialProvider: CredentialProvider;
  readonly #credentialRef: CredentialRef;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #maxContentBytes: number;
  readonly #maxTextBytes: number;
  readonly #fetch: ReturnType<typeof boundedFetch>;

  constructor(options: DeepSeekWebSearchBackendOptions) {
    this.#credentialProvider = options.credentialProvider;
    this.#credentialRef = options.credentialRef ?? "deepseek";
    this.#baseUrl = (options.baseUrl ?? defaultBaseUrl).replace(/\/+$/u, "");
    this.#timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    this.#maxContentBytes = options.maxContentBytes ?? defaultMaxContentBytes;
    this.#maxTextBytes = options.maxTextBytes ?? defaultMaxTextBytes;
    // Capability declaration only; never resolves or reports the secret.
    this.available = this.#credentialProvider.status(this.#credentialRef).status === "available";
    this.#fetch = boundedFetch(this.#timeoutMs);
  }

  async search(query: string, options: { readonly count: number }, signal: AbortSignal): Promise<WebSearchResponse> {
    const apiKey = await this.#resolveKey(signal);
    const payload = await this.#post("/v1/tools/search", { query, count: options.count, need_content: false }, apiKey, signal, "web_search_failed");
    const results = (payload as { readonly results?: unknown }).results;
    if (!Array.isArray(results)) throw new WebSearchBackendError("web_search_invalid_response");
    return {
      results: results.map((item) => this.#parseResult(item)),
    };
  }

  async fetch(url: string, signal: AbortSignal): Promise<WebFetchResult> {
    const apiKey = await this.#resolveKey(signal);
    const payload = await this.#post("/v1/tools/fetch", { url }, apiKey, signal, "web_fetch_failed");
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

  async #resolveKey(signal: AbortSignal): Promise<string> {
    try {
      return await this.#credentialProvider.resolve(this.#credentialRef, signal);
    } catch (error) {
      if (signal.aborted) throw new WebSearchBackendError("web_search_aborted");
      if (error instanceof CredentialProviderError) {
        if (error.code === "aborted" || error.code === "timeout") throw new WebSearchBackendError("web_search_aborted");
        if (error.code === "missing" || error.code === "invalid" || error.code === "unavailable") {
          throw new WebSearchBackendError("web_search_credential_missing");
        }
      }
      throw new WebSearchBackendError("web_search_failed");
    }
  }

  async #post(
    path: string,
    body: Record<string, unknown>,
    apiKey: string,
    signal: AbortSignal,
    failureCode: "web_search_failed" | "web_fetch_failed",
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      });
    } catch (error) {
      if (signal.aborted) throw new WebSearchBackendError("web_search_aborted");
      throw new WebSearchBackendError(failureCode);
    }
    if (!response.ok) throw new WebSearchBackendError("web_search_http_error");
    try {
      return await response.json();
    } catch (error) {
      if (signal.aborted) throw new WebSearchBackendError("web_search_aborted");
      throw new WebSearchBackendError("web_search_invalid_response");
    }
  }
}

/** UTF-8-safe truncation on code points, never splitting a multi-byte character. */
function truncateUtf8(value: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return { text: value, truncated: false };
  let result = "";
  let bytes = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) break;
    result += character;
    bytes += size;
  }
  return { text: result, truncated: true };
}
