import { readFileSync, statSync } from "node:fs";

import { mcpOAuthErrorCodes } from "../adapters/mcp/oauth/oauth-errors.js";
import { McpOAuthStore } from "../adapters/mcp/oauth/oauth-store.js";
import { McpStartError, openMcpTools, type McpToolSource } from "../adapters/mcp/stdio-mcp-tool-source.js";
import { McpConfigError, hasNetworkTransport, readMcpConfigFile, type McpConfig } from "../application/tools/mcp-config.js";
import { formatCliError } from "./output.js";
import type { CliIo, CliRunOptions } from "./types.js";

/** True when either the user config or an explicit file names MCP servers. */
export function hasConfiguredMcp(runOptions: CliRunOptions): boolean {
  return runOptions.mcpConfigPath !== undefined || runOptions.resolvedConfig?.config.mcp !== undefined;
}

/** The one reader for an explicit MCP document (`--mcp-config`, `mcp status/login/logout --config`). */
export function readMcpConfigDocument(filePath: string): McpConfig {
  return readMcpConfigFile(filePath, (file) => {
    const stat = statSync(file);
    if (!stat.isFile()) throw new Error("not a regular file");
    return { size: stat.size, text: readFileSync(file, "utf8") };
  });
}

export async function openInvocationMcp(
  runOptions: CliRunOptions,
  io: CliIo,
): Promise<{ readonly source: McpToolSource | null } | { readonly code: string; readonly exitCode: number }> {
  const explicitPath = runOptions.mcpConfigPath;
  const layered = runOptions.resolvedConfig?.config.mcp;
  if (explicitPath === undefined && layered === undefined) return { source: null };
  try {
    // The explicit document wins: a per-invocation file replaces the user
    // layer instead of being merged into it, so what runs is what it says.
    const config = explicitPath === undefined ? layered! : readMcpConfigDocument(explicitPath);
    if (hasNetworkTransport(config) && runOptions.allowMcpNetwork !== true) {
      io.stderr.write("mcp_network_not_allowed\n");
      return { code: "mcp_network_not_allowed", exitCode: 2 };
    }
    const homeDirectory = runOptions.configuration?.homeDirectory;
    const source = await openMcpTools(config, {
      version: runOptions.version ?? "0.0.0",
      // Reaching this point means --allow-mcp-network was granted; for OAuth
      // servers that consent also covers the authorisation server's host.
      allowMcpNetwork: true,
      oauthStore: new McpOAuthStore(homeDirectory === undefined ? {} : { homeDirectory }),
      ...(runOptions.logger === undefined ? {} : { logger: runOptions.logger }),
    });
    runOptions.logger?.info("mcp.servers.started", {
      count: source.servers.length,
      toolCount: source.tools.length,
    });
    // One record per server: comparing two invocations' records shows a changed
    // catalog, and the revision is what approvals were bound to. `server` is not
    // a telemetry attribute key, so it stays in the local log. A failed server
    // only logs its name, fixed code and tool count: never a path or a secret.
    for (const server of source.servers) {
      if (server.status === "failed") {
        runOptions.logger?.info("mcp.server.failed", {
          server: server.name,
          errorCode: server.errorCode,
          toolCount: server.toolCount,
        });
        continue;
      }
      runOptions.logger?.info("mcp.server.catalog", {
        server: server.name,
        toolCount: server.toolCount,
        skippedCount: server.skippedCount,
        catalogRevision: server.catalogRevision,
      });
    }
    return { source };
  } catch (error) {
    if (error instanceof McpConfigError) {
      io.stderr.write(`${error.code}\n`);
      return { code: error.code, exitCode: 2 };
    }
    if (error instanceof McpStartError) {
      // OAuth failures go through the same allow-list as every other surface:
      // mcp_auth_required names the login command, the others are bare codes.
      const isOAuth = mcpOAuthErrorCodes.some((code) => code === error.code);
      io.stderr.write(`${isOAuth ? formatCliError(error) : error.code}\n`);
      return { code: error.code, exitCode: 1 };
    }
    throw error;
  }
}
