/**
 * Web search backend port (ADR-0058).
 *
 * A backend discovers candidate URLs for a query (`search`) and reads one
 * selected page as Markdown (`fetch`). Both are active-API calls that nexora
 * makes on the model's behalf; the returned content is untrusted web text and
 * must be treated accordingly by the tools that wrap it (source attribution,
 * size caps, never logged).
 */

/** One discovered result. Every field is untrusted web content. */
export type WebSearchResult = {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly summary?: string;
  readonly siteName?: string;
  readonly date?: string;
  readonly authority?: number;
};

export type WebSearchResponse = {
  readonly results: readonly WebSearchResult[];
};

/** A fetched page, stripped to Markdown text. */
export type WebFetchResult = {
  readonly title: string;
  /** Page content as Markdown; bounded by the backend's content cap. */
  readonly content: string;
};

/** Fixed failure codes the tools map onto `{ error: { code } }`. */
export type WebSearchBackendErrorCode =
  | "web_search_failed"
  | "web_fetch_failed"
  | "web_search_network_not_allowed"
  | "web_search_credential_missing"
  | "web_search_http_error"
  | "web_search_invalid_response"
  | "web_search_aborted";

const errorCodes = new Set<WebSearchBackendErrorCode>([
  "web_search_failed",
  "web_fetch_failed",
  "web_search_network_not_allowed",
  "web_search_credential_missing",
  "web_search_http_error",
  "web_search_invalid_response",
  "web_search_aborted",
]);

export class WebSearchBackendError extends Error {
  readonly code: WebSearchBackendErrorCode;

  constructor(code: WebSearchBackendErrorCode, message?: string) {
    const safeCode = errorCodes.has(code) ? code : "web_search_failed";
    super(message ?? `Web search backend failed: ${safeCode}`);
    this.name = "WebSearchBackendError";
    this.code = safeCode;
    Object.freeze(this);
  }
}

export interface WebSearchBackend {
  /** Whether the backend can serve requests at all (key present, endpoint reachable policy). */
  readonly available: boolean;
  search(query: string, options: { readonly count: number }, signal: AbortSignal): Promise<WebSearchResponse>;
  fetch(url: string, signal: AbortSignal): Promise<WebFetchResult>;
}
