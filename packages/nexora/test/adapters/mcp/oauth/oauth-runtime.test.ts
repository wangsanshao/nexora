import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { createMcpOAuthFetch } from "../../../../src/adapters/mcp/oauth/oauth-fetch.js";
import { McpOAuthStore } from "../../../../src/adapters/mcp/oauth/oauth-store.js";
import { McpStartError, openMcpTools, type McpToolSource } from "../../../../src/adapters/mcp/stdio-mcp-tool-source.js";
import { parseMcpConfig } from "../../../../src/application/tools/mcp-config.js";
import { ToolExecutionCancelledError, ToolExecutionFailedError } from "../../../../src/application/tools/tool-execution-envelope.js";
import { FakeOAuthWorld, type Recorded, type WorldOptions } from "../../../fixtures/mcp-oauth-fakes.js";
import { expireAccessToken, loginThroughSdk } from "../../../fixtures/mcp-oauth-login.js";

/**
 * Runtime semantics (exec / tui / app-server): only saved credentials are used,
 * expiry is refreshed silently, and every failure is a fixed code. There is no
 * login command yet, so "logged in" is produced by driving the SDK's own login
 * flow (or a direct store write) from the test.
 */

const worlds: FakeOAuthWorld[] = [];
const roots: string[] = [];
const sources: McpToolSource[] = [];

afterEach(async () => {
  await Promise.all(sources.splice(0).map((source) => source.close().catch(() => undefined)));
  await Promise.all(worlds.splice(0).map((world) => world.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup(options: WorldOptions = {}): Promise<{ world: FakeOAuthWorld; store: McpOAuthStore; key: string; directory: string }> {
  const world = await FakeOAuthWorld.start(options);
  worlds.push(world);
  const root = mkdtempSync(path.join(tmpdir(), "nexora-oauth-runtime-"));
  roots.push(root);
  const directory = path.join(root, "mcp-oauth");
  const store = new McpOAuthStore({ directory, lockTimeoutMs: 10_000 });
  const begun = await loginThroughSdk(world, store);
  return { world, store, key: begun.key, directory };
}

function config(world: FakeOAuthWorld, extra: Record<string, unknown> = {}) {
  return parseMcpConfig({
    schemaVersion: 1,
    servers: [{ name: "remote", url: world.mcpUrl, readOnly: true, timeoutMs: 5_000, auth: { type: "oauth" }, ...extra }],
  });
}

async function open(world: FakeOAuthWorld, store: McpOAuthStore, extra: Record<string, unknown> = {}, allowMcpNetwork = true): Promise<McpToolSource> {
  const source = await openMcpTools(config(world, extra), { version: "test", startTimeoutMs: 5_000, allowMcpNetwork, oauthStore: store });
  sources.push(source);
  return source;
}

async function call(source: McpToolSource, signal: AbortSignal = new AbortController().signal): Promise<unknown> {
  return source.tools[0]!.execute({ key: "k1" }, { signal });
}

function rpc(entry: Recorded): string | undefined {
  try {
    return (JSON.parse(entry.body) as { method?: string }).method;
  } catch {
    return undefined;
  }
}

async function failure(work: Promise<unknown>): Promise<unknown> {
  return work.then(() => undefined, (error: unknown) => error);
}

describe("saved credentials", () => {
  it("authenticates every MCP request with the saved token and never contacts the authorization server", async () => {
    const { world, store, key } = await setup();
    const authRequestsAfterLogin = world.as.length;
    const source = await open(world, store);
    expect(await call(source)).toEqual({ content: [{ type: "text", text: "lookup:k1" }] });

    const access = store.read(key)!.tokens!.accessToken;
    const endpointRequests = world.mcp.filter((entry) => entry.path === "/mcp" && entry.method === "POST");
    // Only the login's own unauthenticated probe (before the token existed) lacks the header.
    expect(endpointRequests.slice(1).every((entry) => entry.headers.authorization === `Bearer ${access}`)).toBe(true);
    expect(world.as).toHaveLength(authRequestsAfterLogin);
    expect(world.spy).toHaveLength(0);
  });

  it("without a saved login fails with mcp_auth_required before any request, naming the login command", async () => {
    const { world, store, key } = await setup();
    await store.delete(key);
    const before = { mcp: world.mcp.length, as: world.as.length };
    const error = await failure(open(world, store));
    expect(error).toBeInstanceOf(McpStartError);
    expect((error as McpStartError).code).toBe("mcp_auth_required");
    expect((error as McpStartError).server).toBe("remote");
    expect((error as McpStartError).message).toBe("MCP server rejected: mcp_auth_required");
    expect(world.mcp).toHaveLength(before.mcp);
    expect(world.as).toHaveLength(before.as);
  });

  it("without --allow-mcp-network consent an OAuth server is refused before any request", async () => {
    const { world, store } = await setup();
    const before = { mcp: world.mcp.length, as: world.as.length };
    const error = await failure(open(world, store, {}, false));
    expect((error as McpStartError).code).toBe("mcp_oauth_failed");
    expect(world.mcp).toHaveLength(before.mcp);
    expect(world.as).toHaveLength(before.as);
  });

  it("refuses to use a credential file with unsafe permissions", async () => {
    if (process.platform === "win32") return;
    const { world, store, key, directory } = await setup();
    const { chmodSync } = await import("node:fs");
    chmodSync(path.join(directory, `${key}.json`), 0o644);
    const before = world.mcp.length;
    const error = await failure(open(world, store));
    expect((error as McpStartError).code).toBe("mcp_oauth_failed");
    expect(world.mcp).toHaveLength(before);
  });

  it("refuses to use a saved login whose record names a different resource, before any request", async () => {
    const { world, store, key } = await setup();
    // The key already pins (name, URL); a resource that disagrees means the file
    // was tampered with, so its tokens must be treated as unusable, not trusted.
    await store.update(key, (record) => ({ ...record!, resource: "https://other.example.com/mcp" }));
    const before = { mcp: world.mcp.length, as: world.as.length };
    const error = await failure(open(world, store));
    expect(error).toBeInstanceOf(McpStartError);
    expect((error as McpStartError).code).toBe("mcp_auth_required");
    expect(world.mcp).toHaveLength(before.mcp);
    expect(world.as).toHaveLength(before.as);
  });

  it("does not refresh with a token whose issuer does not match the discovery, and does not send it", async () => {
    const { world, store, key } = await setup();
    // Force a refresh, then tamper with the issuer the refresh token is bound to.
    await expireAccessToken(store, key);
    await store.update(key, (record) => ({
      ...record!,
      tokens: { ...record!.tokens!, issuer: "https://evil.example.com" },
    }));
    const error = await failure(open(world, store));
    expect(error).toBeInstanceOf(McpStartError);
    expect((error as McpStartError).code).toBe("mcp_auth_required");
    // The SDK discarded the mismatched token before posting it to the token endpoint.
    expect(world.tokenRequests("refresh_token")).toHaveLength(0);
  });

  it("sends configured static headers to the server's origin only", async () => {
    const { world, store } = await setup();
    const asBefore = world.as.length;
    const mcpBefore = world.mcp.length;
    await expireAccessTokenFor(store, world);
    const source = await open(world, store, { headers: { "X-Team": "alpha" } });
    await call(source);
    const endpointRequests = world.mcp.slice(mcpBefore).filter((entry) => entry.path === "/mcp");
    expect(endpointRequests.length).toBeGreaterThan(0);
    expect(endpointRequests.every((entry) => entry.headers["x-team"] === "alpha")).toBe(true);
    // The refresh went to the authorization server, and the header stayed home.
    expect(world.as.length).toBeGreaterThan(asBefore);
    expect(world.as.slice(asBefore).every((entry) => entry.headers["x-team"] === undefined)).toBe(true);
  });
});

async function expireAccessTokenFor(store: McpOAuthStore, world: FakeOAuthWorld): Promise<void> {
  const { deriveMcpOAuthKey } = await import("../../../../src/adapters/mcp/oauth/oauth-store.js");
  await expireAccessToken(store, deriveMcpOAuthKey("remote", world.mcpUrl));
}

describe("refresh", () => {
  it("refreshes an expired token before the first request, with resource, and does it only once", async () => {
    const { world, store, key } = await setup();
    const before = store.read(key)!.tokens!;
    await expireAccessToken(store, key);

    const first = await open(world, store);
    expect(await call(first)).toEqual({ content: [{ type: "text", text: "lookup:k1" }] });
    const refreshes = world.tokenRequests("refresh_token");
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.form.get("resource")).toBe(world.mcpUrl);
    expect(refreshes[0]!.form.get("refresh_token")).toBe(before.refreshToken);
    expect(refreshes[0]!.headers.authorization).toBeUndefined();

    const after = store.read(key)!.tokens!;
    expect(after.accessToken).not.toBe(before.accessToken);
    expect(after.refreshToken).not.toBe(before.refreshToken);
    // The stale token never reached the MCP server: the refresh was proactive.
    expect(world.mcpRequestsWithToken(before.accessToken)).toHaveLength(0);

    await open(world, store);
    expect(world.tokenRequests("refresh_token")).toHaveLength(1);
  });

  it("a failed refresh is mcp_auth_required (no browser, no registration), and the dead login is cleared", async () => {
    const { world, store, key } = await setup();
    await expireAccessToken(store, key);
    world.revokeRefreshTokens();
    const registrations = world.registrations;
    const authorizeRequests = (): number => world.as.filter((entry) => entry.path === "/authorize").length;
    const authorizeBefore = authorizeRequests();

    const error = await failure(open(world, store));
    expect(error).toBeInstanceOf(McpStartError);
    expect((error as McpStartError).code).toBe("mcp_auth_required");
    expect((error as McpStartError).server).toBe("remote");
    expect(world.registrations).toBe(registrations);
    expect(authorizeRequests()).toBe(authorizeBefore);
    expect(store.loginState(key)).toBe("needs-login");
    for (const secret of world.secrets) expect((error as Error).message).not.toContain(secret);
  });

  it("an unreachable authorization server during refresh also ends in a fixed code and keeps the saved login", async () => {
    const { world, store, key } = await setup();
    await expireAccessToken(store, key);
    await world.stopAuthorizationServer();
    const error = await failure(open(world, store));
    expect(error).toBeInstanceOf(McpStartError);
    // The SDK treats a failed refresh as "authorize again", which a runtime can only report.
    expect((error as McpStartError).code).toBe("mcp_auth_required");
    expect(store.read(key)?.tokens?.refreshToken).toBeDefined();
  });

  it("a token the server rejects early is refreshed on the 401 and the request is retried", async () => {
    const { world, store } = await setup();
    world.revokeAccessTokens();
    const source = await open(world, store);
    expect(await call(source)).toEqual({ content: [{ type: "text", text: "lookup:k1" }] });
    expect(world.tokenRequests("refresh_token")).toHaveLength(1);
  });

  it("expiry in the middle of a session is refreshed; losing the login ends the call with mcp_auth_required and nothing else", async () => {
    const { world, store, key } = await setup();
    const source = await open(world, store);
    await call(source);

    world.revokeAccessTokens();
    expect(await call(source)).toEqual({ content: [{ type: "text", text: "lookup:k1" }] });
    expect(world.tokenRequests("refresh_token")).toHaveLength(1);

    world.revokeAccessTokens();
    world.revokeRefreshTokens();
    const registrations = world.registrations;
    const authorizeBefore = world.as.filter((entry) => entry.path === "/authorize").length;
    const error = await failure(call(source));
    expect(error).toBeInstanceOf(ToolExecutionFailedError);
    expect((error as ToolExecutionFailedError).code).toBe("mcp_auth_required");
    expect(world.registrations).toBe(registrations);
    expect(world.as.filter((entry) => entry.path === "/authorize")).toHaveLength(authorizeBefore);
    expect(store.loginState(key)).toBe("needs-login");

    // The server is not hammered afterwards: the same code, no new request.
    const requests = world.mcp.length + world.as.length;
    const again = await failure(call(source));
    expect((again as ToolExecutionFailedError).code).toBe("mcp_auth_required");
    expect(world.mcp.length + world.as.length).toBe(requests);
  });
});

/** Runs `count` real processes that each open the server and call one tool against the shared store. */
function runWorkers(world: FakeOAuthWorld, directory: string, count: number): Promise<Array<{ code: number | null; stdout: string; stderr: string }>> {
  const worker = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../fixtures/mcp-oauth-runtime-worker.mjs");
  return Promise.all(Array.from({ length: count }, () => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [worker, world.mcpUrl, directory], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  })));
}

const workerSuccess = JSON.stringify({ ok: true, output: { content: [{ type: "text", text: "lookup:k" }] } });

describe("concurrent refresh", () => {
  it("two openings in one process spend the rotating refresh token once", async () => {
    const { world, store, key } = await setup({ refreshDelayMs: 150 });
    await expireAccessToken(store, key);
    const results = await Promise.all([open(world, store), open(world, store)]);
    expect(await Promise.all(results.map((source) => call(source)))).toHaveLength(2);
    expect(world.tokenRequests("refresh_token")).toHaveLength(1);
    expect(world.refreshReuseDetected).toBe(0);
    expect(store.loginState(key)).toBe("authenticated");
  });

  it("two processes refreshing at once do not invalidate each other's rotated token", async () => {
    const { world, store, key, directory } = await setup({ refreshDelayMs: 300 });
    await expireAccessToken(store, key);
    const runs = await runWorkers(world, directory, 2);
    expect(runs.map((run) => run.stdout.trim()), runs.map((run) => run.stderr).join("\n"))
      .toEqual(Array(2).fill(JSON.stringify({ ok: true, output: { content: [{ type: "text", text: "lookup:k" }] } })));
    expect(world.tokenRequests("refresh_token")).toHaveLength(1);
    expect(world.refreshReuseDetected).toBe(0);
    // The token that survived is the one the server last issued.
    const stored = store.read(key)!.tokens!;
    expect(world.mcpRequestsWithToken(stored.accessToken).length).toBeGreaterThan(0);
    expect(store.loginState(key)).toBe("authenticated");
  }, 60_000);

  it("two processes whose token is rejected with 401 do not spend the rotating refresh token twice", async () => {
    // The access token is still valid by the clock, so the expiry path (which
    // holds the file lock) is not taken: the server answers 401 instead and the
    // SDK refreshes from the transport.
    const { world, store, key, directory } = await setup({ refreshDelayMs: 300 });
    world.revokeAccessTokens();
    const runs = await runWorkers(world, directory, 2);
    expect(runs.map((run) => run.stdout.trim()), runs.map((run) => run.stderr).join("\n")).toEqual(Array(2).fill(workerSuccess));
    expect(world.refreshReuseDetected).toBe(0);
    expect(world.tokenRequests("refresh_token")).toHaveLength(1);
    expect(store.loginState(key)).toBe("authenticated");
    expect(world.mcpRequestsWithToken(store.read(key)!.tokens!.accessToken).length).toBeGreaterThan(0);
  }, 60_000);

  it("two openings in one process whose token is rejected with 401 refresh once", async () => {
    const { world, store, key } = await setup({ refreshDelayMs: 150 });
    world.revokeAccessTokens();
    const sources = await Promise.all([open(world, store), open(world, store)]);
    expect(await Promise.all(sources.map((source) => call(source)))).toHaveLength(2);
    expect(world.refreshReuseDetected).toBe(0);
    expect(world.tokenRequests("refresh_token")).toHaveLength(1);
    expect(store.loginState(key)).toBe("authenticated");
  });
});

describe("scope step-up", () => {
  it("steps up through the SDK when the server asks for more scope, then succeeds", async () => {
    const { world, store } = await setup({ grantedScope: "read" });
    world.requiredScope = "write";
    world.upscopeOnRefresh = "read write";
    const source = await open(world, store);
    expect(await call(source)).toEqual({ content: [{ type: "text", text: "lookup:k1" }] });
    expect(world.mcp.filter((entry) => rpc(entry) === "tools/call")).toHaveLength(2);
    expect(world.tokenRequests("refresh_token")).toHaveLength(1);
  });

  it("stops after two step-up retries and reports mcp_scope_insufficient", async () => {
    const { world, store } = await setup({ grantedScope: "read" });
    world.alwaysInsufficientScope = true;
    const source = await open(world, store);
    const error = await failure(call(source));
    expect(error).toBeInstanceOf(ToolExecutionFailedError);
    expect((error as ToolExecutionFailedError).code).toBe("mcp_scope_insufficient");
    // The original request plus exactly two retries.
    expect(world.mcp.filter((entry) => rpc(entry) === "tools/call")).toHaveLength(3);
    expect(world.tokenRequests("refresh_token").length).toBeLessThanOrEqual(2);
  });

  it("a token that cannot be stepped up (no refresh token) is a scope problem, not a missing login", async () => {
    const { world, store, key } = await setup({ grantedScope: "read" });
    await store.update(key, (record) => {
      const { refreshToken: _dropped, ...tokens } = record!.tokens!;
      void _dropped;
      return { ...record!, tokens };
    });
    world.requiredScope = "write";
    const authorizeBefore = world.as.filter((entry) => entry.path === "/authorize").length;
    const source = await open(world, store);
    const error = await failure(call(source));
    expect((error as ToolExecutionFailedError).code).toBe("mcp_scope_insufficient");
    expect(world.as.filter((entry) => entry.path === "/authorize")).toHaveLength(authorizeBefore);
  });
});

describe("origins, redirects and credentials", () => {
  it("does not follow a redirect from the MCP endpoint, so the bearer token never leaves the origin", async () => {
    const { world, store } = await setup();
    const source = await open(world, store);
    world.mcpMode = "redirect-call";
    const error = await failure(call(source));
    expect(error).toBeInstanceOf(ToolExecutionFailedError);
    expect((error as ToolExecutionFailedError).code).toBe("mcp_server_unavailable");
    expect(world.spy).toHaveLength(0);
  });

  it("does not follow a redirect from the token endpoint, so refresh credentials never leave the authorization server", async () => {
    const { world, store, key } = await setup();
    await expireAccessToken(store, key);
    world.tokenEndpointRedirects = true;
    const error = await failure(open(world, store));
    expect(error).toBeInstanceOf(McpStartError);
    expect(world.spy).toHaveLength(0);
    expect(store.read(key)?.tokens?.refreshToken).toBeDefined();
  });

  it("the guarded fetch keeps the bearer token and configured headers on the server origin", async () => {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const base = (url: string | URL, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), headers: new Headers(init?.headers) });
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    const make = (allowNetwork: boolean) => createMcpOAuthFetch({
      serverName: "remote", serverUrl: "https://mcp.example.com/mcp", headers: { "X-Team": "alpha" }, timeoutMs: 1_000, allowNetwork, base,
    }).fetch;

    await make(true)("https://mcp.example.com/mcp", { headers: { authorization: "Bearer secret" } });
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer secret");
    expect(calls[0]!.headers.get("x-team")).toBe("alpha");

    // Authorization server on another origin: header-free, and no bearer allowed.
    await make(true)("https://auth.example.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(calls[1]!.headers.get("x-team")).toBeNull();
    await expect(make(true)("https://auth.example.com/token", { headers: { authorization: "Bearer secret" } }))
      .rejects.toMatchObject({ code: "mcp_oauth_failed" });
    // Client authentication to the token endpoint is not an access token.
    await make(true)("https://auth.example.com/token", { headers: { authorization: "Basic abc" } });
    expect(calls).toHaveLength(3);

    // Consent covers the authorization server's host; without it nothing is sent.
    await expect(make(false)("https://auth.example.com/token")).rejects.toMatchObject({ code: "mcp_oauth_failed" });
    // https or loopback http only.
    await expect(make(true)("http://auth.example.com/token")).rejects.toMatchObject({ code: "mcp_oauth_failed" });
    await expect(make(true)("https://user:pw@auth.example.com/token")).rejects.toMatchObject({ code: "mcp_oauth_failed" });
    await make(true)("http://127.0.0.1:9/token");
    expect(calls).toHaveLength(4);
  });
});

describe("cancellation and SSE resumption with authentication", () => {
  it("cancels an authenticated call, tells the server with the same credentials, and keeps the server usable", async () => {
    const { world, store } = await setup();
    const source = await open(world, store);
    world.mcpMode = "hang";
    const controller = new AbortController();
    const pending = failure(call(source, controller.signal));
    for (let attempt = 0; attempt < 100 && !world.mcp.some((entry) => rpc(entry) === "tools/call"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    controller.abort();
    expect(await pending).toBeInstanceOf(ToolExecutionCancelledError);

    for (let attempt = 0; attempt < 100 && !world.mcp.some((entry) => rpc(entry) === "notifications/cancelled"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const cancelled = world.mcp.filter((entry) => rpc(entry) === "notifications/cancelled");
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.headers.authorization).toMatch(/^Bearer /);

    world.mcpMode = "normal";
    expect(await call(source)).toEqual({ content: [{ type: "text", text: "lookup:k1" }] });
  });

  it("resumes an interrupted authenticated stream with Last-Event-ID and the bearer token, without re-sending the call", async () => {
    const { world, store, key } = await setup();
    const source = await open(world, store);
    world.mcpMode = "sse-break";
    expect(await call(source)).toEqual({ content: [{ type: "text", text: "replayed" }] });

    const access = store.read(key)!.tokens!.accessToken;
    const resumes = world.mcp.filter((entry) => entry.method === "GET" && entry.headers["last-event-id"] !== undefined);
    expect(resumes).toHaveLength(1);
    expect(resumes[0]!.headers["last-event-id"]).toBe("evt-1");
    expect(resumes[0]!.headers.authorization).toBe(`Bearer ${access}`);
    expect(world.mcp.filter((entry) => rpc(entry) === "tools/call")).toHaveLength(1);
  });
});
