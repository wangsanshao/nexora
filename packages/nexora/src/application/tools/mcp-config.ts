/**
 * MCP server configuration, supplied explicitly per invocation.
 *
 * Servers either spawn a local process or receive repository data over HTTP, so
 * this never comes from project configuration: a repository must not be able to
 * start a command or exfiltrate content just by being checked out. The document
 * is strict JSON with a closed field set and hard bounds.
 */

export interface McpServerBaseConfig {
  readonly name: string;
  /** Operator assertion that this server only reads. Annotations are not trusted. */
  readonly readOnly: boolean;
  readonly timeoutMs: number;
  /** Optional allowlist of remote tool names; absent means every tool is exposed. */
  readonly tools?: readonly string[];
}

export interface McpStdioServerConfig extends McpServerBaseConfig {
  readonly kind: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/**
 * OAuth 2.1 authorization for a Streamable HTTP server (MCP Authorization
 * 2025-11-25). Nothing secret lives here: tokens are kept in the credential
 * store (`adapters/mcp/oauth`) and never in configuration. `clientId` names a
 * pre-registered public client; without it the client registers dynamically.
 */
export interface McpOAuthConfig {
  readonly type: "oauth";
  readonly clientId?: string;
  readonly scope?: string;
  /** Fixed loopback port for the login callback; absent means an ephemeral port. */
  readonly callbackPort?: number;
}

export interface McpHttpServerConfig extends McpServerBaseConfig {
  readonly kind: "http";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Only user configuration and `--mcp-config` can carry this; project layers cannot declare `mcp` at all. */
  readonly auth?: McpOAuthConfig;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface McpConfig {
  readonly schemaVersion: 1;
  readonly servers: readonly McpServerConfig[];
}

export const mcpLimits = Object.freeze({
  maxServers: 8,
  maxArgs: 32,
  maxArgChars: 512,
  maxEnvEntries: 32,
  maxEnvValueChars: 2_048,
  maxCommandChars: 1_024,
  maxUrlChars: 2_048,
  maxHeaders: 16,
  maxHeaderValueChars: 2_048,
  maxClientIdChars: 256,
  maxScopeChars: 512,
  minCallbackPort: 1_024,
  maxCallbackPort: 65_535,
  maxToolAllowlist: 64,
  maxConfigBytes: 65_536,
  minTimeoutMs: 1_000,
  maxTimeoutMs: 120_000,
  defaultTimeoutMs: 30_000,
});

export type McpConfigErrorCode =
  | "mcp_config_unreadable"
  | "mcp_config_invalid"
  | "mcp_config_limit_exceeded";

export class McpConfigError extends Error {
  readonly code: McpConfigErrorCode;

  constructor(code: McpConfigErrorCode) {
    super(`MCP configuration rejected: ${code}`);
    this.name = "McpConfigError";
    this.code = code;
  }
}

const serverNamePattern = /^[a-z][a-z0-9_-]{0,31}$/;
const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const headerNamePattern = /^[A-Za-z0-9-]{1,64}$/;
const toolNamePattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function invalid(): never {
  throw new McpConfigError("mcp_config_invalid");
}

function limit(): never {
  throw new McpConfigError("mcp_config_limit_exceeded");
}

function plainObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid();
  }
}

function boundedString(value: unknown, maxChars: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxChars || value.includes("\0")) invalid();
  return value;
}

/** Plain http is only acceptable for a loopback endpoint, never a remote host. */
function assertEndpoint(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return invalid();
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") invalid();
  if (parsed.username !== "" || parsed.password !== "") invalid();
  if (parsed.hash !== "") invalid();
  if (parsed.protocol === "http:" && !loopbackHosts.has(parsed.hostname)) invalid();
  return parsed.toString();
}

function parseHeaders(value: unknown): Readonly<Record<string, string>> {
  const headers = value === undefined ? {} : plainObject(value);
  if (Object.keys(headers).length > mcpLimits.maxHeaders) limit();
  const parsed: Record<string, string> = {};
  for (const [key, headerValue] of Object.entries(headers)) {
    if (!headerNamePattern.test(key)) invalid();
    if (typeof headerValue !== "string" || headerValue.length === 0
      || headerValue.length > mcpLimits.maxHeaderValueChars
      || /[\r\n\0]/.test(headerValue)) invalid();
    parsed[key] = headerValue;
  }
  return Object.freeze(parsed);
}

/** RFC 6749 scope-token: printable ASCII without space, quote or backslash. */
const scopePattern = /^[\x21\x23-\x5B\x5D-\x7E]+(?: [\x21\x23-\x5B\x5D-\x7E]+)*$/;
const clientIdPattern = /^[\x21-\x7E]+$/;

function parseAuth(value: unknown, headers: Readonly<Record<string, string>>): McpOAuthConfig {
  const auth = plainObject(value);
  exactKeys(auth, ["type", "clientId", "scope", "callbackPort"]);
  if (auth["type"] !== "oauth") invalid();
  // A static Authorization header would silently compete with the OAuth token.
  if (Object.keys(headers).some((name) => name.toLowerCase() === "authorization")) invalid();

  let clientId: string | undefined;
  if (auth["clientId"] !== undefined) {
    clientId = boundedString(auth["clientId"], mcpLimits.maxClientIdChars);
    if (!clientIdPattern.test(clientId)) invalid();
  }
  let scope: string | undefined;
  if (auth["scope"] !== undefined) {
    scope = boundedString(auth["scope"], mcpLimits.maxScopeChars);
    if (!scopePattern.test(scope)) invalid();
  }
  let callbackPort: number | undefined;
  if (auth["callbackPort"] !== undefined) {
    const port = auth["callbackPort"];
    if (typeof port !== "number" || !Number.isSafeInteger(port)
      || port < mcpLimits.minCallbackPort || port > mcpLimits.maxCallbackPort) invalid();
    callbackPort = port;
  }
  return Object.freeze({
    type: "oauth" as const,
    ...(clientId === undefined ? {} : { clientId }),
    ...(scope === undefined ? {} : { scope }),
    ...(callbackPort === undefined ? {} : { callbackPort }),
  });
}

function parseToolAllowlist(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) invalid();
  if (value.length > mcpLimits.maxToolAllowlist) limit();
  const names: string[] = [];
  for (const entry of value) {
    const name = boundedString(entry, 128);
    if (!toolNamePattern.test(name) || names.includes(name)) invalid();
    names.push(name);
  }
  return Object.freeze(names);
}

function parseServer(raw: unknown, names: Set<string>): McpServerConfig {
  const server = plainObject(raw);
  const name = boundedString(server["name"], 32);
  if (!serverNamePattern.test(name) || names.has(name)) invalid();
  names.add(name);

  const readOnly = server["readOnly"] ?? false;
  if (typeof readOnly !== "boolean") invalid();

  const timeoutMs = server["timeoutMs"] ?? mcpLimits.defaultTimeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs)
    || timeoutMs < mcpLimits.minTimeoutMs || timeoutMs > mcpLimits.maxTimeoutMs) invalid();

  const tools = parseToolAllowlist(server["tools"]);

  // `kind` is accepted so a document already normalised by this function can be
  // parsed again (layered config resolves and re-parses), but it may not
  // contradict the transport the fields describe.
  const kind = server["kind"];
  if (kind !== undefined && kind !== "stdio" && kind !== "http") invalid();

  const hasCommand = server["command"] !== undefined;
  const hasUrl = server["url"] !== undefined;
  if (hasCommand === hasUrl) invalid();
  if (kind !== undefined && kind !== (hasCommand ? "stdio" : "http")) invalid();

  if (hasCommand) {
    exactKeys(server, ["kind", "name", "command", "args", "env", "readOnly", "timeoutMs", "tools"]);
    const command = boundedString(server["command"], mcpLimits.maxCommandChars);
    const rawArgs: unknown = server["args"] === undefined ? [] : server["args"];
    if (!Array.isArray(rawArgs)) invalid();
    if (rawArgs.length > mcpLimits.maxArgs) limit();
    const args: string[] = [];
    for (const arg of rawArgs) args.push(boundedString(arg, mcpLimits.maxArgChars));

    const env = server["env"] === undefined ? {} : plainObject(server["env"]);
    if (Object.keys(env).length > mcpLimits.maxEnvEntries) limit();
    const parsedEnv: Record<string, string> = {};
    for (const [key, envValue] of Object.entries(env)) {
      if (!envNamePattern.test(key)) invalid();
      parsedEnv[key] = boundedString(envValue, mcpLimits.maxEnvValueChars);
    }

    return Object.freeze({
      kind: "stdio" as const,
      name,
      command,
      args: Object.freeze(args),
      env: Object.freeze(parsedEnv),
      readOnly,
      timeoutMs,
      ...(tools === undefined ? {} : { tools }),
    });
  }

  exactKeys(server, ["kind", "name", "url", "headers", "auth", "readOnly", "timeoutMs", "tools"]);
  const url = assertEndpoint(boundedString(server["url"], mcpLimits.maxUrlChars));
  const headers = parseHeaders(server["headers"]);
  const auth = server["auth"] === undefined ? undefined : parseAuth(server["auth"], headers);
  return Object.freeze({
    kind: "http" as const,
    name,
    url,
    headers,
    ...(auth === undefined ? {} : { auth }),
    readOnly,
    timeoutMs,
    ...(tools === undefined ? {} : { tools }),
  });
}

/** Parses and validates the explicit MCP configuration document. */
export function parseMcpConfig(value: unknown): McpConfig {
  const document = plainObject(value);
  exactKeys(document, ["schemaVersion", "servers"]);
  if (document["schemaVersion"] !== 1) invalid();
  const rawServers = document["servers"];
  if (!Array.isArray(rawServers) || rawServers.length === 0) invalid();
  if (rawServers.length > mcpLimits.maxServers) limit();

  const names = new Set<string>();
  const servers = rawServers.map((raw) => parseServer(raw, names));
  return Object.freeze({ schemaVersion: 1, servers: Object.freeze(servers) });
}

/** True when the configuration includes any network transport. */
export function hasNetworkTransport(config: McpConfig): boolean {
  return config.servers.some((server) => server.kind === "http");
}

/**
 * Servers as they may be shown: names, kind, the read-only assertion, timeout,
 * allowlist and the *names* of environment variables and headers. Command lines,
 * URLs and every value stay hidden because they routinely carry credentials.
 */
export type McpAuthStatus = "none" | "needs-login" | "authenticated";

/**
 * `authStatus` is supplied by callers that may look at the credential store
 * (`mcp status`); without it an OAuth server reports only that it uses OAuth
 * (and the non-secret `clientId`/`scope` it was configured with).
 * Tokens are never an input here, only the resulting status word.
 */
export function summarizeMcpServers(
  servers: readonly McpServerConfig[],
  authStatus?: (server: McpHttpServerConfig) => McpAuthStatus,
): readonly Record<string, unknown>[] {
  return servers.map((server) => ({
    name: server.name,
    kind: server.kind,
    readOnly: server.readOnly,
    timeoutMs: server.timeoutMs,
    tools: server.tools ?? "all",
    ...(server.kind === "http"
      ? {
        headerNames: Object.keys(server.headers),
        ...(server.auth === undefined ? {} : {
          auth: "oauth",
          ...(server.auth.clientId === undefined ? {} : { clientId: server.auth.clientId }),
          ...(server.auth.scope === undefined ? {} : { scope: server.auth.scope }),
        }),
        ...(authStatus === undefined ? {} : { authStatus: authStatus(server) }),
      }
      : { argumentCount: server.args.length, environmentNames: Object.keys(server.env) }),
  }));
}

/** True when the configuration needs the credential store (any OAuth server). */
export function hasOAuthServer(config: McpConfig): boolean {
  return config.servers.some((server) => server.kind === "http" && server.auth !== undefined);
}

/** Reads the explicit config file with a byte cap before parsing. */
export function readMcpConfigFile(filePath: string, readFile: (path: string) => { readonly size: number; readonly text: string }): McpConfig {
  let file: { readonly size: number; readonly text: string };
  try {
    file = readFile(filePath);
  } catch {
    throw new McpConfigError("mcp_config_unreadable");
  }
  if (file.size > mcpLimits.maxConfigBytes) throw new McpConfigError("mcp_config_limit_exceeded");
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text) as unknown;
  } catch {
    throw new McpConfigError("mcp_config_invalid");
  }
  return parseMcpConfig(parsed);
}
