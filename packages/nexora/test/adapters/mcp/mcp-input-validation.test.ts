import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { openMcpTools, type McpToolSource } from "../../../src/adapters/mcp/stdio-mcp-tool-source.js";
import { parseMcpConfig } from "../../../src/application/tools/mcp-config.js";

const fixture = fileURLToPath(new URL("../../fixtures/fake-mcp-server.mjs", import.meta.url));

function config() {
  return parseMcpConfig({
    schemaVersion: 1,
    servers: [{ name: "fake", command: process.execPath, args: [fixture], readOnly: true, timeoutMs: 5_000 }],
  });
}

async function open(): Promise<McpToolSource> {
  return openMcpTools(config(), { version: "test", startTimeoutMs: 5_000 });
}

describe("MCP input validation", () => {
  it("accepts arguments that match the schema", async () => {
    const source = await open();
    try {
      const echo = source.tools.find((tool) => tool.name === "mcp__fake__echo")!;
      expect(echo.input.parse({ text: "hello" })).toEqual({ text: "hello" });
      const count = source.tools.find((tool) => tool.name === "mcp__fake__count")!;
      expect(count.input.parse({ n: 1 })).toEqual({ n: 1 });
    } finally {
      await source.close();
    }
  }, 20_000);

  it("rejects missing, mistyped and extra arguments without coercing", async () => {
    const source = await open();
    try {
      const echo = source.tools.find((tool) => tool.name === "mcp__fake__echo")!;
      expect(() => echo.input.parse({})).toThrow(/do not match the schema/);
      expect(() => echo.input.parse({ text: 1 })).toThrow(/do not match the schema/);
      expect(() => echo.input.parse({ text: null })).toThrow(/do not match the schema/);
      expect(() => echo.input.parse([])).toThrow(/must be an object/);

      const count = source.tools.find((tool) => tool.name === "mcp__fake__count")!;
      // "1" would be coercible; a silent conversion would send data the model never wrote.
      expect(() => count.input.parse({ n: "1" })).toThrow(/do not match the schema/);
      expect(() => count.input.parse({ n: 1.5 })).toThrow(/do not match the schema/);
      expect(() => count.input.parse({ n: 1, extra: true })).toThrow(/do not match the schema/);
      expect(count.input.parse({ n: 1 })).toEqual({ n: 1 });
    } finally {
      await source.close();
    }
  }, 20_000);

  it("skips a tool whose schema cannot be compiled", async () => {
    const source = await open();
    try {
      expect(source.tools.map((tool) => tool.name)).not.toContain("mcp__fake__broken");
      expect(source.tools.map((tool) => tool.name)).toContain("mcp__fake__echo");
    } finally {
      await source.close();
    }
  }, 20_000);
});
