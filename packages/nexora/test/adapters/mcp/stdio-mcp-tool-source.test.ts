import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { McpStartError, openStdioMcpTools } from "../../../src/adapters/mcp/stdio-mcp-tool-source.js";
import { parseMcpConfig } from "../../../src/application/tools/mcp-config.js";

const fixture = fileURLToPath(new URL("../../fixtures/fake-mcp-server.mjs", import.meta.url));

function config(readOnly = true, timeoutMs = 5_000) {
  return parseMcpConfig({
    schemaVersion: 1,
    servers: [{
      name: "fake",
      command: process.execPath,
      args: [fixture],
      readOnly,
      timeoutMs,
    }],
  });
}

describe("stdio MCP tool source", () => {
  it("snapshots the catalog and namespaces every tool", async () => {
    const source = await openStdioMcpTools(config(true), { version: "test", startTimeoutMs: 5_000 });
    try {
      expect(source.tools.map((tool) => tool.name).sort()).toEqual([
        "mcp__fake__boom", "mcp__fake__echo", "mcp__fake__huge",
      ]);
      expect(source.servers).toEqual([{ name: "fake", readOnly: true, toolCount: 3 }]);
      const echo = source.tools.find((tool) => tool.name === "mcp__fake__echo")!;
      expect(echo).toMatchObject({ sideEffect: "read", concurrency: "parallel-safe" });
      expect(echo.revision).toBe("mcp-fake-v1");
    } finally {
      await source.close();
    }
  }, 20_000);

  it("keeps tools closed for a server the operator did not mark read-only", async () => {
    const source = await openStdioMcpTools(config(false), { version: "test", startTimeoutMs: 5_000 });
    try {
      expect(source.tools.every((tool) => tool.sideEffect === "process")).toBe(true);
    } finally {
      await source.close();
    }
  }, 20_000);

  it("calls a tool and bounds its text output", async () => {
    const source = await openStdioMcpTools(config(), { version: "test", startTimeoutMs: 5_000 });
    try {
      const echo = source.tools.find((tool) => tool.name === "mcp__fake__echo")!;
      const output = await echo.execute({ text: "hi" }, { signal: new AbortController().signal });
      expect(output).toEqual({ content: [{ type: "text", text: "echo:hi" }] });

      const huge = source.tools.find((tool) => tool.name === "mcp__fake__huge")!;
      const truncated = await huge.execute({}, { signal: new AbortController().signal }) as {
        content: Array<{ text: string }>;
      };
      expect(truncated.content[0]!.text.length).toBe(65_537);
      expect(truncated.content[0]!.text.endsWith("…")).toBe(true);
    } finally {
      await source.close();
    }
  }, 20_000);

  it("maps a tool-level error to a fixed failure code", async () => {
    const source = await openStdioMcpTools(config(), { version: "test", startTimeoutMs: 5_000 });
    try {
      const boom = source.tools.find((tool) => tool.name === "mcp__fake__boom")!;
      await expect(boom.execute({}, { signal: new AbortController().signal }))
        .rejects.toMatchObject({ name: "ToolExecutionFailedError", code: "mcp_tool_error" });
    } finally {
      await source.close();
    }
  }, 20_000);

  it("rejects an unstartable server without leaking its command", async () => {
    const bad = parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "missing", command: "nexora-mcp-fixture-does-not-exist", timeoutMs: 2_000 }],
    });
    const error: unknown = await openStdioMcpTools(bad, { version: "test", startTimeoutMs: 2_000 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpStartError);
    expect((error as McpStartError).code).toBe("mcp_tools_unavailable");
    expect((error as McpStartError).message).not.toContain("nexora-mcp-fixture-does-not-exist");
  }, 20_000);
});
