import { boundedFetch } from "../mcp/bounded-fetch.js";
import {
  CredentialProviderError,
  type CredentialProvider,
  type CredentialRef,
} from "../../ports/credential-provider.js";
import { WebSearchBackendError } from "../../ports/web-search.js";

/**
 * Shared HTTP plumbing for active-API web-search backends (ADR-0058).
 *
 * Every vendor backend reuses this for credential error mapping, bounded POST
 * JSON with a bearer token, HTTP/abort/invalid-response classification and
 * UTF-8-safe truncation. No new runtime dependency: it reuses `boundedFetch`
 * (redirect:error, credentials:omit, hard timeout) over the built-in `fetch`.
 */

export type WebSearchHttpFailureCode = "web_search_failed" | "web_fetch_failed";

export interface WebSearchHttpClientOptions {
  readonly credentialProvider: CredentialProvider;
  readonly credentialRef?: CredentialRef;
  readonly baseUrl: string;
  readonly timeoutMs?: number;
}

export const defaultWebSearchHttpTimeoutMs = 30_000;

export class WebSearchHttpClient {
  /** Capability declaration only; never resolves or reports the secret. */
  readonly available: boolean;

  readonly #credentialProvider: CredentialProvider;
  readonly #credentialRef: CredentialRef;
  readonly #baseUrl: string;
  readonly #fetch: ReturnType<typeof boundedFetch>;

  constructor(options: WebSearchHttpClientOptions) {
    this.#credentialProvider = options.credentialProvider;
    this.#credentialRef = options.credentialRef ?? "deepseek";
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    this.#fetch = boundedFetch(options.timeoutMs ?? defaultWebSearchHttpTimeoutMs);
    this.available = this.#credentialProvider.status(this.#credentialRef).status === "available";
  }

  get baseUrl(): string {
    return this.#baseUrl;
  }

  /** Resolves the provider credential and maps failures to fixed codes. */
  async resolveApiKey(signal: AbortSignal): Promise<string> {
    return resolveWebSearchCredential(this.#credentialProvider, this.#credentialRef, signal);
  }

  /** Bounded POST JSON with bearer auth; classifies every failure. */
  async postJson(
    path: string,
    body: Record<string, unknown>,
    apiKey: string,
    signal: AbortSignal,
    failureCode: WebSearchHttpFailureCode,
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

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/u, "");
}

/**
 * Maps credential provider failures onto the fixed web-search error codes.
 * `missing`/`invalid`/`unavailable` all read as a missing credential, matching
 * the original DeepSeek backend contract.
 */
export async function resolveWebSearchCredential(
  credentialProvider: CredentialProvider,
  credentialRef: CredentialRef,
  signal: AbortSignal,
): Promise<string> {
  try {
    return await credentialProvider.resolve(credentialRef, signal);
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

/** UTF-8-safe truncation on code points, never splitting a multi-byte character. */
export function truncateUtf8(value: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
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
