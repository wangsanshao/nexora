import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { openMcpTools, type McpToolSource } from "../../../src/adapters/mcp/stdio-mcp-tool-source.js";
import { parseMcpConfig } from "../../../src/application/tools/mcp-config.js";

const fixture = fileURLToPath(new URL("../../fixtures/fake-mcp-server.mjs", import.meta.url));

function config(env: Record<string, string> = {}) {
  return parseMcpConfig({
    schemaVersion: 1,
    servers: [{ name: "fake", command: process.execPath, args: [fixture], env, readOnly: true, timeoutMs: 5_000 }],
  });
}

async function open(env: Record<string, string> = {}): Promise<McpToolSource> {
  return openMcpTools(config(env), { version: "test", startTimeoutMs: 5_000 });
}

async function snapshot(env: Record<string, string> = {}) {
  const source = await open(env);
  try {
    return {
      names: source.tools.map((tool) => tool.name).sort(),
      revisions: Object.fromEntries(source.tools.map((tool) => [tool.name, tool.revision])),
      catalogRevision: source.servers[0]!.catalogRevision,
      toolCount: source.servers[0]!.toolCount,
      skippedCount: source.servers[0]!.skippedCount,
    };
  } finally {
    await source.close();
  }
}

describe("MCP catalog across invocations", () => {
  it("reports the same revisions when nothing changed", async () => {
    const first = await snapshot();
    const second = await snapshot();
    expect(second).toEqual(first);
    // Every tool revision is content-addressed, not a fixed "v1" label.
    for (const revision of Object.values(first.revisions)) expect(revision).toMatch(/^mcp-fake-[0-9a-f]{16}$/);
  }, 30_000);

  it("gives a different revision when a tool's schema changed", async () => {
    const before = await snapshot();
    const after = await snapshot({ FAKE_MCP_SCHEMA_VARIANT: "2" });
    expect(after.names).toEqual(before.names);
    expect(after.revisions["mcp__fake__echo"]).not.toBe(before.revisions["mcp__fake__echo"]!);
    // Other tools kept their contract, so their identity is unchanged.
    expect(after.revisions["mcp__fake__count"]).toBe(before.revisions["mcp__fake__count"]);
    expect(after.catalogRevision).not.toBe(before.catalogRevision);
  }, 30_000);

  it("sees a tool that the server started offering after the last invocation", async () => {
    const before = await snapshot();
    expect(before.names).not.toContain("mcp__fake__late");
    const after = await snapshot({ FAKE_MCP_EXTRA_TOOL: "1" });
    expect(after.names).toContain("mcp__fake__late");
    expect(after.toolCount).toBe(before.toolCount + 1);
    expect(after.catalogRevision).not.toBe(before.catalogRevision);
    // Existing tools keep their identity; only the catalog revision moves.
    expect(after.revisions["mcp__fake__echo"]).toBe(before.revisions["mcp__fake__echo"]);
  }, 30_000);

  it("keeps an allowlisted-away tool out of the revision", async () => {
    const allowlisted = async (env: Record<string, string>): Promise<string> => {
      const source = await openMcpTools(parseMcpConfig({
        schemaVersion: 1,
        servers: [{
          name: "fake",
          command: process.execPath,
          args: [fixture],
          env,
          readOnly: true,
          tools: ["echo"],
          timeoutMs: 5_000,
        }],
      }), { version: "test", startTimeoutMs: 5_000 });
      try {
        return source.servers[0]!.catalogRevision!;
      } finally {
        await source.close();
      }
    };
    // A tool the operator cannot reach cannot change the contract set that an
    // approval was bound to.
    expect(await allowlisted({ FAKE_MCP_EXTRA_TOOL: "1" })).toBe(await allowlisted({}));
    expect(await allowlisted({})).not.toBe((await snapshot()).catalogRevision);
  }, 30_000);
});
