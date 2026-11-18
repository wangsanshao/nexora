import type { TuiTone } from "./theme.js";

/**
 * The `/mcp` panel: a read-only, snapshot view of the MCP servers opened for
 * this invocation. `status` is the raw open result; `authStatus` folds the
 * credential-store state in so a server that needs a login can be shown as its
 * own status instead of a generic failure.
 */
export interface TuiMcpServerSummary {
  readonly name: string;
  /** `connected` when the server opened, `failed` otherwise. */
  readonly status: "connected" | "failed";
  /** Fixed failure code; present only when `status` is `failed`. */
  readonly errorCode?: string;
  readonly toolCount: number;
  readonly readOnly: boolean;
  /** `none` for stdio servers; `needs-login` or `authenticated` for OAuth. */
  readonly authStatus: "none" | "needs-login" | "authenticated";
}

/** The three status words the panel can show; the word itself carries the meaning. */
export type TuiMcpStatusWord = "connected" | "failed" | "needs-login";

/**
 * Folds a server's raw status and auth status into the one word the panel
 * shows. A failed OAuth server that needs a login reads `needs-login` rather
 * than `failed`, mirroring how the status is experienced (`mcp login <name>`).
 */
export function mcpStatusWord(server: TuiMcpServerSummary): TuiMcpStatusWord {
  if (server.status === "connected") return "connected";
  return server.errorCode === "mcp_auth_required" ? "needs-login" : "failed";
}

export function mcpStatusTone(status: TuiMcpStatusWord): TuiTone {
  switch (status) {
    case "connected": return "success";
    case "needs-login": return "warning";
    default: return "danger";
  }
}

/** Segments of one panel row; the status word is the only part that is tinted. */
export interface McpPanelRow {
  readonly prefix: string;
  readonly status: TuiMcpStatusWord;
  readonly suffix: string;
}

/** One row: `• {name}: {status} ({n} tools)`, with dim annotations on the right. */
export function mcpPanelRow(server: TuiMcpServerSummary): McpPanelRow {
  const status = mcpStatusWord(server);
  const annotations: string[] = [];
  if (server.status === "failed" && server.errorCode !== undefined) annotations.push(server.errorCode);
  if (server.readOnly) annotations.push("read-only");
  if (server.authStatus === "authenticated") annotations.push(`auth: ${server.authStatus}`);
  const toolWord = server.toolCount === 1 ? "tool" : "tools";
  const suffix = ` (${server.toolCount} ${toolWord})`
    + (annotations.length === 0 ? "" : ` · ${annotations.join(" · ")}`);
  return { prefix: `• ${server.name}: `, status, suffix };
}
