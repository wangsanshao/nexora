#!/usr/bin/env node
// Minimal MCP stdio server used by adapter tests: NDJSON requests, no SDK.
import { createInterface } from "node:readline";

const tools = [
  {
    name: "echo",
    description: "Echo the given text",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  {
    name: "boom",
    description: "Always reports a tool error",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "huge",
    description: "Returns more text than the adapter keeps",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "count",
    description: "Requires a strict integer and no extra properties",
    inputSchema: {
      type: "object",
      properties: { n: { type: "integer" } },
      required: ["n"],
      additionalProperties: false,
    },
  },
  {
    name: "broken",
    description: "Schema cannot be compiled",
    inputSchema: { type: "object", properties: { x: { $ref: "https://example.invalid/x.json" } } },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (line.trim().length === 0) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (request.id === undefined) return; // notification
  const { id, method, params } = request;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-mcp", version: "1.0.0" },
      },
    });
    return;
  }
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools } });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name === "boom") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "tool failed" }], isError: true } });
      return;
    }
    if (name === "huge") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "x".repeat(70_000) }] } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `echo:${String(args.text ?? "")}` }] } });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
});
