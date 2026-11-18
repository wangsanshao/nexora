import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli, type CliIo } from "../../src/cli/run-cli.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "nexora-mcp-status-"));
  roots.push(directory);
  return directory;
}

function capture(): { io: CliIo; stdout(): string; stderr(): string } {
  let out = "";
  let err = "";
  return {
    io: { stdout: { write(text: string) { out += text; return true; } }, stderr: { write(text: string) { err += text; return true; } } },
    stdout: () => out,
    stderr: () => err,
  };
}

describe("mcp status", () => {
  it("reports configuration without spawning, revealing secrets or echoing URLs", async () => {
    const directory = root();
    const config = path.join(directory, "mcp.json");
    writeFileSync(config, JSON.stringify({
      schemaVersion: 1,
      servers: [
        {
          name: "local",
          command: "nexora-mcp-fixture-does-not-exist",
          args: ["--secret-argument"],
          env: { SERVICE_TOKEN: "env-secret-value" },
          readOnly: true,
          tools: ["echo"],
        },
        {
          name: "remote",
          url: "https://mcp.example.com/mcp?token=query-secret",
          headers: { authorization: "Bearer header-secret-value" },
        },
      ],
    }));

    const result = capture();
    expect(await runCli(["mcp", "status", "--config", config], result.io, "test")).toBe(0);

    const status = JSON.parse(result.stdout()) as {
      type: string;
      servers: Array<Record<string, unknown>>;
    };
    expect(status.type).toBe("mcp_status");
    expect(status.servers[0]).toEqual({
      name: "local",
      kind: "stdio",
      readOnly: true,
      timeoutMs: 30_000,
      tools: ["echo"],
      argumentCount: 1,
      environmentNames: ["SERVICE_TOKEN"],
      authStatus: "none",
    });
    expect(status.servers[1]).toEqual({
      name: "remote",
      kind: "http",
      readOnly: false,
      timeoutMs: 30_000,
      tools: "all",
      headerNames: ["authorization"],
      authStatus: "none",
    });

    const text = result.stdout();
    for (const secret of ["env-secret-value", "header-secret-value", "query-secret", "--secret-argument", "mcp.example.com", "nexora-mcp-fixture-does-not-exist"]) {
      expect(text).not.toContain(secret);
    }
    expect(result.stderr()).toBe("");
  });

  it("requires an explicit config and a known subcommand", async () => {
    const missing = capture();
    expect(await runCli(["mcp", "status"], missing.io, "test")).toBe(2);
    expect(missing.stderr()).toContain("mcp_status_requires_config");

    const unknown = capture();
    expect(await runCli(["mcp", "start"], unknown.io, "test")).toBe(2);
    expect(unknown.stderr()).toContain("mcp_unknown_command");
  });

  it("maps an unreadable or invalid config to fixed codes", async () => {
    const unreadable = capture();
    expect(await runCli(["mcp", "status", "--config", path.join(root(), "missing.json")], unreadable.io, "test")).toBe(2);
    expect(unreadable.stderr()).toContain("mcp_config_unreadable");

    const invalidPath = path.join(root(), "bad.json");
    writeFileSync(invalidPath, JSON.stringify({ schemaVersion: 1, servers: [{ name: "Bad Name", command: "node" }] }));
    const invalid = capture();
    expect(await runCli(["mcp", "status", "--config", invalidPath], invalid.io, "test")).toBe(2);
    expect(invalid.stderr()).toContain("mcp_config_invalid");
  });
});
