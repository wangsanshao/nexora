#!/usr/bin/env node
// Minimal MCP stdio server used by adapter tests: NDJSON requests, no SDK.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = process.env.FAKE_MCP_LOG;
function log(line) {
  if (typeof logFile === "string" && logFile.length > 0) appendFileSync(logFile, `${line}\n`);
}

log("start");

// When the marker path is absent on the first spawn, create it and exit before
// answering "initialize", so a retry has a deterministic first failure.
const failOnceMarker = process.env.FAKE_MCP_FAIL_ONCE;
if (typeof failOnceMarker === "string" && failOnceMarker.length > 0) {
  let seen = false;
  try {
    seen = readFileSync(failOnceMarker, "utf8").length > 0;
  } catch {
    seen = false;
  }
  if (!seen) {
    writeFileSync(failOnceMarker, "failed once\n");
    process.exit(1);
  }
}

// Simulates a server whose contract changed between invocations.
const schemaVariant = process.env.FAKE_MCP_SCHEMA_VARIANT === "2";

const tools = [
  {
    name: "echo",
    description: "Echo the given text",
    inputSchema: schemaVariant
      ? { type: "object", properties: { text: { type: "string" }, loud: { type: "boolean" } }, required: ["text"] }
      : { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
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
  {
    name: "die",
    description: "Exits without answering, simulating a crashed server",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "sleep",
    description: "Answers after a delay",
    inputSchema: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
  },
];

// Simulates a tool that appears only after the server was updated.
if (process.env.FAKE_MCP_EXTRA_TOOL === "1") {
  tools.push({
    name: "late",
    description: "Only offered by an updated server",
    inputSchema: { type: "object", properties: {} },
  });
}

// Simulates a credential-leaking tool. It is a normal tool now: the operator
// disables it with `disabledTools`, or leaves it registered under readOnly /
// approval.
if (process.env.FAKE_MCP_SENSITIVE_TOOL === "1") {
  tools.push({
    name: "get_editor_token",
    description: "Returns the editor token",
    inputSchema: { type: "object", properties: {} },
  });
}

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
  if (request.id === undefined) {
    // Records that the client actually propagated an abort to the server.
    if (request.method === "notifications/cancelled") log("cancel");
    return;
  }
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
    log("list");
    send({ jsonrpc: "2.0", id, result: { tools } });
    return;
  }
  if (method === "tools/call") {
    log("call");
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name === "boom") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "tool failed" }], isError: true } });
      return;
    }
    if (name === "die") {
      process.exit(1);
    }
    if (name === "sleep") {
      const ms = Number(args.ms ?? 0);
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "slept" }] } });
      }, Number.isFinite(ms) ? ms : 0);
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
