/**
 * The only `fetch` an OAuth-enabled MCP transport and its OAuth provider use.
 *
 * It sits on top of the shared `boundedFetch` (redirects are errors, no ambient
 * credentials, hard timeout) and adds the rules that only make sense once an
 * OAuth token exists:
 *
 * - the bearer token is only ever sent to the configured server's origin; a
 *   request to any other origin carrying a `Bearer` Authorization header is
 *   refused here even if some upstream bug put it there;
 * - configured static headers are added for the server's origin only (the SDK
 *   would otherwise merge `requestInit.headers` into discovery and token
 *   requests and hand them to the authorization server);
 * - any other origin (authorization server, registration endpoint, resource
 *   metadata host) needs the per-invocation `--allow-mcp-network` consent and
 *   must be https, or http on a loopback host;
 * - repeated 403 `insufficient_scope` answers stop after two step-up retries;
 * - a 401 for a request that carried a bearer token is handled here (when
 *   `refreshRejectedToken` is given) instead of by the SDK: the refresh runs
 *   under the credential store lock, the request is retried once with the
 *   resulting token, and a second 401 is `mcp_auth_required`. The SDK never
 *   sees that 401, so it never starts its own unlocked refresh.
 */

import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

import { boundedFetch } from "../bounded-fetch.js";
import { McpOAuthError } from "./oauth-errors.js";

const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Authorization servers (and their endpoints) may be https, or http on loopback only; no credentials, no fragment. */
export function isAllowedAuthorizationUrl(url: URL): boolean {
  if (url.username !== "" || url.password !== "") return false;
  if (url.hash !== "") return false;
  return url.protocol === "https:" || (url.protocol === "http:" && loopbackHosts.has(url.hostname));
}

export interface McpOAuthFetchState {
  /** A 403 insufficient_scope was seen since the last successful response. */
  scopeInsufficientSeen: boolean;
  /** Consecutive 403 insufficient_scope answers since the last successful response. */
  insufficientScopeResponses: number;
}

export interface CreateMcpOAuthFetchOptions {
  readonly serverName: string;
  readonly serverUrl: string;
  /** Static headers from configuration; sent to the server's origin only. */
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** `--allow-mcp-network`: consent to reach hosts other than the server's own. */
  readonly allowNetwork: boolean;
  /**
   * Called with the access token the server rejected (401); resolves to the
   * token to retry with. Runtime (non-interactive) only; `mcp login` has no token to refresh.
   */
  readonly refreshRejectedToken?: (rejectedAccessToken: string) => Promise<string>;
  /** Replaces the bounded fetch; tests only. */
  readonly base?: FetchLike;
}

/** Step-up retries after the first 403 insufficient_scope. */
export const maxStepUpRetries = 2;

export function createMcpOAuthFetch(options: CreateMcpOAuthFetchOptions): { readonly fetch: FetchLike; readonly state: McpOAuthFetchState } {
  const origin = new URL(options.serverUrl).origin;
  const base = options.base ?? boundedFetch(options.timeoutMs);
  const state: McpOAuthFetchState = { scopeInsufficientSeen: false, insufficientScopeResponses: 0 };
  const failed = (): McpOAuthError => new McpOAuthError("mcp_oauth_failed", options.serverName);

  const guarded: FetchLike = async (input, init) => {
    let target: URL;
    try {
      target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : String(input));
    } catch {
      throw failed();
    }
    const headers = new Headers(init?.headers);
    const sameOrigin = target.origin === origin;
    if (sameOrigin) {
      for (const [name, value] of Object.entries(options.headers)) {
        if (!headers.has(name)) headers.set(name, value);
      }
    } else {
      if (!options.allowNetwork || !isAllowedAuthorizationUrl(target)) throw failed();
      // Client authentication to the token endpoint may use Basic; an access token never goes here.
      if (/^\s*bearer\s/i.test(headers.get("authorization") ?? "")) throw failed();
    }

    let response = await base(input, { ...init, headers });
    if (!sameOrigin) return response;

    const rejected = response.status === 401 ? /^\s*bearer\s+(\S+)\s*$/i.exec(headers.get("authorization") ?? "")?.[1] : undefined;
    if (rejected !== undefined && options.refreshRejectedToken !== undefined) {
      await response.body?.cancel();
      const fresh = await options.refreshRejectedToken(rejected);
      const retryHeaders = new Headers(headers);
      retryHeaders.set("authorization", `Bearer ${fresh}`);
      response = await base(input, { ...init, headers: retryHeaders });
      if (response.status === 401) {
        await response.body?.cancel();
        throw new McpOAuthError("mcp_auth_required", options.serverName);
      }
    }

    if (response.status === 403 && /\berror="?insufficient_scope\b/i.test(response.headers.get("www-authenticate") ?? "")) {
      state.scopeInsufficientSeen = true;
      state.insufficientScopeResponses += 1;
      if (state.insufficientScopeResponses > maxStepUpRetries) {
        await response.body?.cancel();
        throw new McpOAuthError("mcp_scope_insufficient", options.serverName);
      }
    } else if (response.ok) {
      state.scopeInsufficientSeen = false;
      state.insufficientScopeResponses = 0;
    }
    return response;
  };
  return { fetch: guarded, state };
}
