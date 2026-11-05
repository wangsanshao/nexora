/**
 * MCP server configuration, supplied explicitly per invocation.
 *
 * Servers spawn local processes, so this never comes from project configuration:
 * a repository must not be able to start a command just by being checked out.
 * The file is strict JSON with a closed field set and hard bounds.
 */

export interface McpServerConfig {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Operator assertion that this server only reads. Annotations are not trusted. */
  readonly readOnly: boolean;
  readonly timeoutMs: number;
}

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

/** Parses and validates the explicit MCP configuration document. */
export function parseMcpConfig(value: unknown): McpConfig {
  const document = plainObject(value);
  exactKeys(document, ["schemaVersion", "servers"]);
  if (document["schemaVersion"] !== 1) invalid();
  const rawServers = document["servers"];
  if (!Array.isArray(rawServers) || rawServers.length === 0) invalid();
  if (rawServers.length > mcpLimits.maxServers) limit();

  const servers: McpServerConfig[] = [];
  const names = new Set<string>();
  for (const raw of rawServers) {
    const server = plainObject(raw);
    exactKeys(server, ["name", "command", "args", "env", "readOnly", "timeoutMs"]);

    const name = boundedString(server["name"], 32);
    if (!serverNamePattern.test(name) || names.has(name)) invalid();
    names.add(name);

    const command = boundedString(server["command"], mcpLimits.maxCommandChars);
    const rawArgs: unknown = server["args"] === undefined ? [] : server["args"];
    if (!Array.isArray(rawArgs)) invalid();
    if (rawArgs.length > mcpLimits.maxArgs) limit();
    const parsedArgs: string[] = [];
    for (const arg of rawArgs) parsedArgs.push(boundedString(arg, mcpLimits.maxArgChars));

    const env = server["env"] === undefined ? {} : plainObject(server["env"]);
    if (Object.keys(env).length > mcpLimits.maxEnvEntries) limit();
    const parsedEnv: Record<string, string> = {};
    for (const [key, envValue] of Object.entries(env)) {
      if (!envNamePattern.test(key)) invalid();
      parsedEnv[key] = boundedString(envValue, mcpLimits.maxEnvValueChars);
    }

    const readOnly = server["readOnly"] ?? false;
    if (typeof readOnly !== "boolean") invalid();

    const timeoutMs = server["timeoutMs"] ?? mcpLimits.defaultTimeoutMs;
    if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs)
      || timeoutMs < mcpLimits.minTimeoutMs || timeoutMs > mcpLimits.maxTimeoutMs) invalid();

    servers.push(Object.freeze({
      name,
      command,
      args: Object.freeze(parsedArgs),
      env: Object.freeze(parsedEnv),
      readOnly,
      timeoutMs,
    }));
  }
  return Object.freeze({ schemaVersion: 1, servers: Object.freeze(servers) });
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
