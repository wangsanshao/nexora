import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import type { JsonObject, JsonValue } from "../../domain/json-value.js";
import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import {
  ToolExecutionCancelledError,
  ToolExecutionFailedError,
} from "../../application/tools/tool-execution-envelope.js";
import { mcpLimits, type McpAuthStatus, type McpConfig, type McpServerConfig } from "../../application/tools/mcp-config.js";
import type { ToolDefinition } from "../../application/tools/tool-registry.js";
import { nullLogger, type Logger } from "../../ports/logger.js";
import { boundedFetch } from "./bounded-fetch.js";
import { mcpAuthStatus } from "./oauth/mcp-auth-status.js";
import { McpOAuthError, McpOAuthStoreError, type McpOAuthErrorCode } from "./oauth/oauth-errors.js";
import { McpOAuthStore } from "./oauth/oauth-store.js";
import { assertOAuthReady, createOAuthHttpTransport, isOAuthServer } from "./oauth/oauth-transport.js";
import { createMcpInputValidatorCompiler, type McpInputValidatorCompiler } from "./mcp-input-validator.js";

export type McpStartErrorCode = "mcp_server_unavailable" | "mcp_tools_unavailable" | McpOAuthErrorCode;

export class McpStartError extends Error {
  readonly code: McpStartErrorCode;
  /** Configured server name, set for OAuth failures so the CLI can name the login command. */
  readonly server?: string;

  constructor(code: McpStartErrorCode, server?: string, cause?: unknown) {
    super(`MCP server rejected: ${code}`);
    this.name = "McpStartError";
    this.code = code;
    if (server !== undefined) this.server = server;
    // Only our own credential-store error (fixed text), never an SDK or server error.
    if (cause instanceof McpOAuthStoreError) this.cause = cause;
  }
}

export interface McpServerSummary {
  readonly name: string;
  readonly readOnly: boolean;
  /**
   * `connected` when the server opened and its catalog was snapshotted, or
   * `failed` when it did not. A failed server contributed no tools, but it no
   * longer fails the whole invocation unless every server failed.
   */
  readonly status: "connected" | "failed";
  /** Fixed failure code; present only when `status` is `failed`. */
  readonly errorCode?: McpStartErrorCode;
  /** OAuth servers report their login state; stdio servers report `none`. */
  readonly authStatus: McpAuthStatus;
  /** Tools exposed after the allowlist, schema and size checks. */
  readonly toolCount: number;
  /** Tools the server offered that were not exposed. */
  readonly skippedCount: number;
  /**
   * Hash of the exposed tool contracts. Equal revisions across invocations mean
   * the same tools with the same schemas; a change is visible after comparing
   * two runs and invalidates approvals recorded against the old contracts.
   * Absent for a failed server, which has no catalog.
   */
  readonly catalogRevision?: string;
}

export interface McpToolSource {
  readonly tools: readonly ToolDefinition[];
  readonly servers: readonly McpServerSummary[];
  close(): Promise<void>;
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

type OAuthClassifier = (error: unknown) => McpOAuthError | undefined;

function transportFor(
  server: McpServerConfig,
  timeoutMs: number,
  oauth: { readonly store: McpOAuthStore; readonly allowNetwork: boolean },
): { readonly transport: StdioClientTransport | StreamableHTTPClientTransport; readonly classify?: OAuthClassifier } {
  if (server.kind === "http") {
    if (isOAuthServer(server)) {
      return createOAuthHttpTransport(server, { ...oauth, reconnection: streamReconnection });
    }
    return {
      transport: new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { ...server.headers }, redirect: "error" },
        redirectPolicy: "same-origin",
        fetch: boundedFetch(timeoutMs),
        reconnectionOptions: streamReconnection,
      }),
    };
  }
  return {
    transport: new StdioClientTransport({
      command: server.command,
      args: [...server.args],
      env: serverEnvironment(server, process.env),
      stderr: "pipe",
    }),
  };
}

export interface OpenMcpToolSourceOptions {
  readonly version: string;
  readonly signal?: AbortSignal;
  /** Handshake and list budget for one server. */
  readonly startTimeoutMs?: number;
  /**
   * Per-invocation `--allow-mcp-network` consent. OAuth servers need it here as
   * well as at the CLI because it also covers the authorisation server's host.
   */
  readonly allowMcpNetwork?: boolean;
  /** Credential store for OAuth servers; defaults to `~/.nexora/mcp-oauth`. */
  readonly oauthStore?: McpOAuthStore;
  /** Local structured logger for catalog warnings; defaults to nullLogger. */
  readonly logger?: Logger;
}

const maxToolsPerServer = 64;
const maxSchemaBytes = 16_384;
const maxDescriptionChars = 1_024;
const maxToolNameChars = 64;
const maxOutputBytes = 262_144;
const maxTextChars = 65_536;
const maxPages = 8;

/**
 * Tool names that would plausibly leak credentials. Matched case-insensitively
 * as substrings, so `get_editor_token`, `GetEditorToken` and
 * `refresh_api_key` all hit. This is a registration-time default protection
 * independent of `readOnly` and the per-server tool allowlist: a matched tool
 * is skipped and cannot be rescued by either.
 */
const sensitiveToolNameMarkers = Object.freeze([
  "token", "secret", "credential", "authorization", "api_key", "private_key",
]);

export function isSensitiveToolName(name: string): boolean {
  const lower = name.toLowerCase();
  return sensitiveToolNameMarkers.some((marker) => lower.includes(marker));
}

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
  dead: Map<string, McpStartErrorCode>,
  classify: OAuthClassifier | undefined,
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
      const deadCode = dead.get(server.name);
      if (deadCode !== undefined) {
        throw new ToolExecutionFailedError(deadCode, { error: { code: deadCode } });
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
        // An expired or revoked login surfaces with its own fixed code; nothing
        // here ever prompts, because a Turn is not a place to wait for a browser.
        const authFailure = classify?.(error);
        const code: McpStartErrorCode = authFailure?.code ?? "mcp_server_unavailable";
        // Transport, timeout or session failure: mark the server dead for the
        // rest of this invocation instead of reconnecting and re-sending.
        dead.set(server.name, code);
        throw new ToolExecutionFailedError(code, { error: { code } });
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
  const logger = options.logger ?? nullLogger;
  const clients: Client[] = [];
  const tools: ToolDefinition[] = [];
  const dead = new Map<string, McpStartErrorCode>();
  const oauth = { store: options.oauthStore ?? new McpOAuthStore(), allowNetwork: options.allowMcpNetwork === true };
  const compile = createMcpInputValidatorCompiler();
  const servers: McpServerSummary[] = [];
  const usedNames = new Set<string>();

  const closeAll = async (): Promise<void> => {
    await Promise.allSettled(clients.map((client) => client.close()));
  };

  let firstFailure: McpStartError | null = null;

  try {
    for (const server of config.servers) {
      if (options.signal?.aborted) throw new McpStartError("mcp_server_unavailable");
      try {
        let listed: Array<Record<string, unknown>> | null = null;
        let classify: OAuthClassifier | undefined;
        if (isOAuthServer(server)) {
          // No saved login means no request at all: not even discovery.
          try {
            assertOAuthReady(server, oauth.store, oauth.allowNetwork);
          } catch (error) {
            throw error instanceof McpOAuthError ? new McpStartError(error.code, server.name, error.cause) : error;
          }
        }
        // Only the handshake is retried: it performs no side effect, unlike a tool
        // call. Two attempts cover a transient spawn or connection failure.
        for (let attempt = 1; attempt <= 2 && listed === null; attempt += 1) {
          const client = new Client({ name: "nexora", version: options.version }, { capabilities: {} });
          const built = transportFor(server, server.timeoutMs, oauth);
          const transport = built.transport;
          classify = built.classify;
          clients.push(client);
          try {
            await withTimeout(client.connect(transport), startTimeoutMs, () => {
              void client.close().catch(() => undefined);
            });
            const deadline = AbortSignal.timeout(startTimeoutMs);
            listed = await withTimeout(listAllTools(client, deadline, server.timeoutMs), startTimeoutMs, () => {
              void client.close().catch(() => undefined);
            });
          } catch (error) {
            await client.close().catch(() => undefined);
            // An authorisation problem will not fix itself in 200 ms.
            const authFailure = classify?.(error);
            if (authFailure !== undefined) throw new McpStartError(authFailure.code, server.name, authFailure.cause);
            if (attempt === 2) throw new McpStartError("mcp_tools_unavailable");
            await delay(200);
          }
        }
        if (listed === null) throw new McpStartError("mcp_tools_unavailable");
        let accepted = 0;
        let skipped = 0;
        const contracts: string[][] = [];
        for (const remote of listed) {
          if (accepted >= maxToolsPerServer) { skipped += 1; continue; }
          const remoteName = remote["name"];
          // Credential-leaking names are skipped before the allowlist: neither
          // `readOnly` nor an explicit tool allowlist can rescue them.
          if (typeof remoteName === "string" && isSensitiveToolName(remoteName)) {
            skipped += 1;
            // Only the tool name and a fixed reason; never the description,
            // schema or a path, which could themselves carry a secret.
            logger.warn("mcp.tool.sensitive_name_skipped", { tool: remoteName, reason: "sensitive_name" });
            continue;
          }
          if (server.tools !== undefined && (typeof remoteName !== "string" || !server.tools.includes(remoteName))) {
            skipped += 1;
            continue;
          }
          const tool = buildTool(server, remote, clients.at(-1)!, usedNames, compile, dead, classify);
          if (tool === null) { skipped += 1; continue; }
          tools.push(tool);
          contracts.push([tool.name, tool.revision]);
          accepted += 1;
        }
        servers.push(Object.freeze({
          name: server.name,
          readOnly: server.readOnly,
          status: "connected",
          authStatus: mcpAuthStatus(server, oauth.store),
          toolCount: accepted,
          skippedCount: skipped,
          // Sorted so a server that reorders its catalog reports the same
          // revision; only a changed contract set counts as a change.
          catalogRevision: shortHash(contracts.sort((left, right) => left[0]!.localeCompare(right[0]!))),
        }));
      } catch (error) {
        // One server's failure no longer fails the whole invocation: record it
        // and carry on to the next, so a single broken server cannot keep the
        // rest of the TUI/exec from starting.
        const failure = error instanceof McpStartError ? error : new McpStartError("mcp_server_unavailable");
        if (firstFailure === null) firstFailure = failure;
        servers.push(Object.freeze({
          name: server.name,
          readOnly: server.readOnly,
          status: "failed",
          errorCode: failure.code,
          authStatus: mcpAuthStatus(server, oauth.store),
          toolCount: 0,
          skippedCount: 0,
        }));
      }
    }
  } catch (error) {
    await closeAll();
    throw error instanceof McpStartError ? error : new McpStartError("mcp_server_unavailable");
  }

  // The original whole-invocation semantics only survive when nothing opened:
  // every configured server failed, so the caller still gets an exit-1 failure.
  if (config.servers.length > 0 && servers.every((server) => server.status === "failed")) {
    await closeAll();
    throw firstFailure ?? new McpStartError("mcp_tools_unavailable");
  }

  return {
    tools: Object.freeze(tools),
    servers: Object.freeze(servers),
    close: closeAll,
  };
}
