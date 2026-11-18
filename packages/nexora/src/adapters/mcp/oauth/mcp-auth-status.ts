import type { McpAuthStatus, McpServerConfig } from "../../../application/tools/mcp-config.js";
import { deriveMcpOAuthKey, type McpOAuthStore } from "./oauth-store.js";
import { isOAuthServer } from "./oauth-transport.js";

/**
 * The auth status for one server, decided by the local credential file only.
 * No request is made and no credential field is read: the store's `loginState`
 * already reduces everything to "needs-login" or "authenticated".
 *
 * Stdio servers (and non-OAuth HTTP servers) have no auth concept and report
 * "none". `mcp status` and the `/mcp` panel share this so their status words
 * can never diverge.
 */
export function mcpAuthStatus(server: McpServerConfig, store: McpOAuthStore): McpAuthStatus {
  if (!isOAuthServer(server)) return "none";
  return store.loginState(deriveMcpOAuthKey(server.name, server.url));
}
