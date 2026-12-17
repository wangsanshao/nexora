/**
 * Runtime wiring of OAuth for one Streamable HTTP MCP server (exec / tui /
 * app-server). Uses only credentials a previous `nexora mcp login` saved:
 * a non-interactive provider, the origin-guarded bounded fetch, and the SDK's
 * own transport/auth flow. It never opens a browser and never waits for input.
 */

import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";

import type { McpHttpServerConfig, McpOAuthConfig } from "../../../application/tools/mcp-config.js";
import { McpOAuthError, McpOAuthStoreError } from "./oauth-errors.js";
import { createMcpOAuthFetch } from "./oauth-fetch.js";
import { NexoraOAuthProvider, mcpOAuthPlaceholderRedirectUrl } from "./nexora-oauth-provider.js";
import { deriveMcpOAuthKey, isMcpOAuthTokenExpired, normalizeMcpServerUrl, type McpOAuthStore } from "./oauth-store.js";

export type McpOAuthHttpServerConfig = McpHttpServerConfig & { readonly auth: McpOAuthConfig };

export function isOAuthServer(server: { readonly kind: string }): server is McpOAuthHttpServerConfig {
  return server.kind === "http" && (server as McpHttpServerConfig).auth !== undefined;
}

export interface OAuthHttpTransportOptions {
  readonly store: McpOAuthStore;
  /** `--allow-mcp-network`: also covers the authorisation server's host. */
  readonly allowNetwork: boolean;
  readonly reconnection: {
    readonly maxRetries: number;
    readonly initialReconnectionDelay: number;
    readonly reconnectionDelayGrowFactor: number;
    readonly maxReconnectionDelay: number;
  };
  /** Replaces the bounded fetch underneath the guard; tests only. */
  readonly baseFetch?: Parameters<typeof createMcpOAuthFetch>[0]["base"];
}

export interface OAuthHttpTransport {
  readonly transport: StreamableHTTPClientTransport;
  /**
   * Maps a failure from the transport or a tool call to a fixed OAuth code, or
   * undefined when it is not an authorisation problem.
   */
  classify(error: unknown): McpOAuthError | undefined;
}

/**
 * Fails fast, before any network request, when there is nothing to
 * authenticate with: no saved login, or an expired token that cannot be refreshed.
 */
export function assertOAuthReady(server: McpOAuthHttpServerConfig, store: McpOAuthStore, allowNetwork: boolean): void {
  if (!allowNetwork) throw new McpOAuthError("mcp_oauth_failed", server.name);
  const key = deriveMcpOAuthKey(server.name, server.url);
  let record;
  try {
    record = store.read(key);
  } catch (error) {
    throw new McpOAuthError("mcp_oauth_failed", server.name, error instanceof McpOAuthStoreError ? error : undefined);
  }
  // The key already pins (server name, URL), so a record whose resource
  // indicator disagrees cannot be a legitimate re-login — the file was
  // tampered with. Treat its tokens as unusable rather than trusting them.
  if (record !== undefined && record.resource !== normalizeMcpServerUrl(server.url)) {
    throw new McpOAuthError("mcp_auth_required", server.name);
  }
  const tokens = record?.tokens;
  if (tokens === undefined || (isMcpOAuthTokenExpired(tokens) && tokens.refreshToken === undefined)) {
    throw new McpOAuthError("mcp_auth_required", server.name);
  }
}

export function createOAuthHttpTransport(server: McpOAuthHttpServerConfig, options: OAuthHttpTransportOptions): OAuthHttpTransport {
  // The provider needs the guarded fetch and the guarded fetch needs the provider
  // (401 handling); the hook only runs on a request, after both exist.
  let provider: NexoraOAuthProvider | undefined;
  const guarded = createMcpOAuthFetch({
    refreshRejectedToken: (token) => provider!.refreshRejectedToken(token),
    serverName: server.name,
    serverUrl: server.url,
    headers: server.headers,
    timeoutMs: server.timeoutMs,
    allowNetwork: options.allowNetwork,
    ...(options.baseFetch === undefined ? {} : { base: options.baseFetch }),
  });
  provider = new NexoraOAuthProvider({
    store: options.store,
    serverKey: deriveMcpOAuthKey(server.name, server.url),
    serverName: server.name,
    serverUrl: server.url,
    redirectUrl: mcpOAuthPlaceholderRedirectUrl,
    ...(server.auth.clientId === undefined ? {} : { clientId: server.auth.clientId }),
    ...(server.auth.scope === undefined ? {} : { scope: server.auth.scope }),
    interactive: false,
    fetch: guarded.fetch,
  });
  // Configured headers are added by the guarded fetch for this origin only, so
  // they are deliberately not part of `requestInit` (the SDK would also send
  // those to the authorisation server).
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { redirect: "error" },
    redirectPolicy: "same-origin",
    fetch: guarded.fetch,
    authProvider: provider,
    reconnectionOptions: options.reconnection,
  });

  return {
    transport,
    classify(error: unknown): McpOAuthError | undefined {
      if (error instanceof McpOAuthError) {
        // A token that cannot step up to the scope the server wants is a scope
        // problem, not a missing login.
        return error.code === "mcp_auth_required" && guarded.state.scopeInsufficientSeen
          ? new McpOAuthError("mcp_scope_insufficient", server.name)
          : error;
      }
      if (guarded.state.scopeInsufficientSeen) return new McpOAuthError("mcp_scope_insufficient", server.name);
      // The SDK stops after "auth succeeded, still 401": the token was refused.
      if (error instanceof UnauthorizedError || (error instanceof StreamableHTTPError && error.code === 401)) {
        return new McpOAuthError("mcp_auth_required", server.name);
      }
      return undefined;
    },
  };
}
