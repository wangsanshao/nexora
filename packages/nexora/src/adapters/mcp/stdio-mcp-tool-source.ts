import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

import type { JsonObject, JsonValue } from "../../domain/json-value.js";
import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import {
  ToolExecutionCancelledError,
  ToolExecutionFailedError,
} from "../../application/tools/tool-execution-envelope.js";
import { mcpLimits, type McpConfig, type McpServerConfig } from "../../application/tools/mcp-config.js";
import type { ToolDefinition } from "../../application/tools/tool-registry.js";
import { createMcpInputValidatorCompiler, type McpInputValidatorCompiler } from "./mcp-input-validator.js";

export type McpStartErrorCode = "mcp_server_unavailable" | "mcp_tools_unavailable";

export class McpStartError extends Error {
  readonly code: McpStartErrorCode;

  constructor(code: McpStartErrorCode) {
    super(`MCP server rejected: ${code}`);
    this.name = "McpStartError";
    this.code = code;
  }
}

export interface McpServerSummary {
  readonly name: string;
  readonly readOnly: boolean;
  /** Tools exposed after the allowlist, schema and size checks. */
  readonly toolCount: number;
  /** Tools the server offered that were not exposed. */
  readonly skippedCount: number;
  /**
   * Hash of the exposed tool contracts. Equal revisions across invocations mean
   * the same tools with the same schemas; a change is visible after comparing
   * two runs and invalidates approvals recorded against the old contracts.
   */
  readonly catalogRevision: string;
}

export interface McpToolSource {
  readonly tools: readonly ToolDefinition[];
  readonly servers: readonly McpServerSummary[];
  close(): Promise<void>;
}

/** Bounded fetch for the HTTP transport: no redirects, no ambient credentials. */
function boundedFetch(timeoutMs: number): FetchLike {
  return async (url, init) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("MCP request timed out")), timeoutMs);
    timer.unref?.();
    const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    try {
      return await globalThis.fetch(url, { ...init, signal, redirect: "error", credentials: "omit" });
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Reconnection budget for an interrupted SSE stream. Small on purpose: the
 * whole wait happens inside a tool call that already has a timeout, so a
 * longer backoff would only eat that budget before failing.
 */
const streamReconnection = Object.freeze({
  maxRetries: 2,
  initialReconnectionDelay: 250,
  reconnectionDelayGrowFactor: 2,
  maxReconnectionDelay: 1_000,
});

function transportFor(server: McpServerConfig, timeoutMs: number): StdioClientTransport | StreamableHTTPClientTransport {
  if (server.kind === "http") {
    return new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { ...server.headers }, redirect: "error" },
      redirectPolicy: "same-origin",
      fetch: boundedFetch(timeoutMs),
      reconnectionOptions: streamReconnection,
    });
  }
  return new StdioClientTransport({
    command: server.command,
    args: [...server.args],
    env: serverEnvironment(server, process.env),
    stderr: "pipe",
  });
}

export interface OpenMcpToolSourceOptions {
  readonly version: string;
  readonly signal?: AbortSignal;
  /** Handshake and list budget for one server. */
  readonly startTimeoutMs?: number;
}

const maxToolsPerServer = 64;
const maxSchemaBytes = 16_384;
const maxDescriptionChars = 1_024;
const maxToolNameChars = 64;
const maxOutputBytes = 262_144;
const maxTextChars = 65_536;
const maxPages = 8;

/** Only variables a local tool server plausibly needs; never the whole env. */
const inheritedEnvironmentKeys = Object.freeze([
  "PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL",
  "SYSTEMROOT", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
]);

function serverEnvironment(server: Extract<McpServerConfig, { kind: "stdio" }>, base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of inheritedEnvironmentKeys) {
    const value = base[key];
    if (typeof value === "string") env[key] = value;
  }
  return { ...env, ...server.env };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Short content hash for identifiers that end up in journals and logs. */
function shortHash(value: JsonValue): string {
  return hashCanonicalJson(value).replace(/^sha256:/, "").slice(0, 16);
}

function sanitizeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
}

function boundedText(value: string): string {
  return value.length > maxTextChars ? `${value.slice(0, maxTextChars)}…` : value;
}

/** Maps MCP content blocks to bounded JSON; binary payloads keep only their size. */
export function boundedToolContent(content: unknown): JsonValue {
  const items = Array.isArray(content) ? content : [];
  const mapped: JsonValue[] = [];
  let bytes = 0;
  let truncated = false;
  for (const item of items) {
    let entry: JsonObject;
    const block = typeof item === "object" && item !== null ? item as Record<string, unknown> : {};
    if (block["type"] === "text" && typeof block["text"] === "string") {
      entry = { type: "text", text: boundedText(block["text"]) };
    } else if ((block["type"] === "image" || block["type"] === "audio") && typeof block["data"] === "string") {
      entry = {
        type: block["type"],
        ...(typeof block["mimeType"] === "string" ? { mimeType: block["mimeType"] } : {}),
        bytes: Math.floor((block["data"].length * 3) / 4),
      };
    } else if (block["type"] === "resource") {
      const resource = typeof block["resource"] === "object" && block["resource"] !== null ? block["resource"] as Record<string, unknown> : {};
      entry = {
        type: "resource",
        ...(typeof resource["uri"] === "string" ? { uri: resource["uri"].slice(0, 2_048) } : {}),
      };
    } else {
      entry = { type: "unknown" };
    }
    const size = Buffer.byteLength(JSON.stringify(entry), "utf8");
    if (bytes + size > maxOutputBytes) {
      truncated = true;
      break;
    }
    bytes += size;
    mapped.push(entry);
  }
  return { content: mapped, ...(truncated ? { truncated: true } : {}) };
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new McpStartError("mcp_server_unavailable"));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function listAllTools(client: Client, deadlineSignal: AbortSignal, timeoutMs: number) {
  const tools: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await client.listTools(
      cursor === undefined ? undefined : { cursor },
      { signal: deadlineSignal, timeout: timeoutMs },
    ) as { tools?: unknown[]; nextCursor?: string };
    for (const tool of result.tools ?? []) {
      if (typeof tool === "object" && tool !== null) tools.push(tool as Record<string, unknown>);
    }
    if (result.nextCursor === undefined || result.nextCursor.length === 0) return tools;
    cursor = result.nextCursor;
  }
  return tools;
}

function buildTool(
  server: McpServerConfig,
  remote: Record<string, unknown>,
  client: Client,
  used: Set<string>,
  compile: McpInputValidatorCompiler,
  dead: Set<string>,
): ToolDefinition | null {
  const remoteName = remote["name"];
  const schema = remote["inputSchema"];
  if (typeof remoteName !== "string" || remoteName.length === 0 || remoteName.length > 128) return null;
  if (typeof schema !== "object" || schema === null || (schema as Record<string, unknown>)["type"] !== "object") return null;
  if (Buffer.byteLength(JSON.stringify(schema), "utf8") > maxSchemaBytes) return null;
  const clone = structuredClone(schema) as JsonObject;
  // A schema we cannot compile must not produce a tool: the server would then
  // receive arguments nothing checked.
  const validator = compile(clone);
  if (validator === null) return null;

  const base = `mcp__${server.name}__${sanitizeName(remoteName)}`.slice(0, maxToolNameChars);
  let localName = base;
  for (let suffix = 2; used.has(localName); suffix += 1) {
    localName = `${base.slice(0, maxToolNameChars - 3)}_${suffix}`;
  }
  used.add(localName);

  const description = typeof remote["description"] === "string" && remote["description"].length > 0
    ? remote["description"].slice(0, maxDescriptionChars)
    : `MCP tool ${remoteName} from ${server.name}`;

  // Identity follows the contract, not the server's claim about versioning: a
  // schema that changed between invocations is a different tool, so an
  // approval recorded for the old shape cannot match the new one.
  const revision = `mcp-${server.name}-${shortHash({ name: remoteName, input: clone })}`;

  return {
    name: localName,
    description,
    revision,
    // The backend is part of the canonical intent, so approvals and snapshots
    // record that this tool belongs to an MCP server rather than "none".
    backend: { kind: "mcp", revision },
    // Side effect follows the operator's assertion, not the server annotation:
    // a tool that writes must not be able to declare itself read-only.
    sideEffect: server.readOnly ? "read" : "process",
    concurrency: "parallel-safe",
    input: {
      schema: clone,
      parse(input: unknown): unknown {
        if (typeof input !== "object" || input === null || Array.isArray(input)) {
          throw new TypeError("MCP tool arguments must be an object");
        }
        if (!validator.validate(input)) throw new TypeError("MCP tool arguments do not match the schema");
        return input;
      },
    },
    async execute(input: unknown, context): Promise<JsonValue> {
      if (context.signal.aborted) throw new ToolExecutionCancelledError({ error: { code: "mcp_request_cancelled" } });
      // A server that already failed is not reconnected mid-invocation: a retry
      // could duplicate an effect the first attempt may have performed.
      if (dead.has(server.name)) {
        throw new ToolExecutionFailedError("mcp_server_unavailable", { error: { code: "mcp_server_unavailable" } });
      }
      try {
        const result = await client.callTool(
          { name: remoteName, arguments: input as Record<string, unknown> },
          undefined,
          { signal: context.signal, timeout: server.timeoutMs },
        ) as { content?: unknown; isError?: boolean };
        if (result.isError === true) {
          throw new ToolExecutionFailedError("mcp_tool_error", { error: { code: "mcp_tool_error" } });
        }
        return boundedToolContent(result.content);
      } catch (error) {
        if (error instanceof ToolExecutionFailedError) throw error;
        if (context.signal.aborted) throw new ToolExecutionCancelledError({ error: { code: "mcp_request_cancelled" } });
        // Transport, timeout or session failure: mark the server dead for the
        // rest of this invocation instead of reconnecting and re-sending.
        dead.add(server.name);
        throw new ToolExecutionFailedError("mcp_server_unavailable", { error: { code: "mcp_server_unavailable" } });
      }
    },
  };
}

/**
 * Starts every configured server, snapshots its catalog and returns tool
 * definitions. The catalog is fixed for the invocation and re-listed by the
 * next one, so a tool added or changed between invocations is visible there
 * under a new `catalogRevision`; nothing is cached in between.
 */
export async function openMcpTools(config: McpConfig, options: OpenMcpToolSourceOptions): Promise<McpToolSource> {
  const startTimeoutMs = options.startTimeoutMs ?? mcpLimits.defaultTimeoutMs;
  const clients: Client[] = [];
  const tools: ToolDefinition[] = [];
  const dead = new Set<string>();
  const compile = createMcpInputValidatorCompiler();
  const servers: McpServerSummary[] = [];
  const usedNames = new Set<string>();

  const closeAll = async (): Promise<void> => {
    await Promise.allSettled(clients.map((client) => client.close()));
  };

  try {
    for (const server of config.servers) {
      if (options.signal?.aborted) throw new McpStartError("mcp_server_unavailable");
      let listed: Array<Record<string, unknown>> | null = null;
      // Only the handshake is retried: it performs no side effect, unlike a tool
      // call. Two attempts cover a transient spawn or connection failure.
      for (let attempt = 1; attempt <= 2 && listed === null; attempt += 1) {
        const client = new Client({ name: "nexora", version: options.version }, { capabilities: {} });
        const transport = transportFor(server, server.timeoutMs);
        clients.push(client);
        try {
          await withTimeout(client.connect(transport), startTimeoutMs, () => {
            void client.close().catch(() => undefined);
          });
          const deadline = AbortSignal.timeout(startTimeoutMs);
          listed = await withTimeout(listAllTools(client, deadline, server.timeoutMs), startTimeoutMs, () => {
            void client.close().catch(() => undefined);
          });
        } catch {
          await client.close().catch(() => undefined);
          if (attempt === 2) throw new McpStartError("mcp_tools_unavailable");
          await delay(200);
        }
      }
      if (listed === null) throw new McpStartError("mcp_tools_unavailable");
      try {
        let accepted = 0;
        let skipped = 0;
        const contracts: string[][] = [];
        for (const remote of listed) {
          if (accepted >= maxToolsPerServer) { skipped += 1; continue; }
          const remoteName = remote["name"];
          if (server.tools !== undefined && (typeof remoteName !== "string" || !server.tools.includes(remoteName))) {
            skipped += 1;
            continue;
          }
          const tool = buildTool(server, remote, clients.at(-1)!, usedNames, compile, dead);
          if (tool === null) { skipped += 1; continue; }
          tools.push(tool);
          contracts.push([tool.name, tool.revision]);
          accepted += 1;
        }
        servers.push(Object.freeze({
          name: server.name,
          readOnly: server.readOnly,
          toolCount: accepted,
          skippedCount: skipped,
          // Sorted so a server that reorders its catalog reports the same
          // revision; only a changed contract set counts as a change.
          catalogRevision: shortHash(contracts.sort((left, right) => left[0]!.localeCompare(right[0]!))),
        }));
      } catch {
        throw new McpStartError("mcp_tools_unavailable");
      }
    }
  } catch (error) {
    await closeAll();
    throw error instanceof McpStartError ? error : new McpStartError("mcp_server_unavailable");
  }

  return {
    tools: Object.freeze(tools),
    servers: Object.freeze(servers),
    close: closeAll,
  };
}
