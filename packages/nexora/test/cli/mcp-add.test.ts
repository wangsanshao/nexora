import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { parseJsonc } from "../../src/adapters/config/jsonc.js";
import { parseConfigDocument } from "../../src/application/config/schema.js";
import type { CliIo } from "../../src/cli/run-cli.js";
import { FakeOAuthWorld } from "../fixtures/mcp-oauth-fakes.js";
import { runCli } from "../fixtures/isolated-cli.js";

const roots: string[] = [];
const servers: Server[] = [];
const worlds: FakeOAuthWorld[] = [];

afterEach(async () => {
  await Promise.all(worlds.splice(0).map((world) => world.close()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Home {
  readonly configuration: { readonly homeDirectory: string; readonly environment: Record<string, string | undefined> };
  readonly configPath: string;
}

function home(): Home {
  const directory = mkdtempSync(path.join(tmpdir(), "nexora-mcp-add-"));
  roots.push(directory);
  const homeDirectory = path.join(directory, "home");
  mkdirSync(path.join(homeDirectory, ".nexora"), { recursive: true, mode: 0o700 });
  chmodSync(homeDirectory, 0o700);
  return { configuration: { homeDirectory, environment: {} }, configPath: path.join(homeDirectory, ".nexora", "config.jsonc") };
}

function io(): { io: CliIo; stdout(): string; stderr(): string } {
  let out = "";
  let err = "";
  return {
    io: { stdout: { write(text: string) { out += text; return true; } }, stderr: { write(text: string) { err += text; return true; } } },
    stdout: () => out,
    stderr: () => err,
  };
}

/** A server that answers 404 to everything: reachable, but no OAuth metadata. */
async function startPlainServer(): Promise<string> {
  const server = createServer((_request, response) => { response.writeHead(404).end(); });
  servers.push(server);
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
  return `http://127.0.0.1:${port}/mcp`;
}

function readConfig(home: Home): ReturnType<typeof parseConfigDocument> {
  return parseConfigDocument(parseJsonc(readFileSync(home.configPath, "utf8")));
}

describe("mcp add", () => {
  it("adds an HTTP server without OAuth and prints the consent reminder", async () => {
    const url = await startPlainServer();
    const capture = io();
    const h = home();
    expect(await runCli(["mcp", "add", "remote", url], capture.io, "test", h)).toBe(0);

    const summary = JSON.parse(capture.stdout()) as Record<string, unknown>;
    expect(summary).toMatchObject({ type: "mcp_add", server: "remote", kind: "http", auth: "none", replaced: false });
    expect(capture.stderr()).toContain("--allow-mcp-network");

    const document = readConfig(h);
    expect(document.mcp?.servers).toHaveLength(1);
    expect(document.mcp?.servers[0]).toMatchObject({ name: "remote", kind: "http" });
    expect((document.mcp?.servers[0] as { auth?: unknown }).auth).toBeUndefined();
  });

  it("adds an HTTP server with OAuth and records auth.type oauth", async () => {
    const world = await FakeOAuthWorld.start();
    worlds.push(world);
    const capture = io();
    const h = home();
    expect(await runCli(["mcp", "add", "remote", world.mcpUrl], capture.io, "test", h)).toBe(0);

    const summary = JSON.parse(capture.stdout()) as Record<string, unknown>;
    expect(summary).toMatchObject({ type: "mcp_add", server: "remote", kind: "http", auth: "oauth" });
    expect(capture.stderr()).toContain(`nexora mcp login remote --allow-mcp-network`);

    const document = readConfig(h);
    expect(document.mcp?.servers[0]).toMatchObject({ name: "remote", kind: "http", auth: { type: "oauth" } });
  });

  it("adds a stdio server with --command and args", async () => {
    const capture = io();
    const h = home();
    expect(await runCli(["mcp", "add", "local", "--command", "npx", "-y", "@scope/tool"], capture.io, "test", h)).toBe(0);

    const summary = JSON.parse(capture.stdout()) as Record<string, unknown>;
    expect(summary).toMatchObject({ type: "mcp_add", server: "local", kind: "stdio" });
    expect(capture.stderr()).toBe("");

    const document = readConfig(h);
    expect(document.mcp?.servers[0]).toMatchObject({ name: "local", kind: "stdio", command: "npx", args: ["-y", "@scope/tool"] });
  });

  it("rejects an invalid name, url and argument shape with fixed codes", async () => {
    const h = home();
    const cases: Array<[string[], string]> = [
      [["mcp", "add", "Bad-Name", "https://x.example.com/mcp"], "mcp_add_invalid_name"],
      [["mcp", "add", "ok", "http://remote.example.com/mcp"], "mcp_add_invalid_url"],
      [["mcp", "add", "ok", "ftp://x.example.com/mcp"], "mcp_add_invalid_url"],
      [["mcp", "add"], "mcp_add_invalid_arguments"],
      [["mcp", "add", "ok"], "mcp_add_invalid_arguments"],
      [["mcp", "add", "ok", "https://a.example.com/mcp", "extra"], "mcp_add_invalid_arguments"],
      [["mcp", "add", "ok", "--command"], "mcp_add_invalid_arguments"],
      [["mcp", "add", "ok", "--command", ""], "mcp_add_invalid_command"],
    ];
    for (const [args, code] of cases) {
      const capture = io();
      expect(await runCli(args, capture.io, "test", h), args.join(" ")).toBe(2);
      expect(capture.stderr().trim(), args.join(" ")).toBe(code);
    }
    // Every rejection happened before the write, so no config was created.
    expect(existsSync(h.configPath)).toBe(false);
  });

  it("creates the config when none exists and leaves other fields and comments untouched", async () => {
    const h = home();
    writeFileSync(h.configPath, `{
  // keep this comment
  "schemaVersion": 1,
  "allowMcpNetwork": true,
  "mcp": { "servers": [ { "name": "keep", "command": "node" } ] }
}`, { mode: 0o600 });

    expect(await runCli(["mcp", "add", "added", "--command", "python", "tool.py"], io().io, "test", h)).toBe(0);

    const text = readFileSync(h.configPath, "utf8");
    expect(text).toContain("// keep this comment");
    expect(text).toContain('"allowMcpNetwork": true');
    expect(text).toContain('{ "name": "keep", "command": "node" }');
    expect(readConfig(h).mcp?.servers.map((server) => server.name)).toEqual(["keep", "added"]);
  });

  it("overwrites an existing server of the same name", async () => {
    const h = home();
    writeFileSync(h.configPath, JSON.stringify({ schemaVersion: 1, mcp: { servers: [{ name: "dup", command: "old" }] } }), { mode: 0o600 });

    const capture = io();
    expect(await runCli(["mcp", "add", "dup", "--command", "new"], capture.io, "test", h)).toBe(0);
    expect((JSON.parse(capture.stdout()) as Record<string, unknown>)["replaced"]).toBe(true);

    const document = readConfig(h);
    expect(document.mcp?.servers).toHaveLength(1);
    expect(document.mcp?.servers[0]).toMatchObject({ name: "dup", command: "new" });
  });

  it("writes the config file with 0600 permissions", async () => {
    if (process.platform === "win32") return;
    const h = home();
    expect(await runCli(["mcp", "add", "local", "--command", "node"], io().io, "test", h)).toBe(0);
    expect(statSync(h.configPath).mode & 0o777).toBe(0o600);
  });

  it("a failed write exits 1 and leaves the original file intact", async () => {
    if (process.platform === "win32") return;
    const h = home();
    const original = JSON.stringify({ schemaVersion: 1, allowMcpNetwork: true, mcp: { servers: [{ name: "keep", command: "node" }] } });
    writeFileSync(h.configPath, original, { mode: 0o600 });
    const directory = path.join(h.configuration.homeDirectory, ".nexora");
    chmodSync(directory, 0o500);
    try {
      const capture = io();
      expect(await runCli(["mcp", "add", "other", "http://127.0.0.1:9/mcp"], capture.io, "test", h)).toBe(1);
      expect(capture.stderr().trim()).toBe("mcp_config_write_failed");
    } finally {
      chmodSync(directory, 0o700);
    }
    expect(readFileSync(h.configPath, "utf8")).toBe(original);
  });
});
