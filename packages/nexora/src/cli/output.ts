import { ModelProviderError } from "../ports/model-provider.js";
import type { CliIo, CliRunOptions } from "./types.js";

/** Fixed MCP OAuth codes; the only MCP error text that is safe and useful to print verbatim. */
const mcpOAuthCodePattern = /^mcp_(?:auth_required|scope_insufficient|oauth_failed)$/;
const mcpServerNamePattern = /^[a-z][a-z0-9_-]{0,31}$/;

function mcpOAuthFailure(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  for (let current = error, depth = 0; current instanceof Error && !seen.has(current) && depth < 4; depth += 1) {
    seen.add(current);
    const { code, server } = current as { code?: unknown; server?: unknown };
    if (typeof code === "string" && mcpOAuthCodePattern.test(code)) {
      if (code === "mcp_auth_required") {
        return `mcp_auth_required: run nexora mcp login ${typeof server === "string" && mcpServerNamePattern.test(server) ? server : "<server>"}`;
      }
      // A credential-store problem (e.g. insecure permissions) is our own fixed code, so say which.
      const cause = current.cause as { code?: unknown } | undefined;
      const storeCode = typeof cause?.code === "string" && /^mcp_oauth_store_[a-z]+$/.test(cause.code) ? cause.code : undefined;
      return storeCode === undefined ? code : `${code} (${storeCode})`;
    }
    current = current.cause;
  }
  return undefined;
}

export function formatCliError(error: unknown): string {
  const oauthFailure = mcpOAuthFailure(error);
  if (oauthFailure !== undefined) return oauthFailure;
  if (error instanceof ModelProviderError) {
    const code = "code" in error.failure ? error.failure.code : error.failure.kind;
    return typeof code === "string" && /^(?:credential_(?:missing|unavailable|interaction_required|denied|timeout|invalid|candidate_failure)|model_network_not_allowed|openai_model_required|provider_runtime_unavailable|web_search_unavailable_for_provider|aborted)$/.test(code)
      ? code : "model_request_failed";
  }
  const messages: string[] = [];
  const seen = new Set<Error>();
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error && !seen.has(current); depth += 1) {
    seen.add(current);
    const message = current.message.replaceAll(/[\x00-\x1f\x7f]/g, " ").slice(0, 256);
    // Only boundary-owned messages are diagnostic content; arbitrary tool/SDK errors are not copied.
    if (/^(State |Thread |JSONL |Journal |Artifact |Export |CLI |shutdown_|production_|tool_|Workspace |Windows |POSIX )/.test(message)) messages.push(message);
    current = current.cause;
  }
  return messages.length ? messages.join(": ") : "CLI execution failed; no sensitive error content was emitted";
}

export function reportModelNetwork(options: CliRunOptions, io: CliIo): void {
  if (options.resolvedConfig?.config.provider !== "openai") return;
  const target = options.resolvedConfig.config.model?.provider ?? "openai";
  const name = target === "openai" ? "OpenAI" : target;
  io.stderr.write(`Model network: explicitly enabled; prompts, history and read workspace content may be sent to ${name} and incur charges.\nExecution backend: file (read-only)\nOS isolation: unavailable; policy and approval are not an OS sandbox.\n`);
}
