import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { McpStartError, openMcpTools } from "../../../src/adapters/mcp/stdio-mcp-tool-source.js";
import { parseMcpConfig } from "../../../src/application/tools/mcp-config.js";
import type { Logger } from "../../../src/ports/logger.js";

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

function loggedConfig(env: Record<string, string>) {
  return parseMcpConfig({
    schemaVersion: 1,
    servers: [{
      name: "fake",
      command: process.execPath,
      args: [fixture],
      env,
      readOnly: true,
      timeoutMs: 5_000,
    }],
  });
}

function logLines(file: string): string[] {
  try {
    return readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

async function waitForLine(file: string, line: string, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (logLines(file).includes(line)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return logLines(file).includes(line);
}

function recordingLogger(): { readonly logger: Logger; readonly warns: Array<{ readonly event: string; readonly fields: Readonly<Record<string, unknown>> | undefined }> } {
  const warns: Array<{ readonly event: string; readonly fields: Readonly<Record<string, unknown>> | undefined }> = [];
  const logger: Logger = {
    child: () => logger,
    debug: () => undefined,
    info: () => undefined,
    warn: (event, fields) => { warns.push({ event, fields }); },
    error: () => undefined,
  };
  return { logger, warns };
}

describe("stdio MCP tool source", () => {
  it("snapshots the catalog and namespaces every tool", async () => {
    const source = await openMcpTools(config(true), { version: "test", startTimeoutMs: 5_000 });
    try {
      expect(source.tools.map((tool) => tool.name).sort()).toEqual([
        "mcp__fake__boom", "mcp__fake__count", "mcp__fake__die", "mcp__fake__echo",
        "mcp__fake__huge", "mcp__fake__sleep",
      ]);
      expect(source.servers).toEqual([{
        name: "fake", readOnly: true, status: "connected", authStatus: "none", toolCount: 6, skippedCount: 1,
        catalogRevision: expect.stringMatching(/^[0-9a-f]{16}$/) as unknown as string,
      }]);
      const echo = source.tools.find((tool) => tool.name === "mcp__fake__echo")!;
      expect(echo).toMatchObject({ sideEffect: "read", concurrency: "parallel-safe" });
      // The revision carries the schema, not a version the server claims.
      expect(echo.revision).toMatch(/^mcp-fake-[0-9a-f]{16}$/);
      expect(echo.backend).toEqual({ kind: "mcp", revision: echo.revision });
    } finally {
      await source.close();
    }
  }, 20_000);

  it("exposes only allowlisted tools and counts the rest as skipped", async () => {
    const config = parseMcpConfig({
      schemaVersion: 1,
      servers: [{
        name: "fake",
        command: process.execPath,
        args: [fixture],
        readOnly: true,
        tools: ["echo", "count"],
        timeoutMs: 5_000,
      }],
    });
    const source = await openMcpTools(config, { version: "test", startTimeoutMs: 5_000 });
    try {
      expect(source.tools.map((tool) => tool.name).sort()).toEqual(["mcp__fake__count", "mcp__fake__echo"]);
      expect(source.servers).toEqual([{
        name: "fake", readOnly: true, status: "connected", authStatus: "none", toolCount: 2, skippedCount: 5,
        catalogRevision: expect.stringMatching(/^[0-9a-f]{16}$/) as unknown as string,
      }]);
    } finally {
      await source.close();
    }
  }, 20_000);

  it("lists the catalog once and reuses it for every call", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "nexora-mcp-log-"));
    try {
      const log = path.join(directory, "requests.log");
      const config = parseMcpConfig({
        schemaVersion: 1,
        servers: [{
          name: "fake",
          command: process.execPath,
          args: [fixture],
          env: { FAKE_MCP_LOG: log },
          readOnly: true,
          timeoutMs: 5_000,
        }],
      });
      const source = await openMcpTools(config, { version: "test", startTimeoutMs: 5_000 });
      try {
        const echo = source.tools.find((tool) => tool.name === "mcp__fake__echo")!;
        await echo.execute({ text: "one" }, { signal: new AbortController().signal });
        await echo.execute({ text: "two" }, { signal: new AbortController().signal });
      } finally {
        await source.close();
      }
      const lines = readFileSync(log, "utf8").trim().split("\n");
      expect(lines.filter((line) => line === "list")).toHaveLength(1);
      expect(lines.filter((line) => line === "call")).toHaveLength(2);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it("keeps tools closed for a server the operator did not mark read-only", async () => {
    const source = await openMcpTools(config(false), { version: "test", startTimeoutMs: 5_000 });
    try {
      expect(source.tools.every((tool) => tool.sideEffect === "process")).toBe(true);
    } finally {
      await source.close();
    }
  }, 20_000);

  it("calls a tool and bounds its text output", async () => {
    const source = await openMcpTools(config(), { version: "test", startTimeoutMs: 5_000 });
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
    const source = await openMcpTools(config(), { version: "test", startTimeoutMs: 5_000 });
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
    const error: unknown = await openMcpTools(bad, { version: "test", startTimeoutMs: 2_000 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpStartError);
    expect((error as McpStartError).code).toBe("mcp_tools_unavailable");
    expect((error as McpStartError).message).not.toContain("nexora-mcp-fixture-does-not-exist");
  }, 20_000);

  it("degrades one failed server instead of failing the whole invocation", async () => {
    const mixed = parseMcpConfig({
      schemaVersion: 1,
      servers: [
        { name: "good", command: process.execPath, args: [fixture], readOnly: true, timeoutMs: 5_000 },
        { name: "missing", command: "nexora-mcp-fixture-does-not-exist", timeoutMs: 2_000 },
      ],
    });
    const source = await openMcpTools(mixed, { version: "test", startTimeoutMs: 5_000 });
    try {
      expect(source.tools.map((tool) => tool.name)).toContain("mcp__good__echo");
      expect(source.servers).toEqual([
        {
          name: "good", readOnly: true, status: "connected", authStatus: "none", toolCount: 6, skippedCount: 1,
          catalogRevision: expect.stringMatching(/^[0-9a-f]{16}$/) as unknown as string,
        },
        {
          name: "missing", readOnly: false, status: "failed", errorCode: "mcp_tools_unavailable",
          authStatus: "none", toolCount: 0, skippedCount: 0,
        },
      ]);
    } finally {
      await source.close();
    }
  }, 20_000);

  it("retries only the handshake, then serves the catalog from the second spawn", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "nexora-mcp-retry-"));
    try {
      const log = path.join(directory, "requests.log");
      const config = loggedConfig({
        FAKE_MCP_LOG: log,
        FAKE_MCP_FAIL_ONCE: path.join(directory, "failed-once.marker"),
      });
      const source = await openMcpTools(config, { version: "test", startTimeoutMs: 5_000 });
      try {
        expect(source.tools.map((tool) => tool.name)).toContain("mcp__fake__echo");
      } finally {
        await source.close();
      }
      // Two spawns, one successful catalog listing: the retry redoes the
      // handshake, not the snapshot.
      expect(logLines(log).filter((line) => line === "start")).toHaveLength(2);
      expect(logLines(log).filter((line) => line === "list")).toHaveLength(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it("refuses later calls to a server that died instead of reconnecting", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "nexora-mcp-dead-"));
    try {
      const log = path.join(directory, "requests.log");
      const source = await openMcpTools(loggedConfig({ FAKE_MCP_LOG: log }), { version: "test", startTimeoutMs: 5_000 });
      try {
        const die = source.tools.find((tool) => tool.name === "mcp__fake__die")!;
        const echo = source.tools.find((tool) => tool.name === "mcp__fake__echo")!;
        await expect(die.execute({}, { signal: new AbortController().signal }))
          .rejects.toMatchObject({ name: "ToolExecutionFailedError", code: "mcp_server_unavailable" });
        // A reconnect here would risk duplicating an effect the first attempt
        // may already have performed, so the server stays dead for this run.
        await expect(echo.execute({ text: "after" }, { signal: new AbortController().signal }))
          .rejects.toMatchObject({ name: "ToolExecutionFailedError", code: "mcp_server_unavailable" });
      } finally {
        await source.close();
      }
      expect(logLines(log).filter((line) => line === "call")).toHaveLength(1);
      expect(logLines(log).filter((line) => line === "start")).toHaveLength(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it("registers a sensitive-named tool normally when it is not disabled", async () => {
    const config = parseMcpConfig({
      schemaVersion: 1,
      servers: [{
        name: "fake",
        command: process.execPath,
        args: [fixture],
        env: { FAKE_MCP_SENSITIVE_TOOL: "1" },
        readOnly: true,
        timeoutMs: 5_000,
      }],
    });
    const source = await openMcpTools(config, { version: "test", startTimeoutMs: 5_000 });
    try {
      // `get_editor_token` is no longer auto-skipped: it is a normal tool whose
      // callability is decided by readOnly / approval, not its name.
      expect(source.tools.map((tool) => tool.name).sort()).toContain("mcp__fake__get_editor_token");
      expect(source.servers).toMatchObject([{ toolCount: 7, skippedCount: 1 }]);
    } finally {
      await source.close();
    }
  }, 20_000);

  it("skips tools listed in disabledTools and logs only the name and reason", async () => {
    const config = parseMcpConfig({
      schemaVersion: 1,
      servers: [{
        name: "fake",
        command: process.execPath,
        args: [fixture],
        env: { FAKE_MCP_SENSITIVE_TOOL: "1" },
        readOnly: true,
        disabledTools: ["get_editor_token"],
        timeoutMs: 5_000,
      }],
    });
    const { logger, warns } = recordingLogger();
    const source = await openMcpTools(config, { version: "test", startTimeoutMs: 5_000, logger });
    try {
      expect(source.tools.map((tool) => tool.name).sort()).not.toContain("mcp__fake__get_editor_token");
      expect(source.servers).toMatchObject([{ toolCount: 6, skippedCount: 2 }]);
    } finally {
      await source.close();
    }
    // Only the tool name and a fixed reason; never the description or schema.
    expect(warns).toEqual([{ event: "mcp.tool.disabled", fields: { tool: "get_editor_token", reason: "disabled_tools" } }]);
  }, 20_000);

  it("applies disabledTools after the allowlist (allowlist ∩ non-disabled)", async () => {
    const config = parseMcpConfig({
      schemaVersion: 1,
      servers: [{
        name: "fake",
        command: process.execPath,
        args: [fixture],
        env: { FAKE_MCP_SENSITIVE_TOOL: "1" },
        readOnly: true,
        tools: ["echo", "get_editor_token"],
        disabledTools: ["get_editor_token"],
        timeoutMs: 5_000,
      }],
    });
    const { logger, warns } = recordingLogger();
    const source = await openMcpTools(config, { version: "test", startTimeoutMs: 5_000, logger });
    try {
      // The allowlist admits both; disabledTools then removes the disabled one.
      expect(source.tools.map((tool) => tool.name)).toEqual(["mcp__fake__echo"]);
      expect(source.servers).toMatchObject([{ toolCount: 1, skippedCount: 7 }]);
    } finally {
      await source.close();
    }
    expect(warns).toEqual([{ event: "mcp.tool.disabled", fields: { tool: "get_editor_token", reason: "disabled_tools" } }]);
  }, 20_000);

  it("forwards an abort to the server and keeps the server usable afterwards", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "nexora-mcp-cancel-"));
    try {
      const log = path.join(directory, "requests.log");
      const source = await openMcpTools(loggedConfig({ FAKE_MCP_LOG: log }), { version: "test", startTimeoutMs: 5_000 });
      try {
        const sleep = source.tools.find((tool) => tool.name === "mcp__fake__sleep")!;
        const echo = source.tools.find((tool) => tool.name === "mcp__fake__echo")!;
        const controller = new AbortController();
        const pending = sleep.execute({ ms: 8_000 }, { signal: controller.signal });
        expect(await waitForLine(log, "call")).toBe(true);
        controller.abort();
        await expect(pending).rejects.toMatchObject({
          name: "ToolExecutionCancelledError",
          output: { error: { code: "mcp_request_cancelled" } },
        });
        expect(await waitForLine(log, "cancel")).toBe(true);
        // Cancellation is not a crash: the session survives.
        await expect(echo.execute({ text: "after" }, { signal: new AbortController().signal }))
          .resolves.toEqual({ content: [{ type: "text", text: "echo:after" }] });
      } finally {
        await source.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
