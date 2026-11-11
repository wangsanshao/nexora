import { readFileSync, statSync } from "node:fs";

import { McpStartError, openMcpTools, type McpToolSource } from "../adapters/mcp/stdio-mcp-tool-source.js";
import { McpConfigError, hasNetworkTransport, readMcpConfigFile } from "../application/tools/mcp-config.js";
import type { CliIo, CliRunOptions } from "./types.js";

/** True when either the user config or an explicit file names MCP servers. */
export function hasConfiguredMcp(runOptions: CliRunOptions): boolean {
  return runOptions.mcpConfigPath !== undefined || runOptions.resolvedConfig?.config.mcp !== undefined;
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
    const config = explicitPath === undefined ? layered! : readMcpConfigFile(explicitPath, (filePath) => {
      const stat = statSync(filePath);
      if (!stat.isFile()) throw new Error("not a regular file");
      return { size: stat.size, text: readFileSync(filePath, "utf8") };
    });
    if (hasNetworkTransport(config) && runOptions.allowMcpNetwork !== true) {
      io.stderr.write("mcp_network_not_allowed\n");
      return { code: "mcp_network_not_allowed", exitCode: 2 };
    }
    const source = await openMcpTools(config, { version: runOptions.version ?? "0.0.0" });
    runOptions.logger?.info("mcp.servers.started", {
      count: source.servers.length,
      toolCount: source.tools.length,
    });
    // One record per server: comparing two invocations' records shows a changed
    // catalog, and the revision is what approvals were bound to. `server` is not
    // a telemetry attribute key, so it stays in the local log.
    for (const server of source.servers) {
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
      io.stderr.write(`${error.code}\n`);
      return { code: error.code, exitCode: 1 };
    }
    throw error;
  }
}
