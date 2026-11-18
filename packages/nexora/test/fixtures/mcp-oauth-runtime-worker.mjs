// Child process for the cross-process refresh test: opens an OAuth MCP server
// from the compiled sources with a shared credential store and calls one tool.
import { McpOAuthStore } from "../../dist/adapters/mcp/oauth/oauth-store.js";
import { openMcpTools } from "../../dist/adapters/mcp/stdio-mcp-tool-source.js";
import { parseMcpConfig } from "../../dist/application/tools/mcp-config.js";

const [url, directory] = process.argv.slice(2);
try {
  const config = parseMcpConfig({
    schemaVersion: 1,
    servers: [{ name: "remote", url, readOnly: true, timeoutMs: 10_000, auth: { type: "oauth" } }],
  });
  const source = await openMcpTools(config, {
    version: "worker", startTimeoutMs: 10_000, allowMcpNetwork: true,
    oauthStore: new McpOAuthStore({ directory, lockTimeoutMs: 20_000 }),
  });
  const output = await source.tools[0].execute({ key: "k" }, { signal: new AbortController().signal });
  await source.close();
  process.stdout.write(JSON.stringify({ ok: true, output }) + "\n");
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? "unknown" }) + "\n");
  process.exitCode = 1;
}
