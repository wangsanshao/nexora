import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { McpOAuthStore, deriveMcpOAuthKey } from "../../src/adapters/mcp/oauth/oauth-store.js";
import { openMcpTools, type McpToolSource } from "../../src/adapters/mcp/stdio-mcp-tool-source.js";
import { parseMcpConfig } from "../../src/application/tools/mcp-config.js";
import type { CliIo, CliRunOptions } from "../../src/cli/run-cli.js";
import { FakeOAuthWorld } from "../fixtures/mcp-oauth-fakes.js";
import { loginThroughSdk } from "../fixtures/mcp-oauth-login.js";
import { runCli } from "../fixtures/isolated-cli.js";

/**
 * `nexora mcp login` / `logout` end to end through `runCli`, against the
 * loopback fake authorization server and fake protected MCP server. The test
 * plays the browser: it reads the authorization URL from stderr (where the
 * command prints it), follows it to the fake authorization endpoint and then
 * calls the command's loopback listener, exactly as a real browser would.
 *
 * What this cannot cover: a real browser, a real authorization server's
 * consent screen, and non-loopback network peers.
 */

const roots: string[] = [];
const worlds: FakeOAuthWorld[] = [];
const sources: McpToolSource[] = [];

afterEach(async () => {
  await Promise.all(sources.splice(0).map((source) => source.close().catch(() => undefined)));
  await Promise.all(worlds.splice(0).map((world) => world.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "nexora-mcp-login-"));
  roots.push(directory);
  return directory;
}

type Browser = (authorizationUrl: URL) => Promise<void>;

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The authorization URL the command printed, if it got that far. */
  readonly url: URL | undefined;
}

interface Env {
  readonly world: FakeOAuthWorld;
  readonly home: string;
  readonly store: McpOAuthStore;
  readonly key: string;
  readonly configuration: { readonly homeDirectory: string; readonly environment: Record<string, string> };
  /** An explicit MCP document naming `remote`. */
  readonly documentPath: string;
}

async function setup(options: { auth?: Record<string, unknown>; userConfig?: boolean; logLevel?: boolean } = {}): Promise<Env> {
  const world = await FakeOAuthWorld.start();
  worlds.push(world);
  const home = path.join(root(), "home");
  mkdirSync(path.join(home, ".nexora"), { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const server = { name: "remote", url: world.mcpUrl, readOnly: true, timeoutMs: 5_000, auth: { type: "oauth", ...options.auth } };
  if (options.userConfig === true) {
    writeFileSync(path.join(home, ".nexora", "config.jsonc"), JSON.stringify({ schemaVersion: 1, mcp: { servers: [server] } }), { mode: 0o600 });
  }
  const documentPath = path.join(root(), "mcp.json");
  writeFileSync(documentPath, JSON.stringify({ schemaVersion: 1, servers: [server] }));
  return {
    world, home, store: new McpOAuthStore({ homeDirectory: home }), key: deriveMcpOAuthKey("remote", world.mcpUrl),
    configuration: { homeDirectory: home, environment: options.logLevel === true ? { NEXORA_LOG_LEVEL: "debug" } : {} },
    documentPath,
  };
}

/** Runs the CLI; `browser` is started (not awaited) as soon as the command prints the authorization URL. */
async function run(env: Env, args: readonly string[], browser?: Browser, extra: CliRunOptions = {}): Promise<Run> {
  let stdout = "";
  let stderr = "";
  let url: URL | undefined;
  const io: CliIo = {
    stdout: { write(text: string) { stdout += text; return true; } },
    stderr: {
      write(text: string) {
        stderr += text;
        const match = /\n(https?:\/\/\S+)\n/.exec(text);
        if (match !== null && url === undefined) {
          url = new URL(match[1]!);
          if (browser !== undefined) void browser(url).catch(() => undefined);
        }
        return true;
      },
    },
  };
  // `mcp login` opens the browser by default now, so the tests inject a no-op
  // launcher (unless the test provides its own) to keep the suite hermetic: the
  // stderr-triggered `browser` above plays the real browser instead.
  const code = await runCli(args, io, "test", {
    ...extra,
    configuration: env.configuration,
    mcpLogin: { browser: () => undefined, ...(extra.mcpLogin ?? {}) },
  });
  return { code, stdout, stderr, url };
}

/** The browser of a user who approves: authorize, then follow the redirect to the callback. */
const approve = (rewrite: (params: URLSearchParams) => void = () => undefined): Browser => async (url) => {
  const authorized = await fetch(url, { redirect: "manual" });
  const target = new URL(authorized.headers.get("location")!);
  rewrite(target.searchParams);
  await fetch(target, { redirect: "manual" });
};

function loginArgs(env: Env, extra: readonly string[] = []): string[] {
  return ["mcp", "login", "remote", "--config", env.documentPath, "--allow-mcp-network", ...extra];
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port }, () => { socket.destroy(); resolve(true); });
    socket.on("error", () => resolve(false));
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function redirectPort(url: URL): number {
  return Number(new URL(url.searchParams.get("redirect_uri")!).port);
}

function files(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...files(full));
    else if (entry.isFile() && statSync(full).size < 8_000_000) found.push(full);
  }
  return found;
}

function statusOf(env: Env): Promise<string> {
  return run(env, ["mcp", "status", "--config", env.documentPath]).then((result) => {
    expect(result.code).toBe(0);
    return ((JSON.parse(result.stdout) as { servers: Array<Record<string, unknown>> }).servers[0]!["authStatus"]) as string;
  });
}

describe("mcp login", () => {
  it("logs in, status shows authenticated, the runtime uses the token, logout needs-login, runtime says mcp_auth_required", async () => {
    const env = await setup({ userConfig: true, logLevel: true });
    expect(await statusOf(env)).toBe("needs-login");

    // Server resolved from the user configuration (no --config).
    const result = await run(env, ["mcp", "login", "remote", "--allow-mcp-network"], approve());
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Open this URL in a browser to authorize remote:");
    expect(result.url?.origin).toBe(env.world.asOrigin);

    // stdout: exactly one JSON line, no secrets, no URL.
    expect(result.stdout.endsWith("\n")).toBe(true);
    const summary = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(summary).toMatchObject({ type: "mcp_login", server: "remote", authStatus: "authenticated", hasScope: true });
    expect(typeof summary["expiresAt"]).toBe("string");
    expect(result.stdout).not.toContain(env.world.mcpUrl);

    // Credentials: 0600 file in a 0700 directory, and the exchange used PKCE + resource + the listener's redirect URI.
    if (process.platform !== "win32") {
      expect(statSync(path.join(env.store.directory, `${env.key}.json`)).mode & 0o777).toBe(0o600);
      expect(statSync(env.store.directory).mode & 0o777).toBe(0o700);
    }
    const exchange = env.world.tokenRequests("authorization_code");
    expect(exchange).toHaveLength(1);
    expect(exchange[0]!.form.get("redirect_uri")).toBe(result.url!.searchParams.get("redirect_uri"));
    expect(exchange[0]!.form.get("resource")).toBe(env.world.mcpUrl);
    expect(result.url!.searchParams.get("code_challenge_method")).toBe("S256");

    // status -> authenticated
    expect(await statusOf(env)).toBe("authenticated");

    // The runtime needs nothing but the saved token.
    const config = parseMcpConfig({ schemaVersion: 1, servers: [{ name: "remote", url: env.world.mcpUrl, readOnly: true, timeoutMs: 5_000, auth: { type: "oauth" } }] });
    const source = await openMcpTools(config, { version: "test", startTimeoutMs: 5_000, allowMcpNetwork: true, oauthStore: env.store });
    sources.push(source);
    expect(await source.tools[0]!.execute({ key: "k1" }, { signal: new AbortController().signal })).toEqual({ content: [{ type: "text", text: "lookup:k1" }] });
    await source.close();
    expect(env.world.mcpRequestsWithToken(env.store.read(env.key)!.tokens!.accessToken).length).toBeGreaterThan(0);

    // logout -> needs-login -> runtime refuses with the fixed code and sends nothing.
    const asBefore = env.world.as.length;
    const mcpBefore = env.world.mcp.length;
    const out = await run(env, ["mcp", "logout", "remote", "--config", env.documentPath]);
    expect(out.code).toBe(0);
    expect(out.stderr).toBe("");
    expect(JSON.parse(out.stdout)).toMatchObject({ type: "mcp_logout", server: "remote", authStatus: "needs-login", removedLocalCredentials: true, remoteRevocation: false });
    expect(env.world.as).toHaveLength(asBefore);
    expect(env.world.mcp).toHaveLength(mcpBefore);
    expect(await statusOf(env)).toBe("needs-login");

    const exec = await run(env, ["exec", "--workspace", root(), "--state-dir", root(), "--provider", "openai", "--model", "fixture-model", "--allow-model-network", "--allow-mcp-network", "hello"], undefined, {});
    expect(exec.code).toBe(1);
    expect(exec.stderr.trim()).toBe("mcp_auth_required: run nexora mcp login remote");
    expect(env.world.mcp).toHaveLength(mcpBefore);

    // Nothing secret anywhere outside the credential store: stdout, stderr, debug logs, config.
    const state = result.url!.searchParams.get("state")!;
    expect(env.world.secrets.size).toBeGreaterThan(0);
    const everything = [...files(env.home)].filter((file) => !file.startsWith(env.store.directory));
    expect(everything.some((file) => file.includes(`${path.sep}logs${path.sep}`))).toBe(true);
    for (const secret of [...env.world.secrets, state]) {
      for (const text of [result.stdout, out.stdout, out.stderr, exec.stdout, exec.stderr]) expect(text).not.toContain(secret);
      for (const file of everything) expect(readFileSync(file).toString("latin1"), file).not.toContain(secret);
    }
    // `state` is only ever in the one authorization URL line the user has to open.
    expect(result.stderr.split(state)).toHaveLength(2);
    expect(result.stderr.replace(result.url!.href, "")).not.toContain(state);
  }, 30_000);

  it("a login is a re-authorization: it replaces the saved credentials", async () => {
    const env = await setup();
    await loginThroughSdk(env.world, env.store, { redirectUrl: "http://127.0.0.1:41001/callback" });
    const first = env.store.read(env.key)!.tokens!.accessToken;
    const result = await run(env, loginArgs(env), approve());
    expect(result.code).toBe(0);
    expect(env.store.read(env.key)!.tokens!.accessToken).not.toBe(first);
    expect(env.world.tokenRequests("authorization_code")).toHaveLength(2);
  });

  it("other paths, methods and a missing state get a bare 404 and do not end the login", async () => {
    const env = await setup();
    const browser: Browser = async (url) => {
      const port = redirectPort(url);
      const probes = await Promise.all([
        fetch(`http://127.0.0.1:${port}/`), fetch(`http://127.0.0.1:${port}/callback`),
        fetch(`http://127.0.0.1:${port}/callback?code=x`), fetch(`http://127.0.0.1:${port}/callback?state=x`, { method: "POST" }),
      ]);
      expect(probes.map((probe) => probe.status)).toEqual([404, 404, 404, 404]);
      await approve()(url);
    };
    expect((await run(env, loginArgs(env), browser)).code).toBe(0);
  });

  it("a callback with the wrong state does not fail the login: it waits and ends by timeout, saving nothing", async () => {
    const env = await setup();
    const result = await run(env, loginArgs(env), approve((params) => params.set("state", "not-the-state")), { mcpLogin: { timeoutMs: 400 } });
    expect(result.code).toBe(1);
    expect(result.stderr.trimEnd().split("\n").at(-1)).toBe("mcp_oauth_failed (mcp_login_timeout)");
    expect(env.world.tokenRequests()).toHaveLength(0);
    expect(env.store.read(env.key)).toBeUndefined();
    expect(result.stdout).toBe("");
    expect(await statusOf(env)).toBe("needs-login");
  });

  it("a wrong state followed by the real callback still completes the login", async () => {
    const env = await setup();
    const browser: Browser = async (url) => {
      const port = redirectPort(url);
      const wrong = await fetch(`http://127.0.0.1:${port}/callback?state=intruder&code=stolen`);
      expect(wrong.status).toBe(404);
      await approve()(url);
    };
    const result = await run(env, loginArgs(env), browser);
    expect(result.code).toBe(0);
    expect(env.world.tokenRequests("authorization_code")).toHaveLength(1);
    expect(await statusOf(env)).toBe("authenticated");
  });

  it("a flood of wrong states leaks nothing and does not stop the real callback", async () => {
    const env = await setup();
    const reference: { body?: string } = {};
    const browser: Browser = async (url) => {
      const port = redirectPort(url);
      reference.body = await (await fetch(`http://127.0.0.1:${port}/nope`)).text();
      const answers: Array<{ status: number; body: string }> = [];
      for (let batch = 0; batch < 5; batch += 1) {
        answers.push(...await Promise.all(Array.from({ length: 20 }, (_, index) =>
          fetch(`http://127.0.0.1:${port}/callback?state=FLOOD-STATE-${batch}-${index}&code=FLOOD-CODE-${index}&error=FLOOD-ERR`)
            .then(async (answer) => ({ status: answer.status, body: await answer.text() })))));
      }
      for (const answer of answers) expect(answer).toEqual({ status: 404, body: reference.body });
      await approve()(url);
    };
    const result = await run(env, loginArgs(env), browser);
    expect(result.code).toBe(0);
    expect(reference.body).toBe("Not found\n");
    for (const text of [result.stdout, result.stderr]) expect(text).not.toMatch(/FLOOD/);
    for (const file of files(env.home)) expect(readFileSync(file, "utf8")).not.toMatch(/FLOOD/);
    expect(env.world.tokenRequests("authorization_code")).toHaveLength(1);
  });

  it("rejects a callback without a code", async () => {
    const env = await setup();
    const result = await run(env, loginArgs(env), approve((params) => params.delete("code")));
    expect(result.code).toBe(1);
    expect(env.world.tokenRequests()).toHaveLength(0);
  });

  it("maps access_denied to a fixed code and never echoes error_description", async () => {
    const env = await setup();
    const browser: Browser = async (url) => {
      const port = redirectPort(url);
      const params = new URLSearchParams({ error: "access_denied", error_description: "DESCRIPTION-SECRET", state: url.searchParams.get("state")! });
      const answer = await fetch(`http://127.0.0.1:${port}/callback?${params}`);
      expect(await answer.text()).not.toContain("DESCRIPTION-SECRET");
    };
    const result = await run(env, loginArgs(env), browser);
    expect(result.code).toBe(1);
    expect(result.stderr.trimEnd().split("\n").at(-1)).toBe("mcp_oauth_failed (mcp_login_denied)");
    expect(result.stderr).not.toContain("DESCRIPTION-SECRET");
    expect(env.world.tokenRequests()).toHaveLength(0);
    expect(env.store.read(env.key)).toBeUndefined();
  });

  it("a failed or denied login leaves a previous login exactly as it was", async () => {
    const env = await setup();
    await loginThroughSdk(env.world, env.store, { redirectUrl: "http://127.0.0.1:41001/callback" });
    const before = env.store.read(env.key)!;
    const result = await run(env, loginArgs(env), approve((params) => params.set("state", "wrong")), { mcpLogin: { timeoutMs: 400 } });
    expect(result.code).toBe(1);
    const after = env.store.read(env.key)!;
    expect(after.tokens).toEqual(before.tokens);
    expect(after.clientInformation).toEqual(before.clientInformation);
    expect(await statusOf(env)).toBe("authenticated");
  });

  it("times out as a whole, closes the listener and saves nothing", async () => {
    const env = await setup();
    let port = 0;
    const result = await run(env, loginArgs(env), async (url) => { port = redirectPort(url); }, { mcpLogin: { timeoutMs: 250 } });
    expect(result.code).toBe(1);
    expect(result.stderr.trimEnd().split("\n").at(-1)).toBe("mcp_oauth_failed (mcp_login_timeout)");
    expect(await canConnect(port)).toBe(false);
    expect(env.store.read(env.key)).toBeUndefined();
    expect(result.stdout).toBe("");
  });

  it("fails fast on a busy --callback-port, before any request", async () => {
    const env = await setup();
    const holder = createServer();
    const port = await new Promise<number>((resolve) => holder.listen(0, "127.0.0.1", () => resolve((holder.address() as { port: number }).port)));
    try {
      const result = await run(env, loginArgs(env, ["--callback-port", String(port)]));
      expect(result.code).toBe(1);
      expect(result.stderr.trim()).toBe("mcp_oauth_failed (mcp_login_port_in_use)");
      expect(env.world.mcp).toHaveLength(0);
      expect(env.world.as).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });

  it("--callback-port wins over auth.callbackPort, and the configured port is used when no flag is given", async () => {
    const configured = await freePort();
    const flagged = await freePort();
    const env = await setup({ auth: { callbackPort: configured } });

    const withFlag = await run(env, loginArgs(env, ["--callback-port", String(flagged)]), approve());
    expect(withFlag.code).toBe(0);
    expect(redirectPort(withFlag.url!)).toBe(flagged);
    expect(withFlag.url!.searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${flagged}/callback`);

    const fromConfig = await run(env, loginArgs(env), approve());
    expect(fromConfig.code).toBe(0);
    expect(redirectPort(fromConfig.url!)).toBe(configured);
  });

  it("rejects an unusable --callback-port as a usage error", async () => {
    const env = await setup();
    for (const value of ["80", "1023", "65536", "abc", "-1", "8080.5", "0"]) {
      const result = await run(env, loginArgs(env, ["--callback-port", value]));
      expect(result.code, value).toBe(2);
      expect(result.stderr.trim(), value).toBe("mcp_login_invalid_arguments");
    }
    expect(env.world.mcp).toHaveLength(0);
  });

  it("without --allow-mcp-network exits 2 and sends no request, binds no port", async () => {
    const env = await setup();
    const result = await run(env, ["mcp", "login", "remote", "--config", env.documentPath]);
    expect(result.code).toBe(2);
    expect(result.stderr.trim()).toBe("mcp_network_not_allowed");
    expect(result.stdout).toBe("");
    expect(env.world.mcp).toHaveLength(0);
    expect(env.world.as).toHaveLength(0);
  });

  it("accepts network consent persisted in the user config, like the other surfaces", async () => {
    const env = await setup();
    writeFileSync(path.join(env.home, ".nexora", "config.jsonc"), JSON.stringify({ schemaVersion: 1, allowMcpNetwork: true }), { mode: 0o600 });
    const result = await run(env, ["mcp", "login", "remote", "--config", env.documentPath], approve());
    expect(result.code).toBe(0);
  });

  it("an explicit --config with --allow-mcp-network does not depend on the user config being readable", async () => {
    const env = await setup();
    writeFileSync(path.join(env.home, ".nexora", "config.jsonc"), "{ not json", { mode: 0o600 });
    const result = await run(env, loginArgs(env), approve());
    expect(result.code).toBe(0);
  });

  it("only an HTTP server with auth.type oauth can be logged in; each other case has its own fixed code and exit 2", async () => {
    const env = await setup({ userConfig: true });
    const documentPath = path.join(root(), "other.json");
    writeFileSync(documentPath, JSON.stringify({
      schemaVersion: 1,
      servers: [
        { name: "local", command: "node" },
        { name: "plain", url: env.world.mcpUrl, headers: { "X-Team": "t" } },
      ],
    }));
    const cases: Array<[string, string]> = [["local", "mcp_server_not_http"], ["plain", "mcp_server_not_oauth"], ["missing", "mcp_server_not_found"]];
    for (const [name, code] of cases) {
      for (const command of ["login", "logout"]) {
        const args = ["mcp", command, name, "--config", documentPath, ...(command === "login" ? ["--allow-mcp-network"] : [])];
        const result = await run(env, args);
        expect(result.code, `${command} ${name}`).toBe(2);
        expect(result.stderr.trim(), `${command} ${name}`).toBe(code);
        expect(result.stdout).toBe("");
      }
    }
    expect(env.world.mcp).toHaveLength(0);

    // --config replaces the user layer: `remote` exists there but not in this document.
    const replaced = await run(env, ["mcp", "login", "remote", "--config", documentPath, "--allow-mcp-network"]);
    expect(replaced.stderr.trim()).toBe("mcp_server_not_found");
    // And without --config the user layer is used.
    const layered = await run(env, ["mcp", "logout", "remote"]);
    expect(layered.code).toBe(0);
  });

  it("rejects malformed arguments, a bad server name and an unreadable document", async () => {
    const env = await setup();
    const cases: Array<[string[], string]> = [
      [["mcp", "login", "--allow-mcp-network"], "mcp_login_invalid_arguments"],
      [["mcp", "login", "Remote", "--allow-mcp-network"], "mcp_login_invalid_arguments"],
      [["mcp", "login", "a", "b", "--allow-mcp-network"], "mcp_login_invalid_arguments"],
      [["mcp", "login", "remote", "--allow-mcp-network", "--allow-mcp-network"], "mcp_login_invalid_arguments"],
      [["mcp", "login", "remote", "--bogus", "--allow-mcp-network"], "mcp_login_invalid_arguments"],
      [["mcp", "login", "remote", "--config", "--allow-mcp-network"], "mcp_login_invalid_arguments"],
      [["mcp", "login", "remote", "--config", "/nonexistent/mcp.json", "--allow-mcp-network"], "mcp_config_unreadable"],
      [["mcp", "logout"], "mcp_logout_invalid_arguments"],
      [["mcp", "logout", "remote", "--open"], "mcp_logout_invalid_arguments"],
      [["mcp", "logout", "remote", "--callback-port", "4000"], "mcp_logout_invalid_arguments"],
      [["mcp", "logout", "remote", "--allow-mcp-network"], "mcp_logout_invalid_arguments"],
    ];
    for (const [args, code] of cases) {
      const result = await run(env, args);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.stderr.trim(), args.join(" ")).toBe(code);
    }
    expect(env.world.mcp).toHaveLength(0);
  });

  it("Ctrl-C cancels cleanly: exit 130, listener closed, no half-written credentials", async () => {
    const env = await setup();
    const signals = new EventEmitter();
    let port = 0;
    const result = await run(env, loginArgs(env), async (url) => { port = redirectPort(url); signals.emit("SIGINT"); }, { signals });
    expect(result.code).toBe(130);
    expect(result.stdout).toBe("");
    expect(await canConnect(port)).toBe(false);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    // Nothing left behind: no credential, temp or lock file.
    expect(readdirSync(env.store.directory)).toEqual([]);
    expect(env.world.tokenRequests()).toHaveLength(0);
    expect(await statusOf(env)).toBe("needs-login");
  });

  it("Ctrl-C during a re-login keeps the previous login", async () => {
    const env = await setup();
    await loginThroughSdk(env.world, env.store, { redirectUrl: "http://127.0.0.1:41001/callback" });
    const before = env.store.read(env.key)!.tokens;
    const signals = new EventEmitter();
    const result = await run(env, loginArgs(env), async () => { signals.emit("SIGINT"); }, { signals });
    expect(result.code).toBe(130);
    expect(env.store.read(env.key)!.tokens).toEqual(before);
    expect(readdirSync(env.store.directory).filter((name) => !name.endsWith(".json"))).toEqual([]);
  });

  it("opens the browser by default; --no-open prints only; --open still works; a failing launcher is not fatal", async () => {
    const env = await setup();
    const opened: string[] = [];
    const launcher = (url: string): void => { opened.push(url); };

    // Default: the browser is launched with the URL as one value; the URL is still printed, on stderr only.
    const byDefault = await run(env, loginArgs(env), approve(), { mcpLogin: { browser: launcher } });
    expect(byDefault.code).toBe(0);
    expect(opened).toEqual([byDefault.url!.href]);
    expect(byDefault.stderr).toContain(byDefault.url!.href);
    expect(byDefault.stdout).not.toContain(byDefault.url!.href);

    // --no-open opts out: the launcher is never called, the URL is still the fallback.
    opened.length = 0;
    const noOpen = await run(env, loginArgs(env, ["--no-open"]), approve(), { mcpLogin: { browser: launcher } });
    expect(noOpen.code).toBe(0);
    expect(opened).toEqual([]);
    expect(noOpen.stderr).toContain(noOpen.url!.href);
    expect(noOpen.stdout).not.toContain(noOpen.url!.href);

    // --open stays accepted and behaves like the new default.
    opened.length = 0;
    const explicit = await run(env, loginArgs(env, ["--open"]), approve(), { mcpLogin: { browser: launcher } });
    expect(explicit.code).toBe(0);
    expect(opened).toEqual([explicit.url!.href]);

    // A failing launcher is not fatal: the URL above is the fallback.
    const failing = await run(env, loginArgs(env), approve(), { mcpLogin: { browser: () => { throw new Error("no browser"); } } });
    expect(failing.code).toBe(0);
    expect(failing.stderr).toContain(failing.url!.href);
  });

  describe("dynamic client registration and the callback port", () => {
    it("with a random port, registers exactly the redirect URI of this login and the whole flow uses that one port", async () => {
      const env = await setup();
      const result = await run(env, loginArgs(env), approve());
      expect(result.code).toBe(0);
      const registration = JSON.parse(env.world.as.find((entry) => entry.path === "/register")!.body) as { redirect_uris: string[] };
      const redirect = result.url!.searchParams.get("redirect_uri")!;
      expect(registration.redirect_uris).toEqual([redirect]);
      expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      expect(env.world.tokenRequests("authorization_code")[0]!.form.get("redirect_uri")).toBe(redirect);
      // The authorization server refuses an unregistered redirect URI, so a success proves the match.
      expect(env.world.registeredRedirects.get("dcr-client-1")).toEqual([redirect]);
    });

    it("with a fixed port, registers that port and reuses the registration for the next login on it", async () => {
      const port = await freePort();
      const env = await setup({ auth: { callbackPort: port } });
      const first = await run(env, loginArgs(env), approve());
      const second = await run(env, loginArgs(env), approve());
      expect([first.code, second.code]).toEqual([0, 0]);
      expect(env.world.registrations).toBe(1);
      expect(env.world.registeredRedirects.get("dcr-client-1")).toEqual([`http://127.0.0.1:${port}/callback`]);
    });

    it("a saved registration made for another port is not reused: it registers again and succeeds", async () => {
      const portA = await freePort();
      const portB = await freePort();
      const env = await setup();
      const first = await run(env, loginArgs(env, ["--callback-port", String(portA)]), approve());
      const second = await run(env, loginArgs(env, ["--callback-port", String(portB)]), approve());
      expect([first.code, second.code]).toEqual([0, 0]);
      expect(env.world.registrations).toBe(2);
      expect(second.url!.searchParams.get("client_id")).toBe("dcr-client-2");
      expect(env.world.registeredRedirects.get("dcr-client-2")).toEqual([`http://127.0.0.1:${portB}/callback`]);
      expect(env.store.read(env.key)!.clientInformation?.client_id).toBe("dcr-client-2");
    });

    it("a configured clientId is used as is and nothing is registered", async () => {
      const env = await setup({ auth: { clientId: "nexora-preregistered" } });
      const result = await run(env, loginArgs(env), approve());
      expect(result.code).toBe(0);
      expect(env.world.registrations).toBe(0);
      expect(result.url!.searchParams.get("client_id")).toBe("nexora-preregistered");
    });
  });

  it("keeps every secret out of stdout, stderr and logs when the login fails", async () => {
    const env = await setup({ logLevel: true });
    const result = await run(env, loginArgs(env), approve((params) => params.set("state", "wrong")), { mcpLogin: { timeoutMs: 400 } });
    expect(result.code).toBe(1);
    const state = result.url!.searchParams.get("state")!;
    for (const text of [result.stdout, result.stderr.replace(result.url!.href, "")]) expect(text).not.toContain(state);
    for (const file of files(env.home).filter((candidate) => !candidate.startsWith(env.store.directory))) {
      expect(readFileSync(file).toString("latin1"), file).not.toContain(state);
    }
  });
});

describe("mcp logout", () => {
  it("clears local credentials, is idempotent, makes no request and says nothing was revoked", async () => {
    const env = await setup();
    await loginThroughSdk(env.world, env.store, { redirectUrl: "http://127.0.0.1:41001/callback" });
    const secrets = [...env.world.secrets];
    const mcpBefore = env.world.mcp.length;
    const asBefore = env.world.as.length;

    const first = await run(env, ["mcp", "logout", "remote", "--config", env.documentPath]);
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ removedLocalCredentials: true, remoteRevocation: false });
    expect(JSON.parse(first.stdout).note).toMatch(/only local credentials/i);
    expect(env.store.read(env.key)).toBeUndefined();

    const second = await run(env, ["mcp", "logout", "remote", "--config", env.documentPath]);
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({ removedLocalCredentials: false });

    expect(env.world.mcp).toHaveLength(mcpBefore);
    expect(env.world.as).toHaveLength(asBefore);
    for (const secret of secrets) for (const text of [first.stdout, first.stderr, second.stdout, second.stderr]) expect(text).not.toContain(secret);
  });

  it("works even when the credential file has unsafe permissions", async () => {
    if (process.platform === "win32") return;
    const env = await setup();
    await loginThroughSdk(env.world, env.store, { redirectUrl: "http://127.0.0.1:41001/callback" });
    chmodSync(path.join(env.store.directory, `${env.key}.json`), 0o644);
    const result = await run(env, ["mcp", "logout", "remote", "--config", env.documentPath]);
    expect(result.code).toBe(0);
    expect(env.store.read(env.key)).toBeUndefined();
  });

  it("only removes the named server's credentials", async () => {
    const env = await setup();
    await loginThroughSdk(env.world, env.store, { serverName: "other", redirectUrl: "http://127.0.0.1:41001/callback" });
    const result = await run(env, ["mcp", "logout", "remote", "--config", env.documentPath]);
    expect(result.code).toBe(0);
    expect(env.store.read(deriveMcpOAuthKey("other", env.world.mcpUrl))?.tokens).toBeDefined();
  });
});
