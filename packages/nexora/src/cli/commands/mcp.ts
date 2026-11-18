import { readFileSync, statSync } from "node:fs";

import { deriveMcpOAuthKey, McpOAuthStore } from "../../adapters/mcp/oauth/oauth-store.js";
import { isOAuthServer } from "../../adapters/mcp/oauth/oauth-transport.js";
import { McpConfigError, readMcpConfigFile, summarizeMcpServers } from "../../application/tools/mcp-config.js";
import type { CommandIo } from "./shared.js";

/**
 * Prints the configured MCP servers without starting them.
 *
 * Status is a read-only inspection: no child process is spawned and no HTTP
 * request is made, so it is safe to run before granting network consent. Only
 * names, kinds, the read-only assertion, timeouts, header names and the allowlist
 * are reported; command lines, environment values, header values and URLs stay
 * hidden because they routinely carry credentials or paths.
 *
 * `authStatus` is `none` (no OAuth configured), `needs-login` or
 * `authenticated`, decided by looking at the local credential file only. The
 * status never makes a request and never prints a token, a refresh token or any
 * other credential field; `clientId` and `scope` are configuration, not secrets.
 */
export async function runMcpCommand(args: readonly string[], io: CommandIo, homeDirectory?: string): Promise<number> {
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

  const store = new McpOAuthStore(homeDirectory === undefined ? {} : { homeDirectory });
  io.stdout.write(`${JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "mcp_status",
    schemaVersion: config.schemaVersion,
    servers: summarizeMcpServers(config.servers, (server) => {
      if (!isOAuthServer(server)) return "none";
      return store.loginState(deriveMcpOAuthKey(server.name, server.url));
    }),
  })}\n`);
  return 0;
}
