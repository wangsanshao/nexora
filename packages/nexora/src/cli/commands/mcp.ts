import { readFileSync, statSync } from "node:fs";

import { McpConfigError, readMcpConfigFile } from "../../application/tools/mcp-config.js";
import type { CommandIo } from "./shared.js";

/**
 * Prints the configured MCP servers without starting them.
 *
 * Status is a read-only inspection: no child process is spawned and no HTTP
 * request is made, so it is safe to run before granting network consent. Only
 * names, kinds, the read-only assertion, timeouts, header names and the allowlist
 * are reported; command lines, environment values, header values and URLs stay
 * hidden because they routinely carry credentials or paths.
 */
export async function runMcpCommand(args: readonly string[], io: CommandIo): Promise<number> {
  if (args[0] !== "status") {
    io.stderr.write("mcp_unknown_command\n");
    return 2;
  }
  let configPath: string | null = null;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--config") {
      const value = args[++index];
      if (!value || value.includes("\0") || configPath !== null) {
        io.stderr.write("mcp_status_invalid_arguments\n");
        return 2;
      }
      configPath = value;
    } else {
      io.stderr.write("mcp_status_invalid_arguments\n");
      return 2;
    }
  }
  if (configPath === null) {
    io.stderr.write("mcp_status_requires_config\n");
    return 2;
  }

  let config;
  try {
    config = readMcpConfigFile(configPath, (filePath) => {
      const stat = statSync(filePath);
      if (!stat.isFile()) throw new Error("not a regular file");
      return { size: stat.size, text: readFileSync(filePath, "utf8") };
    });
  } catch (error) {
    io.stderr.write(`${error instanceof McpConfigError ? error.code : "mcp_config_unreadable"}\n`);
    return 2;
  }

  io.stdout.write(`${JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "mcp_status",
    schemaVersion: config.schemaVersion,
    servers: config.servers.map((server) => ({
      name: server.name,
      kind: server.kind,
      readOnly: server.readOnly,
      timeoutMs: server.timeoutMs,
      tools: server.tools ?? "all",
      ...(server.kind === "http"
        ? { headerNames: Object.keys(server.headers) }
        : { argumentCount: server.args.length, environmentNames: Object.keys(server.env) }),
    })),
  })}\n`);
  return 0;
}
