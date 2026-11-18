import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { NexoraOAuthProvider } from "../../src/adapters/mcp/oauth/nexora-oauth-provider.js";
import { createMcpOAuthFetch } from "../../src/adapters/mcp/oauth/oauth-fetch.js";
import { deriveMcpOAuthKey, type McpOAuthStore } from "../../src/adapters/mcp/oauth/oauth-store.js";
import type { FakeOAuthWorld } from "./mcp-oauth-fakes.js";

export const loginRedirectUrl = "http://127.0.0.1:8976/callback";

export interface BegunLogin {
  readonly key: string;
  readonly provider: NexoraOAuthProvider;
  readonly transport: StreamableHTTPClientTransport;
  /** Set when the SDK reached the authorization step. */
  readonly authorizationUrl: URL | undefined;
  /** What `client.connect` rejected with (normally an UnauthorizedError after the redirect). */
  readonly error: unknown;
}

export interface LoginOptions {
  readonly serverName?: string;
  readonly clientId?: string;
  readonly scope?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Defaults to `loginRedirectUrl`. */
  readonly redirectUrl?: string;
}

/**
 * Plays the part of `nexora mcp login` (a later task) using only the SDK and the
 * provider: connect, receive the 401, discover, register, and hand back the
 * authorization URL the user would open. The test acts as the browser.
 */
export async function beginLogin(world: FakeOAuthWorld, store: McpOAuthStore, options: LoginOptions = {}): Promise<BegunLogin> {
  const serverName = options.serverName ?? "remote";
  const key = deriveMcpOAuthKey(serverName, world.mcpUrl);
  const guarded = createMcpOAuthFetch({
    serverName, serverUrl: world.mcpUrl, headers: options.headers ?? {}, timeoutMs: 5_000, allowNetwork: true,
  });
  let authorizationUrl: URL | undefined;
  const provider = new NexoraOAuthProvider({
    store, serverKey: key, serverName, serverUrl: world.mcpUrl, redirectUrl: options.redirectUrl ?? loginRedirectUrl,
    interactive: true, fetch: guarded.fetch,
    ...(options.clientId === undefined ? {} : { clientId: options.clientId }),
    ...(options.scope === undefined ? {} : { scope: options.scope }),
    onAuthorizationUrl: (url) => { authorizationUrl = url; },
  });
  const transport = new StreamableHTTPClientTransport(new URL(world.mcpUrl), {
    authProvider: provider, fetch: guarded.fetch, requestInit: { redirect: "error" },
  });
  const client = new Client({ name: "login-test", version: "0" }, { capabilities: {} });
  let error: unknown;
  try {
    await client.connect(transport);
  } catch (caught) {
    error = caught;
  }
  await client.close().catch(() => undefined);
  return { key, provider, transport, authorizationUrl, error };
}

/** The "browser": follows the authorization URL one hop and returns the callback parameters. */
export async function browserCallback(authorizationUrl: URL, overrides: Record<string, string> = {}): Promise<URLSearchParams> {
  const response = await fetch(authorizationUrl, { redirect: "manual" });
  const location = response.headers.get("location");
  if (location === null) throw new Error("authorization endpoint did not redirect");
  const params = new URL(location).searchParams;
  for (const [name, value] of Object.entries(overrides)) params.set(name, value);
  return params;
}

export async function completeLogin(begun: BegunLogin): Promise<void> {
  if (begun.authorizationUrl === undefined) throw new Error("login did not reach the authorization step");
  const params = await browserCallback(begun.authorizationUrl);
  const code = begun.provider.consumeAuthorizationResponse(params);
  await begun.transport.finishAuth(code);
}

export async function loginThroughSdk(world: FakeOAuthWorld, store: McpOAuthStore, options: LoginOptions = {}): Promise<BegunLogin> {
  const begun = await beginLogin(world, store, options);
  await completeLogin(begun);
  return begun;
}

/** Makes the stored access token look expired without touching anything else. */
export async function expireAccessToken(store: McpOAuthStore, key: string): Promise<void> {
  await store.update(key, (record) => {
    if (record?.tokens === undefined) throw new Error("not logged in");
    return { ...record, tokens: { ...record.tokens, expiresAt: Date.now() - 60_000 } };
  });
}
