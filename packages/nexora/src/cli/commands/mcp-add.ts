import { randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";

import { discoverOAuthServerInfo } from "@modelcontextprotocol/sdk/client/auth.js";

import { assertConfigDirectory, configurationHome, readConfigLayer } from "../../adapters/config/config-files.js";
import { parseJsonc } from "../../adapters/config/jsonc.js";
import { boundedFetch } from "../../adapters/mcp/bounded-fetch.js";
import { parseConfigDocument } from "../../application/config/schema.js";
import {
  assertEndpoint,
  McpConfigError,
  mcpLimits,
  serverNamePattern,
  spliceMcpServerIntoConfig,
} from "../../application/tools/mcp-config.js";
import type { CommandIo } from "./shared.js";
import type { McpAuthContext } from "./mcp-login.js";

/**
 * `nexora mcp add <name> <url>` and `nexora mcp add <name> --command <cmd> [args...]`.
 *
 * `add` records one server in the user layer (`~/.nexora/config.jsonc`) so the
 * operator no longer hand-edits the JSONC. It makes no business request and
 * starts nothing: for an HTTP server it only performs RFC 9728 well-known
 * metadata discovery (the same path `nexora mcp login` uses internally) to
 * decide whether the server needs OAuth, and records `auth: { type: "oauth" }`
 * when it does. Runtime connections and `nexora mcp login` still require
 * `--allow-mcp-network`; `add` deliberately does not.
 *
 * A server name is overwritten when it already exists (the new entry replaces
 * the old one, byte for byte); the other servers and every other field in the
 * document are preserved exactly.
 *
 * Exit codes: 0 added/updated, 1 the write failed, 2 usage/configuration.
 */

/** How long the one-shot discovery probe may run, per request. */
export const mcpAddDiscoveryTimeoutMs = 5_000;

type ParsedArguments =
  | { readonly ok: true; readonly name: string; readonly kind: "http"; readonly url: string }
  | { readonly ok: true; readonly name: string; readonly kind: "stdio"; readonly command: string; readonly args: readonly string[] }
  | { readonly ok: false };

/** One positional name, then either one positional URL or `--command <cmd> [args...]`. */
function parseArguments(args: readonly string[]): ParsedArguments {
  const name = args[0];
  if (name === undefined || name.startsWith("-") || args.length < 2) return { ok: false };
  if (args[1] === "--command") {
    const command = args[2];
    if (command === undefined || command.startsWith("-") || command.includes("\0")) return { ok: false };
    const rest = args.slice(3);
    if (rest.some((arg) => arg.includes("\0"))) return { ok: false };
    return { ok: true, name, kind: "stdio", command, args: rest };
  }
  const url = args[1]!;
  if (url.startsWith("-") || url.includes("\0") || args.length !== 2) return { ok: false };
  return { ok: true, name, kind: "http", url };
}

function normalizeUrl(url: string): string | undefined {
  if (url.length === 0 || url.length > mcpLimits.maxUrlChars || url.includes("\0")) return undefined;
  try {
    return assertEndpoint(url);
  } catch {
    return undefined;
  }
}

function validCommand(command: string, args: readonly string[]): boolean {
  return command.length > 0 && command.length <= mcpLimits.maxCommandChars && !command.includes("\0")
    && args.length <= mcpLimits.maxArgs
    && args.every((arg) => arg.length > 0 && arg.length <= mcpLimits.maxArgChars && !arg.includes("\0"));
}

/**
 * True when the server advertises OAuth through its Protected Resource Metadata
 * (RFC 9728 well-known, or the well-known path derived from the server URL).
 * A failed or absent discovery means "no OAuth detected", never an error: `add`
 * records the server either way.
 */
async function discoverOAuth(serverUrl: string, timeoutMs: number): Promise<boolean> {
  try {
    const info = await discoverOAuthServerInfo(serverUrl, { fetchFn: boundedFetch(timeoutMs) });
    return info.resourceMetadata !== undefined;
  } catch {
    return false;
  }
}

interface ReadUserConfig {
  readonly home: string;
  readonly text: string | null;
}

/** Resolves and reads the user config layer; `text` is null when no config file exists. */
function readUserConfig(homeDirectory: string | undefined): ReadUserConfig {
  let home: string;
  try {
    home = configurationHome(homeDirectory);
  } catch {
    throw new McpConfigError("mcp_config_unreadable");
  }
  let layer;
  try {
    layer = readConfigLayer(home, true);
  } catch {
    throw new McpConfigError("mcp_config_unreadable");
  }
  if (layer === null) return { home, text: null };
  if (layer.name === "config.toml") throw new Error("mcp_add_config_toml_unsupported");
  return { home, text: layer.snapshot.text };
}

/** Validates the spliced document the same way the reader does (JSONC + full config schema). */
function validateConfigText(text: string): void {
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch {
    throw new McpConfigError("mcp_config_invalid");
  }
  try {
    parseConfigDocument(parsed);
  } catch {
    throw new McpConfigError("mcp_config_invalid");
  }
}

function ensureConfigDirectory(home: string): string {
  const directory = path.join(home, ".nexora");
  try {
    assertConfigDirectory(directory, true);
    return directory;
  } catch (error) {
    const missing = typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
    if (!missing) throw new McpConfigError("mcp_config_write_failed");
  }
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch {
    throw new McpConfigError("mcp_config_write_failed");
  }
  return directory;
}

/** Atomic write: a private temp file (0600) in the same directory, fsync, then rename over the target. */
function writeConfigFile(directory: string, text: string): string {
  const filePath = path.join(directory, "config.jsonc");
  const temporary = path.join(directory, `.config-${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    writeSync(fd, text);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, filePath);
  } catch {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temporary); } catch { /* the temp file may not exist */ }
    throw new McpConfigError("mcp_config_write_failed");
  }
  return filePath;
}

function alreadyConfigured(text: string, name: string): boolean {
  try {
    const document = parseConfigDocument(parseJsonc(text));
    return document.mcp?.servers.some((server) => server.name === name) ?? false;
  } catch {
    return false;
  }
}

interface WriteResult {
  readonly configPath: string;
  readonly replaced: boolean;
}

function writeServer(homeDirectory: string | undefined, name: string, server: Readonly<Record<string, unknown>>): WriteResult {
  const read = readUserConfig(homeDirectory);
  const base = read.text ?? '{ "schemaVersion": 1 }\n';
  const spliced = spliceMcpServerIntoConfig(base, name, server);
  validateConfigText(spliced);
  const directory = ensureConfigDirectory(read.home);
  const configPath = writeConfigFile(directory, spliced);
  return { configPath, replaced: read.text !== null && alreadyConfigured(read.text, name) };
}

function usage(io: CommandIo, code: string): number {
  io.stderr.write(`${code}\n`);
  return 2;
}

export async function runMcpAdd(args: readonly string[], io: CommandIo, context: McpAuthContext): Promise<number> {
  const parsed = parseArguments(args);
  if (!parsed.ok) return usage(io, "mcp_add_invalid_arguments");
  if (!serverNamePattern.test(parsed.name)) return usage(io, "mcp_add_invalid_name");

  let server: Record<string, unknown>;
  let httpUrl: string | undefined;
  if (parsed.kind === "http") {
    httpUrl = normalizeUrl(parsed.url);
    if (httpUrl === undefined) return usage(io, "mcp_add_invalid_url");
    server = { name: parsed.name, url: httpUrl };
  } else {
    if (!validCommand(parsed.command, parsed.args)) return usage(io, "mcp_add_invalid_command");
    server = { name: parsed.name, command: parsed.command, ...(parsed.args.length === 0 ? {} : { args: parsed.args }) };
  }

  const oauth = httpUrl !== undefined && await discoverOAuth(httpUrl, mcpAddDiscoveryTimeoutMs);
  if (oauth) server = { ...server, auth: { type: "oauth" } };

  let result: WriteResult;
  try {
    result = writeServer(context.configuration?.homeDirectory, parsed.name, server);
  } catch (error) {
    if (error instanceof McpConfigError) {
      io.stderr.write(`${error.code}\n`);
      return error.code === "mcp_config_write_failed" ? 1 : 2;
    }
    if (error instanceof Error && error.message === "mcp_add_config_toml_unsupported") {
      io.stderr.write("mcp_add_config_toml_unsupported\n");
      return 2;
    }
    io.stderr.write("mcp_config_write_failed\n");
    return 1;
  }

  io.stdout.write(`${JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "mcp_add",
    server: parsed.name,
    kind: parsed.kind,
    ...(parsed.kind === "http" ? { auth: oauth ? "oauth" : "none" } : {}),
    replaced: result.replaced,
    configPath: result.configPath,
  })}\n`);
  if (oauth) {
    io.stderr.write(`Added ${parsed.name}; it requires OAuth. Authorize it with: nexora mcp login ${parsed.name} --allow-mcp-network\n`);
  }
  if (parsed.kind === "http") {
    io.stderr.write(`Connecting to ${parsed.name} at runtime still requires --allow-mcp-network.\n`);
  }
  return 0;
}
