import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { McpOAuthError } from "../../../../src/adapters/mcp/oauth/oauth-errors.js";
import { McpOAuthStore } from "../../../../src/adapters/mcp/oauth/oauth-store.js";
import { NexoraOAuthProvider } from "../../../../src/adapters/mcp/oauth/nexora-oauth-provider.js";
import { FakeOAuthWorld, type WorldOptions } from "../../../fixtures/mcp-oauth-fakes.js";
import { beginLogin, browserCallback, completeLogin, loginRedirectUrl, loginThroughSdk } from "../../../fixtures/mcp-oauth-login.js";

/**
 * What a login (the next task's command) relies on, exercised through the SDK's
 * own flow: discovery, PKCE S256, `resource`, state, client registration.
 */

const worlds: FakeOAuthWorld[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(worlds.splice(0).map((world) => world.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup(options: WorldOptions = {}): Promise<{ world: FakeOAuthWorld; store: McpOAuthStore }> {
  const world = await FakeOAuthWorld.start(options);
  worlds.push(world);
  const root = mkdtempSync(path.join(tmpdir(), "nexora-oauth-login-"));
  roots.push(root);
  return { world, store: new McpOAuthStore({ directory: path.join(root, "mcp-oauth") }) };
}

function code(error: unknown): string | undefined {
  return error instanceof McpOAuthError ? error.code : undefined;
}

describe("MCP OAuth login flow (SDK-driven)", () => {
  it("discovers the authorization server from the 401 challenge and sends resource + S256 on the authorization request", async () => {
    const { world, store } = await setup();
    const begun = await beginLogin(world, store);

    // The SDK stopped at the redirect and handed us the URL; nothing opened a browser.
    expect(begun.authorizationUrl).toBeDefined();
    const url = begun.authorizationUrl!;
    expect(url.origin).toBe(world.asOrigin);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("resource")).toBe(world.mcpUrl);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(loginRedirectUrl);
    expect(url.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    // The challenge really is S256 of the verifier the provider kept in memory.
    const expected = createHash("sha256").update(begun.provider.codeVerifier()).digest("base64url");
    expect(url.searchParams.get("code_challenge")).toBe(expected);

    // Discovery went through the metadata URL named by the challenge, not a guess.
    expect(world.mcp.filter((entry) => entry.path.startsWith("/.well-known/")).map((entry) => entry.path))
      .toEqual(["/.well-known/oauth-protected-resource/mcp"]);
    expect(world.as.map((entry) => entry.path)).toEqual(["/.well-known/oauth-authorization-server", "/register"]);
  });

  it("falls back to well-known PRM locations when the challenge does not name one", async () => {
    const { world, store } = await setup({ challengeNamesMetadata: false, prm: "root" });
    const begun = await beginLogin(world, store);
    expect(begun.authorizationUrl?.searchParams.get("resource")).toBe(world.mcpUrl);
    // Path-aware location first (404), then the root location.
    expect(world.mcp.filter((entry) => entry.path.startsWith("/.well-known/")).map((entry) => entry.path))
      .toEqual(["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]);
  });

  it("completes the code exchange with the verifier, redirect URI and resource, then stores tokens privately", async () => {
    const { world, store } = await setup();
    const begun = await loginThroughSdk(world, store);

    const exchange = world.tokenRequests("authorization_code");
    expect(exchange).toHaveLength(1);
    expect(exchange[0]!.form.get("resource")).toBe(world.mcpUrl);
    expect(exchange[0]!.form.get("redirect_uri")).toBe(loginRedirectUrl);
    expect(exchange[0]!.form.get("code_verifier")).toBe(begun.provider.codeVerifier());
    // The token request never carries an Authorization header for a public client.
    expect(exchange[0]!.headers.authorization).toBeUndefined();

    expect(store.loginState(begun.key)).toBe("authenticated");
    const tokens = store.read(begun.key)!.tokens!;
    expect(tokens.accessToken).toMatch(/^access-secret-/);
    expect(tokens.refreshToken).toMatch(/^refresh-secret-/);
    expect(tokens.issuer).toBe(world.asOrigin);
    if (process.platform !== "win32") {
      expect(statSync(path.join(store.directory, `${begun.key}.json`)).mode & 0o777).toBe(0o600);
      expect(statSync(store.directory).mode & 0o777).toBe(0o700);
    }
  });

  it("registers dynamically as a public client when no client id is configured, and uses a configured one otherwise", async () => {
    const dynamic = await setup();
    const first = await beginLogin(dynamic.world, dynamic.store);
    expect(dynamic.world.registrations).toBe(1);
    const registration = JSON.parse(dynamic.world.as.find((entry) => entry.path === "/register")!.body) as Record<string, unknown>;
    expect(registration).toMatchObject({ token_endpoint_auth_method: "none", redirect_uris: [loginRedirectUrl] });
    expect(first.authorizationUrl?.searchParams.get("client_id")).toBe("dcr-client-1");

    const preregistered = await setup();
    const second = await beginLogin(preregistered.world, preregistered.store, { clientId: "nexora-preregistered" });
    expect(preregistered.world.registrations).toBe(0);
    expect(preregistered.world.as.some((entry) => entry.path === "/register")).toBe(false);
    expect(second.authorizationUrl?.searchParams.get("client_id")).toBe("nexora-preregistered");
  });

  it("fails when neither a client id nor dynamic registration is available", async () => {
    const { world, store } = await setup({ registration: false });
    const begun = await beginLogin(world, store);
    expect(code(begun.error)).toBe("mcp_oauth_failed");
    expect(begun.authorizationUrl).toBeUndefined();
    // And a configured client id still works against the same server.
    const configured = await beginLogin(world, store, { clientId: "nexora-preregistered" });
    expect(configured.authorizationUrl).toBeDefined();
  });

  it("picks the authorization scope in order: challenge, PRM scopes_supported, then configured auth.scope", async () => {
    // 1. The 401 challenge's scope wins over everything else.
    const challenge = await setup({ challengeScope: "challenge-read", prmScopesSupported: ["prm-read"], grantedScope: "ignored" });
    const fromChallenge = await beginLogin(challenge.world, challenge.store, { scope: "configured" });
    expect(fromChallenge.authorizationUrl?.searchParams.get("scope")).toBe("challenge-read");

    // 2. Without a challenge scope, the PRM's scopes_supported wins over auth.scope.
    const prm = await setup({ prmScopesSupported: ["prm-read", "prm-write"] });
    const fromPrm = await beginLogin(prm.world, prm.store, { scope: "configured" });
    expect(fromPrm.authorizationUrl?.searchParams.get("scope")).toBe("prm-read prm-write");

    // 3. Without either, the configured auth.scope is the fallback.
    const configured = await setup();
    const fromConfig = await beginLogin(configured.world, configured.store, { scope: "configured" });
    expect(fromConfig.authorizationUrl?.searchParams.get("scope")).toBe("configured");
  });

  it("refuses an authorization server that does not advertise code_challenge_methods_supported, before registering or authorizing", async () => {
    const { world, store } = await setup({ codeChallengeMethods: null });
    const begun = await beginLogin(world, store);
    expect(code(begun.error)).toBe("mcp_oauth_failed");
    expect(begun.authorizationUrl).toBeUndefined();
    expect(world.registrations).toBe(0);
    expect(world.as.map((entry) => entry.path)).toEqual(["/.well-known/oauth-authorization-server"]);
    expect(store.loginState(begun.key)).toBe("needs-login");
  });

  it("refuses an authorization server whose methods do not include S256", async () => {
    const { world, store } = await setup({ codeChallengeMethods: ["plain"] });
    const begun = await beginLogin(world, store);
    expect(code(begun.error)).toBe("mcp_oauth_failed");
    expect(world.registrations).toBe(0);
  });

  it("refuses a server without Protected Resource Metadata, because the resource parameter could not be derived", async () => {
    const { world, store } = await setup({ prm: "none" });
    const begun = await beginLogin(world, store);
    expect(code(begun.error)).toBe("mcp_oauth_failed");
    expect(world.registrations).toBe(0);
    expect(world.as.some((entry) => entry.path === "/authorize")).toBe(false);
  });

  it("refuses a PRM resource that does not match the configured server URL", async () => {
    // A different origin (and a subpath the configured URL does not cover) both
    // fail the resource-indicator check before anything is registered or authorized.
    for (const prmResource of ["https://other.example.com/mcp", `${"http://127.0.0.1:1"}/elsewhere`]) {
      const { world, store } = await setup({ prmResource });
      const begun = await beginLogin(world, store);
      expect(code(begun.error), prmResource).toBe("mcp_oauth_failed");
      expect(begun.authorizationUrl, prmResource).toBeUndefined();
      expect(world.registrations, prmResource).toBe(0);
      expect(world.as.some((entry) => entry.path === "/authorize"), prmResource).toBe(false);
    }
  });

  it("refuses a token or registration endpoint that carries a fragment or is not https/loopback http", async () => {
    const badToken = await setup({ tokenEndpoint: `${"http://127.0.0.1:1"}/token#frag` });
    const tokenBegun = await beginLogin(badToken.world, badToken.store);
    expect(code(tokenBegun.error)).toBe("mcp_oauth_failed");
    expect(tokenBegun.authorizationUrl).toBeUndefined();
    expect(badToken.world.registrations).toBe(0);

    const badRegistration = await setup({ registrationEndpoint: "http://auth.example.test/register" });
    const registrationBegun = await beginLogin(badRegistration.world, badRegistration.store);
    expect(code(registrationBegun.error)).toBe("mcp_oauth_failed");
    expect(registrationBegun.authorizationUrl).toBeUndefined();
    expect(badRegistration.world.registrations).toBe(0);
  });

  it("refuses an authorization endpoint that carries a fragment", async () => {
    const { world, store } = await setup({ authorizationEndpoint: `${"http://127.0.0.1:1"}/authorize#frag` });
    const begun = await beginLogin(world, store);
    expect(code(begun.error)).toBe("mcp_oauth_failed");
    expect(begun.authorizationUrl).toBeUndefined();
    expect(world.registrations).toBe(0);
    expect(world.as.some((entry) => entry.path === "/authorize")).toBe(false);
  });

  it("refuses authorization endpoints that are not https or loopback http", async () => {
    const { world, store } = await setup({ authorizationEndpoint: "http://auth.example.test/authorize" });
    const begun = await beginLogin(world, store);
    expect(code(begun.error)).toBe("mcp_oauth_failed");
    expect(world.registrations).toBe(0);
  });

  it("does not follow a redirect while fetching Protected Resource Metadata", async () => {
    const { world, store } = await setup({ prmRedirects: true });
    const begun = await beginLogin(world, store);
    // Unreachable metadata means no resource indicator, which is refused.
    expect(code(begun.error)).toBe("mcp_oauth_failed");
    expect(world.spy).toHaveLength(0);
  });

  it("validates state: mismatch, reuse and error responses are rejected, and a good one yields the code", async () => {
    const { world, store } = await setup();

    const mismatch = await beginLogin(world, store);
    const wrong = await browserCallback(mismatch.authorizationUrl!, { state: "not-the-state" });
    expect(() => mismatch.provider.consumeAuthorizationResponse(wrong)).toThrow(expect.objectContaining({ code: "mcp_oauth_failed" }));

    const reuse = await beginLogin(world, store);
    const good = await browserCallback(reuse.authorizationUrl!);
    expect(reuse.provider.consumeAuthorizationResponse(good)).toMatch(/^code-secret-/);
    expect(() => reuse.provider.consumeAuthorizationResponse(good)).toThrow(expect.objectContaining({ code: "mcp_oauth_failed" }));

    const missing = await beginLogin(world, store);
    expect(() => missing.provider.consumeAuthorizationResponse(new URLSearchParams({ code: "x" }))).toThrow(expect.objectContaining({ code: "mcp_oauth_failed" }));

    const denied = await beginLogin(world, store);
    const state = denied.authorizationUrl!.searchParams.get("state")!;
    const error = (): void => { denied.provider.consumeAuthorizationResponse(new URLSearchParams({ error: "access_denied", error_description: "user said no", state })); };
    expect(error).toThrow(expect.objectContaining({ code: "mcp_oauth_failed" }));
  });

  it("a code issued to one login is not accepted by another login's verifier", async () => {
    const { world, store } = await setup();
    const first = await beginLogin(world, store);
    const second = await beginLogin(world, store);
    // Swap: the second login's transport tries to redeem the first login's code.
    const code1 = first.provider.consumeAuthorizationResponse(await browserCallback(first.authorizationUrl!));
    await expect(second.transport.finishAuth(code1)).rejects.toThrow();
  });

  it("interactive=false never starts an authorization: a fixed error, no handler call", async () => {
    const { world, store } = await setup();
    let called = false;
    const provider = new NexoraOAuthProvider({
      store, serverKey: "remote-00000000000000000000000000000000", serverName: "remote", serverUrl: world.mcpUrl,
      redirectUrl: loginRedirectUrl, interactive: false, onAuthorizationUrl: () => { called = true; },
    });
    const url = new URL("https://auth.example.test/authorize?response_type=code&code_challenge=x&code_challenge_method=S256&resource=r");
    const attempts: unknown[] = [];
    for (let index = 0; index < 2; index += 1) {
      attempts.push(await provider.redirectToAuthorization(url).catch((error: unknown) => error));
    }
    expect(called).toBe(false);
    for (const error of attempts) {
      expect(error).toBeInstanceOf(McpOAuthError);
      expect((error as McpOAuthError).code).toBe("mcp_auth_required");
    }
    expect((attempts[0] as Error).message).toBe((attempts[1] as Error).message);
    expect((attempts[0] as Error).message).toBe("mcp_auth_required: run nexora mcp login remote");
  });

  it("an interactive provider refuses to hand out an authorization URL missing PKCE or resource", async () => {
    const { world, store } = await setup();
    let received: URL | undefined;
    const provider = new NexoraOAuthProvider({
      store, serverKey: "remote-00000000000000000000000000000000", serverName: "remote", serverUrl: world.mcpUrl,
      redirectUrl: loginRedirectUrl, interactive: true, onAuthorizationUrl: (url) => { received = url; },
    });
    for (const query of [
      "response_type=code&code_challenge=x&code_challenge_method=plain&resource=r",
      "response_type=code&code_challenge=x&code_challenge_method=S256",
      "response_type=code&code_challenge_method=S256&resource=r",
    ]) {
      await expect(provider.redirectToAuthorization(new URL(`https://auth.example.test/authorize?${query}`)))
        .rejects.toMatchObject({ code: "mcp_oauth_failed" });
    }
    expect(received).toBeUndefined();
    await provider.redirectToAuthorization(new URL("https://auth.example.test/authorize?response_type=code&code_challenge=x&code_challenge_method=S256&resource=r"));
    expect(received?.origin).toBe("https://auth.example.test");
  });

  it("rejects a non-loopback redirect URL and non-bearer or malformed tokens", async () => {
    const { world, store } = await setup();
    const base = { store, serverKey: "remote-00000000000000000000000000000000", serverName: "remote", serverUrl: world.mcpUrl, interactive: true };
    expect(() => new NexoraOAuthProvider({ ...base, redirectUrl: "https://example.test/callback" })).toThrow(expect.objectContaining({ code: "mcp_oauth_failed" }));
    const provider = new NexoraOAuthProvider({ ...base, redirectUrl: loginRedirectUrl });
    for (const tokens of [
      { access_token: "ok", token_type: "DPoP" },
      { access_token: "has space", token_type: "Bearer" },
      { access_token: "line\r\nbreak", token_type: "Bearer" },
      { access_token: "ok", token_type: "Bearer", refresh_token: "bad\nrefresh" },
    ]) {
      await expect(provider.saveTokens(tokens)).rejects.toMatchObject({ code: "mcp_oauth_failed" });
    }
    expect(store.loginState(base.serverKey)).toBe("needs-login");
  });

  it("a completed login leaves no secret in the error text of a refused attempt", async () => {
    const { world, store } = await setup();
    const begun = await beginLogin(world, store);
    await completeLogin(begun);
    const refused = await beginLogin(world, store);
    const texts = [begun.error, refused.error].map((error) => (error instanceof Error ? error.message : String(error)));
    for (const secret of world.secrets) for (const text of texts) expect(text).not.toContain(secret);
  });
});
