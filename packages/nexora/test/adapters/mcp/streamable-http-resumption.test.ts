import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { openMcpTools } from "../../../src/adapters/mcp/stdio-mcp-tool-source.js";
import { parseMcpConfig } from "../../../src/application/tools/mcp-config.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

interface RecordedRequest {
  /** JSON-RPC method, for POST bodies only. */
  readonly rpc?: string;
  readonly lastEventId?: string;
}

interface StreamScript {
  /** Whether the POST stream sends an event ID before dropping, making it resumable. */
  readonly prime: boolean;
  /** What the resume GET answers. */
  readonly resume: "replay" | "fail";
  /** Server-provided `retry` field, in milliseconds. */
  readonly retryMs?: number;
}

interface ResumeEndpoint {
  readonly url: string;
  readonly requests: RecordedRequest[];
}

/**
 * Streamable HTTP endpoint whose `tools/call` answers with an SSE stream that
 * breaks before the result, then serves the result on a GET carrying
 * `Last-Event-ID`.
 */
async function resumeEndpoint(script: StreamScript): Promise<ResumeEndpoint> {
  const requests: RecordedRequest[] = [];
  let pendingCallId: number | string | undefined;

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const lastEventId = typeof request.headers["last-event-id"] === "string" ? request.headers["last-event-id"] : undefined;
    if (request.method === "GET") {
      requests.push(lastEventId === undefined ? {} : { lastEventId });
      // No unsolicited server-to-client stream here, like most deployments.
      if (lastEventId === undefined) {
        response.writeHead(405).end();
        return;
      }
      if (script.resume === "fail") {
        response.writeHead(500).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: pendingCallId,
        result: { content: [{ type: "text", text: "replayed" }] },
      });
      response.write(`id: evt-2\ndata: ${payload}\n\n`);
      response.end();
      return;
    }

    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let message: { id?: number | string; method?: string };
      try {
        message = JSON.parse(body) as typeof message;
      } catch {
        response.writeHead(400).end();
        return;
      }
      requests.push({
        ...(typeof message.method === "string" ? { rpc: message.method } : {}),
        ...(lastEventId === undefined ? {} : { lastEventId }),
      });
      if (message.id === undefined) {
        // `initialized`: answer 202 without opening a server-initiated stream.
        response.writeHead(202).end();
        return;
      }
      const reply = (result: unknown): void => {
        response.writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ "jsonrpc": "2.0", id: message.id, result }));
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
        pendingCallId = message.id;
        response.writeHead(200, { "content-type": "text/event-stream" });
        if (script.retryMs !== undefined) response.write(`retry: ${script.retryMs}\n`);
        if (script.prime) {
          // The id must ride on an event with data: an event that only carries
          // `id:` is not dispatched by the SSE parser, so the client never sees
          // a token it could resume from.
          const notice = JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "started" } });
          response.write(`id: evt-1\ndata: ${notice}\n\n`);
        }
        // Close the stream before the result, as a proxy or restarting server
        // would. A plain FIN keeps the priming event readable; an abrupt reset
        // could discard it, which is a different (non-resumable) case.
        setTimeout(() => response.end(), 30);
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

function httpConfig(url: string, timeoutMs: number) {
  return parseMcpConfig({
    schemaVersion: 1,
    servers: [{ name: "remote", url, readOnly: true, timeoutMs }],
  });
}

describe("streamable HTTP resumption", () => {
  it("resumes an interrupted call with Last-Event-ID instead of re-sending it", async () => {
    const endpoint = await resumeEndpoint({ prime: true, resume: "replay", retryMs: 50 });
    const source = await openMcpTools(httpConfig(endpoint.url, 5_000), { version: "test", startTimeoutMs: 5_000 });
    try {
      const lookup = source.tools[0]!;
      const output = await lookup.execute({ key: "k1" }, { signal: new AbortController().signal });
      expect(output).toEqual({ content: [{ type: "text", text: "replayed" }] });
    } finally {
      await source.close();
    }

    const resume = endpoint.requests.filter((request) => request.lastEventId !== undefined);
    expect(resume).toHaveLength(1);
    expect(resume[0]!.lastEventId).toBe("evt-1");
    // Exactly one POST carrying tools/call: resumption replays the response, it
    // does not re-run the tool.
    expect(endpoint.requests.filter((request) => request.rpc === "tools/call")).toHaveLength(1);
  }, 20_000);

  it("does not resume a stream the server never marked resumable", async () => {
    const endpoint = await resumeEndpoint({ prime: false, resume: "replay" });
    const source = await openMcpTools(httpConfig(endpoint.url, 1_000), { version: "test", startTimeoutMs: 5_000 });
    try {
      const lookup = source.tools[0]!;
      await expect(lookup.execute({ key: "k1" }, { signal: new AbortController().signal }))
        .rejects.toMatchObject({ name: "ToolExecutionFailedError", code: "mcp_server_unavailable" });
    } finally {
      await source.close();
    }
    // Without an event ID there is nothing to resume from, and re-sending the
    // call could duplicate it, so no GET is attempted.
    expect(endpoint.requests.filter((request) => request.lastEventId !== undefined)).toHaveLength(0);
  }, 20_000);

  it("gives up after the bounded retry budget and reports a fixed code", async () => {
    const endpoint = await resumeEndpoint({ prime: true, resume: "fail", retryMs: 50 });
    const source = await openMcpTools(httpConfig(endpoint.url, 2_000), { version: "test", startTimeoutMs: 5_000 });
    try {
      const lookup = source.tools[0]!;
      await expect(lookup.execute({ key: "k1" }, { signal: new AbortController().signal }))
        .rejects.toMatchObject({ name: "ToolExecutionFailedError", code: "mcp_server_unavailable" });
    } finally {
      await source.close();
    }
    // maxRetries is 2: two resume attempts, then the SDK gives up and the
    // call fails at its own timeout, which is the only thing bounding it.
    expect(endpoint.requests.filter((request) => request.lastEventId !== undefined)).toHaveLength(2);
  }, 20_000);
});
