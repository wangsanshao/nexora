/**
 * `OAuthClientProvider` for the MCP SDK, backed by `McpOAuthStore`.
 *
 * STABLE INTERFACE — `nexora mcp login` / `logout` (next task) construct this
 * class directly:
 *
 *   new NexoraOAuthProvider({
 *     store, serverKey, serverName, serverUrl, redirectUrl,
 *     clientId?, scope?,            // from the server's `auth` config
 *     interactive,                  // true only for `mcp login`
 *     onAuthorizationUrl?,          // login: show/open the URL
 *     fetch?,                       // the origin-guarded fetch (oauth-fetch.ts)
 *   })
 *
 *   provider.consumeAuthorizationResponse(callbackParams) -> code
 *       validates `state` (single use, constant time) and surfaces `error=`;
 *       pass the returned code to `transport.finishAuth(code)`.
 *
 * Behaviour contract:
 * - interactive=false (exec / tui / app-server): never opens a browser, never
 *   waits for input, never registers a client. Whenever the SDK would start an
 *   authorization it gets `McpOAuthError("mcp_auth_required")` instead. An
 *   expired access token is refreshed under the store's cross-process lock
 *   through the SDK's own `auth()`, so concurrent processes cannot spend the
 *   same rotating refresh token twice.
 * - interactive=true: `redirectToAuthorization` hands the URL to
 *   `onAuthorizationUrl`; the PKCE verifier and `state` live in memory only.
 * - Before anything is registered or authorised, `saveDiscoveryState` insists on
 *   what the SDK only checks conditionally: Protected Resource Metadata is
 *   present (so every request carries a `resource` parameter, RFC 8707), the
 *   authorisation server advertises PKCE `S256`, and every endpoint is https
 *   (or loopback http). A server that fails any of these is refused with
 *   `mcp_oauth_failed`.
 * - Client registration priority: configured `clientId`, then a registration
 *   saved by dynamic client registration, otherwise the SDK performs DCR (login
 *   only). An interactive provider reuses a saved registration only if it lists
 *   exactly this provider's `redirectUrl`; any other port registers again.
 *   No Client ID Metadata Document support.
 * - interactive=true never reuses saved tokens: a login is always a fresh
 *   authorization, and a re-login replaces the credentials.
 * - Tokens, codes, verifiers and `state` never appear in errors or logs; this
 *   module does not log.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, timingSafeEqual } from "node:crypto";

import { auth, type OAuthClientProvider, type OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

import { McpOAuthError, McpOAuthStoreError } from "./oauth-errors.js";
import { isAllowedAuthorizationUrl } from "./oauth-fetch.js";
import {
  isMcpOAuthTokenExpired,
  normalizeMcpServerUrl,
  type McpOAuthRecord,
  type McpOAuthStore,
  type McpOAuthStoredTokens,
} from "./oauth-store.js";

export interface NexoraOAuthProviderOptions {
  readonly store: McpOAuthStore;
  /** `deriveMcpOAuthKey(serverName, serverUrl)`. */
  readonly serverKey: string;
  readonly serverName: string;
  readonly serverUrl: string;
  /** Loopback `http://127.0.0.1:<port>/…`; never opened by non-interactive providers. */
  readonly redirectUrl: string;
  /** Pre-registered public client id from configuration; wins over any stored registration. */
  readonly clientId?: string;
  readonly scope?: string;
  readonly interactive: boolean;
  readonly onAuthorizationUrl?: (url: URL) => void | Promise<void>;
  /** Enables proactive refresh; pass the guarded fetch from `createMcpOAuthFetch`. */
  readonly fetch?: FetchLike;
}

/** Redirect URI used by providers that never run a login (nothing listens there). */
export const mcpOAuthPlaceholderRedirectUrl = "http://127.0.0.1:8976/callback";

/** Marks the async call chain of a refresh so the SDK's nested `tokens()` call sees the raw record. */
const refreshOwner = new AsyncLocalStorage<object>();

const tokenPattern = /^[\x21-\x7E]+$/;
const maxCodeChars = 4_096;

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "localhost");
}

export class NexoraOAuthProvider implements OAuthClientProvider {
  readonly #options: NexoraOAuthProviderOptions;
  readonly #redirectUrl: string;
  #pendingState: string | undefined;
  #codeVerifier: string | undefined;
  #discovery: OAuthDiscoveryState | undefined;
  /** True once this instance registered the client it is using; see `clientInformation`. */
  #registeredHere = false;
  /** The refresh token this instance last handed to the SDK; see `invalidateCredentials`. */
  #observedRefresh: { readonly token: string | undefined } | undefined;

  constructor(options: NexoraOAuthProviderOptions) {
    this.#options = options;
    let redirect: URL;
    try {
      redirect = new URL(options.redirectUrl);
    } catch {
      throw this.#failed();
    }
    if (!isLoopbackHttp(redirect) || redirect.hash !== "") throw this.#failed();
    this.#redirectUrl = redirect.href;
  }

  #failed(cause?: unknown): McpOAuthError {
    return new McpOAuthError("mcp_oauth_failed", this.#options.serverName, cause);
  }

  #authRequired(): McpOAuthError {
    return new McpOAuthError("mcp_auth_required", this.#options.serverName);
  }

  get redirectUrl(): string {
    return this.#redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "nexora",
      redirect_uris: [this.#redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      // A public client: PKCE is the proof of possession, no secret to keep.
      token_endpoint_auth_method: "none",
      ...(this.#options.scope === undefined ? {} : { scope: this.#options.scope }),
    };
  }

  #read(): McpOAuthRecord | undefined {
    try {
      return this.#options.store.read(this.#options.serverKey);
    } catch (error) {
      throw this.#failed(error);
    }
  }

  async #mutate(change: (record: McpOAuthRecord) => McpOAuthRecord): Promise<void> {
    try {
      await this.#options.store.update(this.#options.serverKey, (current) => change(current ?? {
        version: 1,
        serverName: this.#options.serverName,
        resource: normalizeMcpServerUrl(this.#options.serverUrl),
        updatedAt: Date.now(),
      }));
    } catch (error) {
      if (error instanceof McpOAuthError) throw error;
      throw this.#failed(error instanceof McpOAuthStoreError ? error : undefined);
    }
  }

  state(): string {
    this.#pendingState = randomBytes(32).toString("base64url");
    return this.#pendingState;
  }

  /**
   * Validates the parameters of the authorization callback and returns the
   * authorization code. `state` must match the one issued for this attempt and
   * can be used once; an `error` parameter fails the login without echoing the
   * server's description.
   */
  consumeAuthorizationResponse(params: URLSearchParams | Readonly<Record<string, string | undefined>>): string {
    const get = (name: string): string | undefined => (params instanceof URLSearchParams ? params.get(name) : params[name]) ?? undefined;
    const expected = this.#pendingState;
    this.#pendingState = undefined;
    const received = get("state");
    if (expected === undefined || received === undefined) throw this.#failed();
    const left = Buffer.from(expected);
    const right = Buffer.from(received);
    if (left.length !== right.length || !timingSafeEqual(left, right)) throw this.#failed();
    if (get("error") !== undefined) throw this.#failed();
    const code = get("code");
    if (code === undefined || code.length === 0 || code.length > maxCodeChars) throw this.#failed();
    return code;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    if (this.#options.clientId !== undefined) return { client_id: this.#options.clientId };
    const stored = this.#read()?.clientInformation;
    // A runtime that has no registration must not create one on the way.
    if (stored === undefined && !this.#options.interactive) throw this.#authRequired();
    // A dynamic registration binds exactly the redirect URIs it was made with.
    // A login on another port must register again instead of reusing a client
    // whose redirect URI the authorization server would now refuse. (Refresh
    // never sends a redirect URI, so non-interactive providers keep the client.)
    if (stored !== undefined && this.#options.interactive && !this.#registeredHere && !isRegisteredFor(stored, this.#redirectUrl)) {
      return undefined;
    }
    return stored;
  }

  async saveClientInformation(information: OAuthClientInformationMixed): Promise<void> {
    // Configured clients are never overwritten by what a server echoes back.
    if (this.#options.clientId !== undefined) return;
    await this.#mutate((record) => ({ ...record, clientInformation: information }));
    this.#registeredHere = true;
  }

  tokens(): Promise<OAuthTokens | undefined> | OAuthTokens | undefined {
    const stored = this.#read()?.tokens;
    if (stored === undefined) return undefined;
    // A login always starts a fresh authorization (a re-login replaces the
    // credentials); it never silently reuses the saved ones.
    if (this.#options.interactive) return undefined;
    this.#observedRefresh = { token: stored.refreshToken };
    const expired = isMcpOAuthTokenExpired(stored);
    if (!expired) return toSdkTokens(stored);
    // Inside our own refresh the SDK needs the expired record to find the refresh token.
    if (refreshOwner.getStore() === this || this.#options.fetch === undefined) return toSdkTokens(stored);
    if (stored.refreshToken === undefined) return undefined;
    return this.#refreshLocked();
  }

  async #refreshLocked(): Promise<OAuthTokens | undefined> {
    const after = await this.#refreshUnderLock((current) => !isMcpOAuthTokenExpired(current));
    if (after === undefined || isMcpOAuthTokenExpired(after)) return undefined;
    this.#observedRefresh = { token: after.refreshToken };
    return toSdkTokens(after);
  }

  /**
   * The resource server answered 401 to a request that carried `rejectedAccessToken`
   * (the clock said it was still valid: revoked, or clock skew). Refreshes under
   * the same store lock as an expiry-triggered refresh, so concurrent processes
   * cannot spend one rotating refresh token twice. Inside the lock the store is
   * read again: if another process already replaced the rejected token with one
   * that is still valid, that token is returned and no refresh request is made.
   * Resolves to the access token to retry with; fails with the usual fixed
   * errors (`mcp_auth_required` when there is nothing to refresh with, or the
   * authorization server refuses). Non-interactive providers only.
   */
  async refreshRejectedToken(rejectedAccessToken: string): Promise<string> {
    if (this.#options.interactive) throw this.#authRequired();
    const after = await this.#refreshUnderLock((current) => current.accessToken !== rejectedAccessToken && !isMcpOAuthTokenExpired(current));
    if (after === undefined || after.accessToken === rejectedAccessToken || isMcpOAuthTokenExpired(after)) throw this.#authRequired();
    this.#observedRefresh = { token: after.refreshToken };
    return after.accessToken;
  }

  /**
   * Takes the store lock, re-reads the record and, unless `alreadyRefreshed`
   * says another process got there first, runs the SDK's `auth()` inside it.
   * Returns the tokens as stored afterwards.
   */
  async #refreshUnderLock(alreadyRefreshed: (current: McpOAuthStoredTokens) => boolean): Promise<McpOAuthStoredTokens | undefined> {
    const { store, serverKey, serverUrl, fetch } = this.#options;
    try {
      await store.withLock(serverKey, async () => {
        // Another process may have refreshed while we waited for the lock.
        const current = this.#read()?.tokens;
        if (current === undefined || current.refreshToken === undefined || alreadyRefreshed(current)) return;
        const result = await refreshOwner.run(this, () => auth(this, { serverUrl, ...(fetch === undefined ? {} : { fetchFn: fetch }) }));
        if (result !== "AUTHORIZED") throw this.#authRequired();
      });
    } catch (error) {
      if (error instanceof McpOAuthError) throw error;
      if (error instanceof McpOAuthStoreError) throw this.#failed(error);
      // The authorisation server answered and said no: the user has to log in again.
      if (error instanceof OAuthError) throw this.#authRequired();
      throw this.#failed();
    }
    return this.#read()?.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    // Only Bearer tokens that can ride a header unmodified: a DPoP/MAC token would
    // be sent as a bearer and fail confusingly, and control characters would be
    // a header-injection vector.
    if (tokens.token_type.toLowerCase() !== "bearer" || !tokenPattern.test(tokens.access_token)
      || (tokens.refresh_token !== undefined && !tokenPattern.test(tokens.refresh_token))) {
      throw this.#failed();
    }
    const expiresIn = typeof tokens.expires_in === "number" && Number.isFinite(tokens.expires_in) && tokens.expires_in > 0
      ? tokens.expires_in : undefined;
    const stored: McpOAuthStoredTokens = {
      accessToken: tokens.access_token,
      tokenType: "Bearer",
      ...(tokens.refresh_token === undefined ? {} : { refreshToken: tokens.refresh_token }),
      ...(tokens.scope === undefined ? {} : { scope: tokens.scope }),
      ...(expiresIn === undefined ? {} : { expiresAt: Date.now() + expiresIn * 1_000 }),
      ...(tokens.issuer === undefined ? {} : { issuer: tokens.issuer }),
    };
    await this.#mutate((record) => ({ ...record, tokens: stored }));
    this.#observedRefresh = { token: stored.refreshToken };
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (!this.#options.interactive) throw this.#authRequired();
    const handler = this.#options.onAuthorizationUrl;
    // These are the guarantees the spec asks of every authorization request;
    // asserting them here keeps them true if the SDK ever stops adding one.
    const params = authorizationUrl.searchParams;
    if (handler === undefined || !isAllowedAuthorizationUrl(authorizationUrl)
      || params.get("code_challenge_method") !== "S256" || !params.get("code_challenge")
      || !params.get("resource") || params.get("response_type") !== "code") {
      throw this.#failed();
    }
    await handler(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.#codeVerifier = codeVerifier;
  }

  codeVerifier(): string {
    if (this.#codeVerifier === undefined) throw this.#failed();
    return this.#codeVerifier;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    const metadata = state.authorizationServerMetadata;
    const resource = state.resourceMetadata;
    // Without metadata PKCE support cannot be verified; without Protected
    // Resource Metadata the `resource` parameter cannot be derived from what the
    // server itself declares (MCP Authorization 2025-11-25).
    if (metadata === undefined || resource === undefined) throw this.#failed();
    const methods = metadata.code_challenge_methods_supported;
    if (!Array.isArray(methods) || !methods.includes("S256")) throw this.#failed();
    if (!checkResourceAllowed({ requestedResource: this.#options.serverUrl, configuredResource: resource.resource })) throw this.#failed();
    for (const endpoint of [state.authorizationServerUrl, metadata.authorization_endpoint, metadata.token_endpoint, metadata.registration_endpoint]) {
      if (endpoint === undefined) continue;
      let parsed: URL;
      try {
        parsed = new URL(endpoint);
      } catch {
        throw this.#failed();
      }
      if (!isAllowedAuthorizationUrl(parsed)) throw this.#failed();
    }
    // Registration priority: configured client id, then a saved registration,
    // then dynamic registration. If none of those can work, say so now rather
    // than after a failed POST.
    if (this.#options.interactive && this.#options.clientId === undefined && metadata.registration_endpoint === undefined
      && this.#read()?.clientInformation === undefined) {
      throw this.#failed();
    }
    this.#discovery = state;
    await this.#mutate((record) => ({ ...record, discoveryState: state }));
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    // A login re-discovers instead of trusting a previous run's cached server;
    // the state it just learned stays in memory for `finishAuth`.
    return this.#options.interactive ? this.#discovery : this.#read()?.discoveryState;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "verifier" || scope === "all") this.#codeVerifier = undefined;
    if (scope === "discovery" || scope === "all") this.#discovery = undefined;
    if (scope === "verifier") return;
    await this.#mutate((record) => {
      // Do not wipe a refresh token another process has rotated since this
      // instance last looked: losing it would log the user out for nothing.
      const rotatedElsewhere = this.#observedRefresh !== undefined && record.tokens?.refreshToken !== this.#observedRefresh.token;
      const dropTokens = scope === "all" || (scope === "tokens" && !rotatedElsewhere);
      const dropClient = scope === "all" || scope === "client";
      const dropDiscovery = scope === "all" || scope === "discovery";
      const { tokens, clientInformation, discoveryState, ...rest } = record;
      return {
        ...rest,
        ...(tokens !== undefined && !dropTokens ? { tokens } : {}),
        ...(clientInformation !== undefined && !dropClient ? { clientInformation } : {}),
        ...(discoveryState !== undefined && !dropDiscovery ? { discoveryState } : {}),
      };
    });
  }
}

function isRegisteredFor(information: OAuthClientInformationMixed, redirectUrl: string): boolean {
  const uris: unknown = (information as { readonly redirect_uris?: unknown }).redirect_uris;
  return Array.isArray(uris) && uris.includes(redirectUrl);
}

function toSdkTokens(stored: McpOAuthStoredTokens): OAuthTokens {
  const remaining = stored.expiresAt === undefined ? undefined : Math.max(0, Math.round((stored.expiresAt - Date.now()) / 1_000));
  return {
    access_token: stored.accessToken,
    token_type: stored.tokenType,
    ...(stored.refreshToken === undefined ? {} : { refresh_token: stored.refreshToken }),
    ...(stored.scope === undefined ? {} : { scope: stored.scope }),
    ...(remaining === undefined ? {} : { expires_in: remaining }),
    ...(stored.issuer === undefined ? {} : { issuer: stored.issuer }),
  };
}
