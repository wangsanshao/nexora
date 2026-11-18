// Child process for the cross-process store test: performs N locked
// read-modify-write increments on one record, using the compiled store.
import { McpOAuthStore } from "../../dist/adapters/mcp/oauth/oauth-store.js";

const [directory, key, count] = process.argv.slice(2);
const store = new McpOAuthStore({ directory, lockTimeoutMs: 20_000 });
for (let index = 0; index < Number(count); index += 1) {
  await store.update(key, (current) => {
    const tokens = current?.tokens;
    const value = tokens === undefined ? 0 : Number(tokens.accessToken);
    // A slow section inside the lock makes a missing lock show up as lost updates.
    const until = Date.now() + 3;
    while (Date.now() < until) { /* spin */ }
    return {
      version: 1, serverName: "remote", resource: "http://127.0.0.1/mcp", updatedAt: 0,
      tokens: { accessToken: String(value + 1), tokenType: "Bearer" },
    };
  });
}
