import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { McpOAuthError } from "../../src/adapters/mcp/oauth/oauth-errors.js";
import { McpOAuthStore, deriveMcpOAuthKey } from "../../src/adapters/mcp/oauth/oauth-store.js";
import { formatCliError } from "../../src/cli/output.js";
import type { CliIo } from "../../src/cli/run-cli.js";
import { FakeOAuthWorld } from "../fixtures/mcp-oauth-fakes.js";
import { expireAccessToken, loginThroughSdk } from "../fixtures/mcp-oauth-login.js";
import { runCli } from "../fixtures/isolated-cli.js";

const roots: string[] = [];
const worlds: FakeOAuthWorld[] = [];

afterEach(async () => {
  await Promise.all(worlds.splice(0).map((world) => world.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "nexora-mcp-oauth-cli-"));
  roots.push(directory);
  return directory;
}

function io(): { io: CliIo; stderr(): string; stdout(): string } {
  let out = "";
  let err = "";
  return {
    io: { stdout: { write(text: string) { out += text; return true; } }, stderr: { write(text: string) { err += text; return true; } } },
    stderr: () => err,
    stdout: () => out,
  };
}

interface Env {
  readonly world: FakeOAuthWorld;
  readonly homeDirectory: string;
  readonly store: McpOAuthStore;
  readonly key: string;
  readonly configuration: { readonly configuration: { readonly homeDirectory: string; readonly environment: Record<string, string | undefined> } };
}

async function setup(options: { login: boolean; auth?: Record<string, unknown> } = { login: true }): Promise<Env> {
  const world = await FakeOAuthWorld.start();
  worlds.push(world);
  const homeDirectory = path.join(root(), "home");
  mkdirSync(path.join(homeDirectory, ".nexora"), { recursive: true, mode: 0o700 });
  chmodSync(homeDirectory, 0o700);
  const store = new McpOAuthStore({ homeDirectory });
  if (options.login) await loginThroughSdk(world, store);
  writeFileSync(path.join(homeDirectory, ".nexora", "config.jsonc"), JSON.stringify({
    schemaVersion: 1,
    mcp: { servers: [{ name: "remote", url: world.mcpUrl, readOnly: true, timeoutMs: 5_000, auth: { type: "oauth", clientId: "nexora-cli", ...options.auth } }] },
  }), { mode: 0o600 });
  return {
    world, homeDirectory, store, key: deriveMcpOAuthKey("remote", world.mcpUrl),
    configuration: { configuration: { homeDirectory, environment: {} } },
  };
}

function execArgs(extra: readonly string[] = ["--allow-mcp-network"]): string[] {
  return ["exec", "--workspace", root(), "--state-dir", root(), "--provider", "openai", "--model", "fixture-model", "--allow-model-network", ...extra, "hello"];
}

function allFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...allFiles(full));
    else if (entry.isFile() && statSync(full).size < 8_000_000) found.push(full);
  }
  return found;
}

/** Every file under `directories` (except the credential store itself) must be free of the secrets. */
function expectNoSecrets(world: FakeOAuthWorld, texts: readonly string[], directories: readonly string[], skip: string): void {
  expect(world.secrets.size).toBeGreaterThan(0);
  for (const secret of world.secrets) {
    for (const text of texts) expect(text).not.toContain(secret);
    for (const directory of directories) {
      for (const file of allFiles(directory)) {
        if (file.startsWith(skip)) continue;
        expect(readFileSync(file).toString("latin1"), file).not.toContain(secret);
      }
    }
  }
}

describe("mcp status for OAuth servers", () => {
  it("reports none / needs-login / authenticated, shows clientId and scope, and never a token", async () => {
    const env = await setup({ login: false, auth: { scope: "read" } });
    const configPath = path.join(root(), "mcp.json");
    writeFileSync(configPath, JSON.stringify({
      schemaVersion: 1,
      servers: [
        { name: "remote", url: env.world.mcpUrl, auth: { type: "oauth", clientId: "nexora-cli", scope: "read" } },
        { name: "plain", url: "https://plain.example.com/mcp", headers: { "X-Team": "t" } },
        { name: "local", command: "node" },
      ],
    }));
    const status = async (): Promise<Array<Record<string, unknown>>> => {
      const capture = io();
      expect(await runCli(["mcp", "status", "--config", configPath], capture.io, "test", env.configuration)).toBe(0);
      expect(capture.stdout()).not.toContain(env.world.mcpUrl);
      return (JSON.parse(capture.stdout()) as { servers: Array<Record<string, unknown>> }).servers;
    };

    let servers = await status();
    expect(servers[0]).toMatchObject({ name: "remote", auth: "oauth", clientId: "nexora-cli", scope: "read", authStatus: "needs-login" });
    expect(servers.slice(1).map((server) => server["authStatus"])).toEqual(["none", "none"]);

    await loginThroughSdk(env.world, env.store);
    servers = await status();
    expect(servers[0]!["authStatus"]).toBe("authenticated");

    // An expired token that cannot be refreshed is back to needs-login.
    await env.store.update(env.key, (record) => {
      const { refreshToken: _dropped, ...tokens } = record!.tokens!;
      void _dropped;
      return { ...record!, tokens: { ...tokens, expiresAt: Date.now() - 60_000 } };
    });
    servers = await status();
    expect(servers[0]!["authStatus"]).toBe("needs-login");

    // No request is ever made by status, and no secret appears in its output.
    const requestsBefore = env.world.mcp.length + env.world.as.length;
    await status();
    expect(env.world.mcp.length + env.world.as.length).toBe(requestsBefore);
    const capture = io();
    await runCli(["mcp", "status", "--config", configPath], capture.io, "test", env.configuration);
    for (const secret of env.world.secrets) expect(capture.stdout()).not.toContain(secret);
  });

  it("an unsafe credential file reads as needs-login, not as an error or a leak", async () => {
    if (process.platform === "win32") return;
    const env = await setup({ login: true });
    chmodSync(path.join(env.store.directory, `${env.key}.json`), 0o644);
    const configPath = path.join(root(), "mcp.json");
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, servers: [{ name: "remote", url: env.world.mcpUrl, auth: { type: "oauth" } }] }));
    const capture = io();
    expect(await runCli(["mcp", "status", "--config", configPath], capture.io, "test", env.configuration)).toBe(0);
    expect((JSON.parse(capture.stdout()) as { servers: Array<Record<string, unknown>> }).servers[0]!["authStatus"]).toBe("needs-login");
  });
});

describe("OAuth MCP in exec", () => {
  it("fails with exit 1 and mcp_auth_required naming the login command when nobody has logged in", async () => {
    const env = await setup({ login: false });
    const capture = io();
    expect(await runCli(execArgs(), capture.io, "test", env.configuration)).toBe(1);
    expect(capture.stderr().trim()).toBe("mcp_auth_required: run nexora mcp login remote");
    expect(capture.stdout()).toBe("");
    // No browser, no prompt, no request of any kind.
    expect(env.world.mcp).toHaveLength(0);
    expect(env.world.as).toHaveLength(0);
  });

  it("an expired login whose refresh token was revoked reports mcp_auth_required and registers nothing", async () => {
    const env = await setup({ login: true });
    await expireAccessToken(env.store, env.key);
    env.world.revokeRefreshTokens();
    const registrations = env.world.registrations;
    const authorizeBefore = env.world.as.filter((entry) => entry.path === "/authorize").length;
    const capture = io();
    expect(await runCli(execArgs(), capture.io, "test", env.configuration)).toBe(1);
    expect(capture.stderr().trim()).toBe("mcp_auth_required: run nexora mcp login remote");
    expect(env.world.registrations).toBe(registrations);
    expect(env.world.as.filter((entry) => entry.path === "/authorize")).toHaveLength(authorizeBefore);
    for (const secret of env.world.secrets) expect(capture.stderr()).not.toContain(secret);
  });

  it("an OAuth server still needs --allow-mcp-network, and gets no request without it", async () => {
    const env = await setup({ login: true });
    const before = env.world.mcp.length + env.world.as.length;
    const capture = io();
    expect(await runCli(execArgs([]), capture.io, "test", env.configuration)).toBe(2);
    expect(capture.stderr()).toContain("mcp_network_not_allowed");
    expect(env.world.mcp.length + env.world.as.length).toBe(before);
  });

  it("an unsafe credential file is a fixed mcp_oauth_failed naming the store reason, never a path or content", async () => {
    if (process.platform === "win32") return;
    const env = await setup({ login: true });
    const file = path.join(env.store.directory, `${env.key}.json`);
    chmodSync(file, 0o644);
    const capture = io();
    expect(await runCli(execArgs(), capture.io, "test", env.configuration)).toBe(1);
    expect(capture.stderr().trim()).toBe("mcp_oauth_failed (mcp_oauth_store_insecure)");
    expect(capture.stderr()).not.toContain(env.homeDirectory);
    for (const secret of env.world.secrets) expect(capture.stderr()).not.toContain(secret);
  });

  it("keeps every secret out of stderr, logs, state, config read and the doctor bundle when the saved login is used", async () => {
    const env = await setup({ login: true });
    const state = root();
    const capture = io();
    const args = ["exec", "--workspace", root(), "--state-dir", state, "--provider", "openai", "--model", "fixture-model", "--allow-model-network", "--allow-mcp-network", "hello"];
    // The model request fails (no credential), which is fine: MCP has been opened and listed by then.
    await runCli(args, capture.io, "test", env.configuration);
    expect(env.world.mcpRequestsWithToken(env.store.read(env.key)!.tokens!.accessToken).length).toBeGreaterThan(0);

    const configRead = io();
    expect(await runCli(["config", "read", "--workspace", root()], configRead.io, "test", env.configuration)).toBe(0);
    const bundlePath = path.join(root(), "bundle.json");
    const doctor = io();
    await runCli(["doctor", "--state-dir", state, "--bundle", bundlePath], doctor.io, "test", env.configuration);

    expectNoSecrets(
      env.world,
      [capture.stdout(), capture.stderr(), configRead.stdout(), configRead.stderr(), doctor.stdout(), doctor.stderr(), readFileSync(bundlePath, "utf8")],
      [env.homeDirectory, state],
      env.store.directory,
    );
    // config read shows the shape (clientId is configuration) and nothing about tokens.
    const shown = JSON.parse(configRead.stdout()) as { mcp?: { servers: Array<Record<string, unknown>> } };
    expect(shown.mcp?.servers[0]).toMatchObject({ name: "remote", auth: "oauth", clientId: "nexora-cli" });
    expect(JSON.stringify(shown.mcp)).not.toMatch(/access|refresh|token|secret/i);
  }, 30_000);
});

describe("formatCliError allow-list for MCP OAuth codes", () => {
  it("prints the three fixed codes, naming the login command for mcp_auth_required", () => {
    expect(formatCliError(new McpOAuthError("mcp_auth_required", "remote"))).toBe("mcp_auth_required: run nexora mcp login remote");
    expect(formatCliError(new McpOAuthError("mcp_auth_required"))).toBe("mcp_auth_required: run nexora mcp login <server>");
    expect(formatCliError(new McpOAuthError("mcp_scope_insufficient", "remote"))).toBe("mcp_scope_insufficient");
    expect(formatCliError(new McpOAuthError("mcp_oauth_failed", "remote"))).toBe("mcp_oauth_failed");
  });

  it("finds the code through a cause chain and refuses to print anything else from it", () => {
    const wrapped = new Error("Tool failed", { cause: new McpOAuthError("mcp_oauth_failed", "remote") });
    expect(formatCliError(wrapped)).toBe("mcp_oauth_failed");
    // A look-alike carrying an attacker-controlled name or message is not echoed.
    const spoof = Object.assign(new Error("Bearer leaked-token"), { code: "mcp_auth_required", server: "x; rm -rf /" });
    expect(formatCliError(spoof)).toBe("mcp_auth_required: run nexora mcp login <server>");
    const other = Object.assign(new Error("Bearer leaked-token"), { code: "something_else" });
    expect(formatCliError(other)).not.toContain("leaked-token");
  });
});
