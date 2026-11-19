import { mcpAuthStatus } from "../../adapters/mcp/oauth/mcp-auth-status.js";
import { McpOAuthStore } from "../../adapters/mcp/oauth/oauth-store.js";
import { McpConfigError, summarizeMcpServers } from "../../application/tools/mcp-config.js";
import { readMcpConfigDocument } from "../mcp-invocation.js";
import { runMcpAdd } from "./mcp-add.js";
import { runMcpLogin, runMcpLogout, type McpAuthContext } from "./mcp-login.js";
import type { CommandIo } from "./shared.js";

/**
 * `mcp status | login | logout | add`. Login and logout live in `mcp-login.ts`;
 * `add` lives in `mcp-add.ts`.
 *
 * Status prints the configured MCP servers without starting them.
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
export async function runMcpCommand(args: readonly string[], io: CommandIo, context: McpAuthContext): Promise<number> {
  if (args[0] === "login") return runMcpLogin(args.slice(1), io, context);
  if (args[0] === "logout") return runMcpLogout(args.slice(1), io, context);
  if (args[0] === "add") return runMcpAdd(args.slice(1), io, context);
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
    config = readMcpConfigDocument(configPath);
  } catch (error) {
    io.stderr.write(`${error instanceof McpConfigError ? error.code : "mcp_config_unreadable"}\n`);
    return 2;
  }

  const homeDirectory = context.configuration?.homeDirectory;
  const store = new McpOAuthStore(homeDirectory === undefined ? {} : { homeDirectory });
  io.stdout.write(`${JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "mcp_status",
    schemaVersion: config.schemaVersion,
    servers: summarizeMcpServers(config.servers, (server) => mcpAuthStatus(server, store)),
  })}\n`);
  return 0;
}
