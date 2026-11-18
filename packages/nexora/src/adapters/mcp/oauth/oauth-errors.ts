/**
 * Fixed error codes for MCP OAuth. Messages are constants chosen here: nothing
 * from an authorization server, a token, an authorization code or a PKCE
 * verifier is ever copied into an error, because errors reach stderr, the
 * journal and the logs.
 *
 * STABLE INTERFACE: `nexora mcp login/logout` depends on these names.
 */

export type McpOAuthErrorCode = "mcp_auth_required" | "mcp_scope_insufficient" | "mcp_oauth_failed";

/** The three codes `formatCliError` is allowed to print. */
export const mcpOAuthErrorCodes: readonly McpOAuthErrorCode[] = Object.freeze([
  "mcp_auth_required",
  "mcp_scope_insufficient",
  "mcp_oauth_failed",
]);

const serverNamePattern = /^[a-z][a-z0-9_-]{0,31}$/;

export class McpOAuthError extends Error {
  readonly code: McpOAuthErrorCode;
  /** Configured server name (validated by the config parser); absent when unknown. */
  readonly server?: string;

  constructor(code: McpOAuthErrorCode, server?: string, cause?: unknown) {
    const name = server !== undefined && serverNamePattern.test(server) ? server : undefined;
    super(code === "mcp_auth_required"
      ? `mcp_auth_required: run nexora mcp login ${name ?? "<server>"}`
      : code === "mcp_scope_insufficient"
        ? "mcp_scope_insufficient: the granted scope does not allow this request"
        : "mcp_oauth_failed: OAuth authorization could not be completed");
    this.name = "McpOAuthError";
    // Only ever our own McpOAuthStoreError (fixed text); never an SDK or server error.
    if (cause instanceof McpOAuthStoreError) this.cause = cause;
    this.code = code;
    if (name !== undefined) this.server = name;
  }
}

export type McpOAuthStoreErrorCode =
  | "mcp_oauth_store_insecure"
  | "mcp_oauth_store_corrupt"
  | "mcp_oauth_store_locked"
  | "mcp_oauth_store_unavailable";

export class McpOAuthStoreError extends Error {
  readonly code: McpOAuthStoreErrorCode;

  constructor(code: McpOAuthStoreErrorCode) {
    super(code === "mcp_oauth_store_insecure"
      ? "mcp_oauth_store_insecure: credential directory or file is not private (expected 0700/0600, owned by you)"
      : code);
    this.name = "McpOAuthStoreError";
    this.code = code;
  }
}
