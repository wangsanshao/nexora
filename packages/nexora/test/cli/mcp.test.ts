import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { CliIo } from "../../src/cli/run-cli.js";
import { runCli } from "../fixtures/isolated-cli.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "nexora-mcp-cli-"));
  roots.push(directory);
  return directory;
}

function io(): { io: CliIo; stderr(): string; stdout(): string } {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: { write(text: string) { out += text; return true; } },
      stderr: { write(text: string) { err += text; return true; } },
    },
    stderr: () => err,
    stdout: () => out,
  };
}

function openaiArgs(workspace: string, state: string, config: string): string[] {
  return [
    "exec",
    "--workspace", workspace,
    "--state-dir", state,
    "--provider", "openai",
    "--model", "fixture-model",
    "--allow-model-network",
    "--mcp-config", config,
    "hello",
  ];
}

describe("MCP CLI wiring", () => {
  it("rejects MCP servers in the offline fake mode", async () => {
    const capture = io();
    expect(await runCli(["exec", "--fake", "--mcp-config", path.join(root(), "mcp.json"), "hello"], capture.io, "test")).toBe(2);
    expect(capture.stderr()).toContain("Fake exec does not accept MCP servers");
  });

  it("rejects MCP servers on the scripted provider before spawning anything", async () => {
    const capture = io();
    const config = path.join(root(), "mcp.json");
    writeFileSync(config, JSON.stringify({ schemaVersion: 1, servers: [{ name: "s", command: "node" }] }));
    // An isolated HOME keeps the developer's own config from deciding the
    // provider for this test.
    expect(await runCli([
      "exec", "--workspace", root(), "--state-dir", root(), "--mcp-config", config, "hello",
    ], capture.io, "test", { configuration: { homeDirectory: root(), environment: {} } })).toBe(2);
    expect(capture.stderr()).toContain("MCP servers require --provider openai");
  });

  it("maps an unreadable configuration to a fixed usage error", async () => {
    const capture = io();
    expect(await runCli(openaiArgs(root(), root(), path.join(root(), "missing.json")), capture.io, "test")).toBe(2);
    expect(capture.stderr()).toContain("mcp_config_unreadable");
    expect(capture.stdout()).toBe("");
  });

  it("requires explicit network consent for HTTP MCP servers", async () => {
    const capture = io();
    const config = path.join(root(), "mcp.json");
    writeFileSync(config, JSON.stringify({
      schemaVersion: 1,
      servers: [{ name: "remote", url: "http://127.0.0.1:9/mcp", readOnly: true }],
    }));

    expect(await runCli(openaiArgs(root(), root(), config), capture.io, "test")).toBe(2);
    expect(capture.stderr()).toContain("mcp_network_not_allowed");
    expect(capture.stdout()).toBe("");
  });

  it("maps a server that cannot start to a fixed runtime error", async () => {
    const capture = io();
    const config = path.join(root(), "mcp.json");
    writeFileSync(config, JSON.stringify({
      schemaVersion: 1,
      servers: [{ name: "missing", command: "nexora-mcp-fixture-does-not-exist", timeoutMs: 2_000 }],
    }));
    expect(await runCli(openaiArgs(root(), root(), config), capture.io, "test")).toBe(1);
    expect(capture.stderr()).toContain("mcp_tools_unavailable");
    expect(capture.stderr()).not.toContain("nexora-mcp-fixture-does-not-exist");
  }, 20_000);
});

type Configuration = { readonly configuration: { readonly homeDirectory: string; readonly environment: Record<string, string | undefined> } };

function home(): Configuration {
  const directory = root();
  const homeDirectory = path.join(directory, "home");
  mkdirSync(homeDirectory, { mode: 0o700 });
  mkdirSync(path.join(homeDirectory, ".nexora"), { mode: 0o700 });
  return { configuration: { homeDirectory, environment: {} } };
}

function writeUserConfig(configuration: Configuration, patch: object): void {
  writeFileSync(
    path.join(configuration.configuration.homeDirectory, ".nexora", "config.jsonc"),
    JSON.stringify({ schemaVersion: 1, ...patch }),
    { mode: 0o600 },
  );
}

describe("MCP servers from the user config", () => {
  it("starts the configured server without any per-invocation file", async () => {
    const capture = io();
    const configuration = home();
    writeUserConfig(configuration, {
      mcp: { servers: [{ name: "missing", command: "nexora-mcp-fixture-does-not-exist", timeoutMs: 2_000 }] },
    });
    expect(await runCli([
      "exec", "--workspace", root(), "--state-dir", root(), "--provider", "openai",
      "--model", "fixture-model", "--allow-model-network", "hello",
    ], capture.io, "test", configuration)).toBe(1);
    expect(capture.stderr()).toContain("mcp_tools_unavailable");
    expect(capture.stderr()).not.toContain("nexora-mcp-fixture-does-not-exist");
  }, 20_000);

  it("still requires per-invocation consent for a network server", async () => {
    const capture = io();
    const configuration = home();
    writeUserConfig(configuration, {
      mcp: { servers: [{ name: "remote", url: "http://127.0.0.1:9/mcp", readOnly: true }] },
    });
    expect(await runCli([
      "exec", "--workspace", root(), "--state-dir", root(), "--provider", "openai",
      "--model", "fixture-model", "--allow-model-network", "hello",
    ], capture.io, "test", configuration)).toBe(2);
    expect(capture.stderr()).toContain("mcp_network_not_allowed");
  }, 20_000);

  it("lets an explicit file replace the layered configuration", async () => {
    const capture = io();
    const configuration = home();
    writeUserConfig(configuration, { mcp: { servers: [{ name: "local", command: "node" }] } });
    // The file is unreadable, so reaching for it proves the override happened.
    expect(await runCli(openaiArgs(root(), root(), path.join(root(), "missing.json")), capture.io, "test", configuration)).toBe(2);
    expect(capture.stderr()).toContain("mcp_config_unreadable");
  }, 20_000);

  it("does not start configured servers in the offline fake mode", async () => {
    const capture = io();
    const configuration = home();
    const marker = path.join(root(), "fake-mcp.log");
    writeUserConfig(configuration, {
      mcp: {
        servers: [{
          name: "local",
          command: process.execPath,
          args: [path.join(__dirname, "../fixtures/fake-mcp-server.mjs")],
          env: { FAKE_MCP_LOG: marker },
        }],
      },
    });
    expect(await runCli(["exec", "--fake", "hello"], capture.io, "test", configuration)).toBe(0);
    expect(existsSync(marker)).toBe(false);
  // Windows `exec --fake` pays for the directory-durability helper and the
  // state-directory ACL hardening (compiled C# executable plus icacls/
  // PowerShell per fresh path), which alone can exceed the default budget on
  // Node 22. The MCP assertion itself is platform-independent.
  }, 60_000);
});
