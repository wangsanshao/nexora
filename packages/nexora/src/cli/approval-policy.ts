import type { ApprovalResolver } from "../application/tools/deterministic-tool-scheduler.js";

export interface CliApprovalPolicyOptions {
  readonly allowApplyPatch: boolean;
  readonly allowNodeExec?: boolean;
  readonly allowMetadataLoss?: boolean;
}

const builtinReadOnlyTools = new Set(["read_file", "list_files", "search_text"]);

/**
 * Non-interactive approval policy for `nexora exec`.
 *
 * A read is approved when it is a known built-in read tool or an MCP tool whose
 * backend says it came from an MCP server; the latter is still gated by the
 * operator's `readOnly` assertion at registration time, so a server cannot
 * promote itself to read. Everything else must be explicitly enabled:
 * `apply_patch` needs `--allow-apply-patch` and the exact file backend, and
 * metadata loss needs its own acknowledgement.
 */
export function createCliApprovalResolver(options: CliApprovalPolicyOptions): ApprovalResolver {
  return {
    async resolve({ intent, decision, signal, purpose }) {
      if (signal.aborted) return { status: "cancelled", reason: "approval_wait_cancelled" };
      // Metadata loss (ACL/xattr/timestamps) is a separate risk: it needs its own
      // acknowledgement rather than riding on the durability acceptance.
      if (purpose === "metadata-loss") {
        return options.allowMetadataLoss === true
          ? { status: "approved" }
          : { status: "denied", reason: "cli_metadata_loss_denied" };
      }
      if (decision.risk === "read" && builtinReadOnlyTools.has(intent.tool.name)) return { status: "approved" };
      if (decision.risk === "read" && intent.backend.kind === "mcp") return { status: "approved" };
      if (options.allowApplyPatch && intent.tool.name === "apply_patch" && decision.risk === "write"
        && intent.backend.kind === "file" && intent.backend.revision === "node-file-patch:v2") {
        return { status: "approved" };
      }
      if (options.allowNodeExec && intent.tool.name === "node_exec" && decision.risk === "dangerous-host-access"
        && intent.backend.kind === "process" && intent.backend.revision === "execa:v3") {
        return { status: "approved" };
      }
      return { status: "denied", reason: "cli_exec_denied" };
    },
  };
}
