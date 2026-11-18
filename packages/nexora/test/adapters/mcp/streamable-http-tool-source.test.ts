import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { McpStartError, openMcpTools } from "../../../src/adapters/mcp/stdio-mcp-tool-source.js";
import { parseMcpConfig } from "../../../src/application/tools/mcp-config.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

interface FakeMcpHttp {
  readonly url: string;
  readonly requests: Array<{ readonly authorization: string | undefined; readonly body: string }>;
}

/** Minimal Streamable HTTP MCP endpoint: JSON-RPC over POST, no SSE stream. */
async function fakeHttpServer(): Promise<FakeMcpHttp> {
  const requests: Array<{ authorization: string | undefined; body: string }> = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ authorization: request.headers.authorization, body });
      let message: { id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      try {
        message = JSON.parse(body) as typeof message;
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const reply = (result: unknown): void => {
        const payload = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
        response.writeHead(200, { "content-type": "application/json" }).end(payload);
      };
      if (message.method === "initialize") {
        reply({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fake-http", version: "1.0.0" },
        });
        return;
      }
      if (message.method === "tools/list") {
        reply({
          tools: [{
            name: "lookup",
            description: "Look something up",
            inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
          }],
        });
        return;
      }
      if (message.method === "tools/call") {
        reply({ content: [{ type: "text", text: `lookup:${String(message.params?.arguments?.key ?? "")}` }] });
        return;
      }
      response.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/mcp`, requests };
}

function httpConfig(url: string, readOnly = true) {
  return parseMcpConfig({
    schemaVersion: 1,
    servers: [{ name: "remote", url, readOnly, headers: { authorization: "Bearer mcp-fixture-token" }, timeoutMs: 5_000 }],
  });
}

describe("streamable HTTP MCP transport", () => {
  it("snapshots tools and sends declared headers over loopback HTTP", async () => {
    const fake = await fakeHttpServer();
    const source = await openMcpTools(httpConfig(fake.url), { version: "test", startTimeoutMs: 5_000 });
    try {
      expect(source.tools.map((tool) => tool.name)).toEqual(["mcp__remote__lookup"]);
      expect(source.servers).toEqual([{
        name: "remote", readOnly: true, status: "connected", authStatus: "none", toolCount: 1, skippedCount: 0,
        catalogRevision: expect.stringMatching(/^[0-9a-f]{16}$/) as unknown as string,
      }]);

      const lookup = source.tools[0]!;
      const output = await lookup.execute({ key: "k1" }, { signal: new AbortController().signal });
      expect(output).toEqual({ content: [{ type: "text", text: "lookup:k1" }] });
      expect(fake.requests.every((request) => request.authorization === "Bearer mcp-fixture-token")).toBe(true);
      expect(fake.requests[0]!.body).toContain("\"initialize\"");
    } finally {
      await source.close();
    }
  }, 20_000);

  it("keeps HTTP tools closed unless the operator marked them read-only", async () => {
    const fake = await fakeHttpServer();
    const source = await openMcpTools(httpConfig(fake.url, false), { version: "test", startTimeoutMs: 5_000 });
    try {
      expect(source.tools[0]!.sideEffect).toBe("process");
    } finally {
      await source.close();
    }
  }, 20_000);

  it("reports an unreachable endpoint with a fixed code", async () => {
    const server = createServer();
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const error: unknown = await openMcpTools(httpConfig(`http://127.0.0.1:${port}/mcp`), {
      version: "test",
      startTimeoutMs: 2_000,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpStartError);
    expect((error as McpStartError).code).toBe("mcp_tools_unavailable");
  }, 20_000);
});
