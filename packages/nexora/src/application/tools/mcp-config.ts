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
  /** Per-tool timeout in milliseconds. Codex spells this `tool_timeout_sec` in seconds; nexora keeps ms. */
  readonly timeoutMs: number;
  /** Optional allowlist of remote tool names; absent means every tool is exposed. */
  readonly tools?: readonly string[];
  /** Optional list of remote tool names to disable at registration; absent means nothing is disabled. */
  readonly disabledTools?: readonly string[];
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
  | "mcp_config_limit_exceeded"
  | "mcp_config_write_failed";

export class McpConfigError extends Error {
  readonly code: McpConfigErrorCode;

  constructor(code: McpConfigErrorCode) {
    super(`MCP configuration rejected: ${code}`);
    this.name = "McpConfigError";
    this.code = code;
  }
}

/** Server names: at most 32 chars, lowercase start, `[a-z0-9_-]` after. Shared by `mcp add`. */
export const serverNamePattern = /^[a-z][a-z0-9_-]{0,31}$/;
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
export function assertEndpoint(url: string): string {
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

/**
 * A list of remote tool names (`tools` allowlist or `disabledTools` disable
 * list). Entries are the raw MCP tool names, not the namespaced router names.
 * Duplicates are an error (matching the allowlist); empty entries and names
 * over 128 chars are rejected.
 */
function parseToolNameList(value: unknown): readonly string[] | undefined {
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

  const tools = parseToolNameList(server["tools"]);
  const disabledTools = parseToolNameList(server["disabledTools"]);

  // `kind` (and its `type` alias) is accepted so a document already normalised
  // by this function can be parsed again (layered config resolves and
  // re-parses), but it may not contradict the transport the fields describe.
  // `type` is the industry-standard key (Claude Code / Cursor); it folds onto
  // `kind`, and the normalised result only ever carries `kind`.
  const kind = server["kind"];
  const type = server["type"];
  for (const value of [kind, type]) {
    if (value !== undefined && value !== "stdio" && value !== "http") invalid();
  }
  if (kind !== undefined && type !== undefined && kind !== type) invalid();

  const hasCommand = server["command"] !== undefined;
  const hasUrl = server["url"] !== undefined;
  if (hasCommand === hasUrl) invalid();
  const explicitKind = kind ?? type;
  if (explicitKind !== undefined && explicitKind !== (hasCommand ? "stdio" : "http")) invalid();

  if (hasCommand) {
    exactKeys(server, ["kind", "type", "name", "command", "args", "env", "readOnly", "timeoutMs", "tools", "disabledTools"]);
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
      ...(disabledTools === undefined ? {} : { disabledTools }),
    });
  }

  exactKeys(server, ["kind", "type", "name", "url", "headers", "auth", "readOnly", "timeoutMs", "tools", "disabledTools"]);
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
    ...(disabledTools === undefined ? {} : { disabledTools }),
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
  authStatus?: (server: McpServerConfig) => McpAuthStatus,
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
      }
      : { argumentCount: server.args.length, environmentNames: Object.keys(server.env) }),
    ...(authStatus === undefined ? {} : { authStatus: authStatus(server) }),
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

// ---------------------------------------------------------------------------
// Config write-back (`nexora mcp add`): a JSONC-preserving, position-aware
// splice. The user document is edited in place so every other field, comment
// and byte stays untouched; only the target server entry (or the array tail)
// changes. This module is pure: it never touches the filesystem.
// ---------------------------------------------------------------------------

const maxJsoncDepth = 32;

function isJsoncDigit(character: string | undefined): boolean {
  return character !== undefined && character >= "0" && character <= "9";
}

/** Skips whitespace and line/block comments; the scanner is comment-tolerant like the reader. */
function skipJsoncTrivia(text: string, offset: number): number {
  while (offset < text.length) {
    const character = text[offset];
    if (character === " " || character === "\t" || character === "\n" || character === "\r") {
      offset += 1;
    } else if (character === "/" && text[offset + 1] === "/") {
      offset += 2;
      while (offset < text.length && text[offset] !== "\n" && text[offset] !== "\r") offset += 1;
    } else if (character === "/" && text[offset + 1] === "*") {
      offset += 2;
      while (offset < text.length && !(text[offset] === "*" && text[offset + 1] === "/")) offset += 1;
      if (offset >= text.length) invalid();
      offset += 2;
    } else {
      return offset;
    }
  }
  return offset;
}

function scanJsoncString(text: string, offset: number): { readonly end: number; readonly value: string } {
  // `offset` is at the opening quote.
  let cursor = offset + 1;
  let output = "";
  while (cursor < text.length) {
    const character = text[cursor]!;
    cursor += 1;
    if (character === '"') return { end: cursor, value: output };
    if (character.charCodeAt(0) < 0x20) invalid();
    if (character !== "\\") {
      output += character;
      continue;
    }
    const escaped = text[cursor];
    cursor += 1;
    switch (escaped) {
      case '"': case "\\": case "/": output += escaped; break;
      case "b": output += "\b"; break;
      case "f": output += "\f"; break;
      case "n": output += "\n"; break;
      case "r": output += "\r"; break;
      case "t": output += "\t"; break;
      case "u": {
        let code = 0;
        for (let index = 0; index < 4; index += 1) {
          const digit = text[cursor]?.charCodeAt(0);
          if (digit === undefined) invalid();
          let value: number;
          if (digit >= 48 && digit <= 57) value = digit - 48;
          else if (digit >= 65 && digit <= 70) value = digit - 65 + 10;
          else if (digit >= 97 && digit <= 102) value = digit - 97 + 10;
          else invalid();
          code = code * 16 + value;
          cursor += 1;
        }
        output += String.fromCharCode(code);
        break;
      }
      default: invalid();
    }
  }
  return invalid();
}

function scanJsoncNumber(text: string, offset: number): { readonly end: number; readonly value: number } {
  const start = offset;
  if (text[offset] === "-") offset += 1;
  if (text[offset] === "0") {
    offset += 1;
  } else {
    if (!isJsoncDigit(text[offset]) || text[offset] === "0") invalid();
    while (isJsoncDigit(text[offset])) offset += 1;
  }
  if (text[offset] === ".") {
    offset += 1;
    if (!isJsoncDigit(text[offset])) invalid();
    while (isJsoncDigit(text[offset])) offset += 1;
  }
  if (text[offset] === "e" || text[offset] === "E") {
    offset += 1;
    if (text[offset] === "+" || text[offset] === "-") offset += 1;
    if (!isJsoncDigit(text[offset])) invalid();
    while (isJsoncDigit(text[offset])) offset += 1;
  }
  const value = Number(text.slice(start, offset));
  if (!Number.isFinite(value)) invalid();
  return { end: offset, value };
}

function scanJsoncObject(text: string, offset: number, depth: number): { readonly end: number; readonly value: Record<string, unknown> } {
  // `offset` is just after the opening `{`.
  const output: Record<string, unknown> = {};
  offset = skipJsoncTrivia(text, offset);
  if (text[offset] === "}") return { end: offset + 1, value: output };
  while (true) {
    offset = skipJsoncTrivia(text, offset);
    const key = scanJsoncString(text, offset);
    if (key.value === "__proto__" || key.value === "constructor" || key.value === "prototype") invalid();
    offset = skipJsoncTrivia(text, key.end);
    if (text[offset] !== ":") invalid();
    offset += 1;
    const scanned = scanJsoncValue(text, offset, depth);
    output[key.value] = scanned.value;
    offset = skipJsoncTrivia(text, scanned.end);
    if (text[offset] === "}") return { end: offset + 1, value: output };
    if (text[offset] !== ",") invalid();
    offset += 1;
    offset = skipJsoncTrivia(text, offset);
    if (text[offset] === "}") return { end: offset + 1, value: output };
  }
}

function scanJsoncArray(text: string, offset: number, depth: number): { readonly end: number; readonly value: unknown[] } {
  // `offset` is just after the opening `[`.
  const output: unknown[] = [];
  offset = skipJsoncTrivia(text, offset);
  if (text[offset] === "]") return { end: offset + 1, value: output };
  while (true) {
    offset = skipJsoncTrivia(text, offset);
    const scanned = scanJsoncValue(text, offset, depth);
    output.push(scanned.value);
    offset = skipJsoncTrivia(text, scanned.end);
    if (text[offset] === "]") return { end: offset + 1, value: output };
    if (text[offset] !== ",") invalid();
    offset += 1;
    offset = skipJsoncTrivia(text, offset);
    if (text[offset] === "]") return { end: offset + 1, value: output };
  }
}

function scanJsoncValue(text: string, offset: number, depth: number): { readonly end: number; readonly value: unknown } {
  offset = skipJsoncTrivia(text, offset);
  const character = text[offset];
  if (character === "{" || character === "[") {
    if (depth >= maxJsoncDepth) invalid();
    offset += 1;
    return character === "{" ? scanJsoncObject(text, offset, depth + 1) : scanJsoncArray(text, offset, depth + 1);
  }
  if (character === '"') return scanJsoncString(text, offset);
  if (character === "-" || isJsoncDigit(character)) return scanJsoncNumber(text, offset);
  for (const [keyword, value] of [["true", true], ["false", false], ["null", null]] as const) {
    if (text.startsWith(keyword, offset)) return { end: offset + keyword.length, value };
  }
  return invalid();
}

interface LocatedServerElement {
  readonly start: number;
  readonly end: number;
  readonly name: string | undefined;
}

interface LocatedServersArray {
  readonly open: number;
  readonly close: number;
  readonly elements: readonly LocatedServerElement[];
}

function readElementName(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const name = (value as Record<string, unknown>)["name"];
  return typeof name === "string" ? name : undefined;
}

/** Scans the `servers` array whose opening bracket is at `offset` (after trivia). */
function scanServersArray(text: string, offset: number): LocatedServersArray {
  offset = skipJsoncTrivia(text, offset);
  if (text[offset] !== "[") invalid();
  const open = offset;
  offset += 1;
  const elements: LocatedServerElement[] = [];
  offset = skipJsoncTrivia(text, offset);
  if (text[offset] === "]") return { open, close: offset, elements };
  while (true) {
    offset = skipJsoncTrivia(text, offset);
    const start = offset;
    const scanned = scanJsoncValue(text, offset, 0);
    elements.push({ start, end: scanned.end, name: readElementName(scanned.value) });
    offset = skipJsoncTrivia(text, scanned.end);
    if (text[offset] === "]") return { open, close: offset, elements };
    if (text[offset] !== ",") invalid();
    offset += 1;
    offset = skipJsoncTrivia(text, offset);
    if (text[offset] === "]") return { open, close: offset, elements };
  }
}

/** Scans the `mcp` object whose opening brace is at `offset`, returning its `servers` array. */
function locateServersWithinMcp(text: string, offset: number): LocatedServersArray {
  offset = skipJsoncTrivia(text, offset);
  if (text[offset] !== "{") invalid();
  offset += 1;
  offset = skipJsoncTrivia(text, offset);
  if (text[offset] === "}") invalid();
  while (true) {
    offset = skipJsoncTrivia(text, offset);
    const key = scanJsoncString(text, offset);
    offset = skipJsoncTrivia(text, key.end);
    if (text[offset] !== ":") invalid();
    offset += 1;
    if (key.value === "servers") return scanServersArray(text, offset);
    offset = scanJsoncValue(text, offset, 0).end;
    offset = skipJsoncTrivia(text, offset);
    if (text[offset] === "}") invalid();
    if (text[offset] !== ",") invalid();
    offset += 1;
    offset = skipJsoncTrivia(text, offset);
  }
}

/** Finds the user document's `mcp.servers` array, or undefined when there is no `mcp` key. */
function locateServersArray(text: string): LocatedServersArray | undefined {
  let offset = skipJsoncTrivia(text, 0);
  if (text[offset] !== "{") invalid();
  offset += 1;
  offset = skipJsoncTrivia(text, offset);
  if (text[offset] === "}") return undefined;
  while (true) {
    offset = skipJsoncTrivia(text, offset);
    const key = scanJsoncString(text, offset);
    offset = skipJsoncTrivia(text, key.end);
    if (text[offset] !== ":") invalid();
    offset += 1;
    if (key.value === "mcp") return locateServersWithinMcp(text, offset);
    offset = scanJsoncValue(text, offset, 0).end;
    offset = skipJsoncTrivia(text, offset);
    if (text[offset] === "}") return undefined;
    if (text[offset] !== ",") invalid();
    offset += 1;
    offset = skipJsoncTrivia(text, offset);
    if (text[offset] === "}") return undefined;
  }
}

/** Where to insert a new top-level key, and the comma separator to prepend (empty when a trailing comma already separates). */
function topLevelInsertPoint(text: string): { readonly insertAt: number; readonly comma: string } {
  let offset = skipJsoncTrivia(text, 0);
  if (text[offset] !== "{") invalid();
  offset += 1;
  offset = skipJsoncTrivia(text, offset);
  if (text[offset] === "}") return { insertAt: offset, comma: "" };
  while (true) {
    offset = skipJsoncTrivia(text, offset);
    const key = scanJsoncString(text, offset);
    offset = skipJsoncTrivia(text, key.end);
    if (text[offset] !== ":") invalid();
    offset += 1;
    const scanned = scanJsoncValue(text, offset, 0);
    offset = skipJsoncTrivia(text, scanned.end);
    if (text[offset] === "}") return { insertAt: scanned.end, comma: ", " };
    if (text[offset] !== ",") invalid();
    offset = skipJsoncTrivia(text, offset + 1);
    if (text[offset] === "}") return { insertAt: offset, comma: "" };
  }
}

/** Appends the serialized server just before the array's closing bracket, preserving the other elements byte for byte. */
function appendServerElement(text: string, located: LocatedServersArray, serialized: string): string {
  const { elements, close } = located;
  if (elements.length === 0) return text.slice(0, close) + serialized + text.slice(close);
  const last = elements[elements.length - 1]!;
  const hasTrailingComma = text[skipJsoncTrivia(text, last.end)] === ",";
  return text.slice(0, close) + (hasTrailingComma ? serialized : `, ${serialized}`) + text.slice(close);
}

/**
 * Adds (or overwrites) one server in a user-config JSONC document while leaving
 * every other byte — fields, comments, formatting, unrelated servers — untouched.
 * The new server is serialized compactly; existing entries keep their exact text.
 *
 * Throws `McpConfigError("mcp_config_invalid")` when the document is not a valid
 * JSONC object. This is a pure transformation; it does not validate the full
 * configuration schema (callers re-parse the result for that).
 */
export function spliceMcpServerIntoConfig(text: string, serverName: string, server: Readonly<Record<string, unknown>>): string {
  const serialized = JSON.stringify(server);
  const located = locateServersArray(text);
  if (located === undefined) {
    const point = topLevelInsertPoint(text);
    const insertion = `${point.comma}"mcp": {"servers": [${serialized}]}`;
    return text.slice(0, point.insertAt) + insertion + text.slice(point.insertAt);
  }
  const index = located.elements.findIndex((element) => element.name === serverName);
  if (index === -1) return appendServerElement(text, located, serialized);
  const element = located.elements[index]!;
  return text.slice(0, element.start) + serialized + text.slice(element.end);
}
