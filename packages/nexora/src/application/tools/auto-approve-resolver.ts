import type { ApprovalResolver } from "./approval-resolver.js";

/**
 * Auto-approves every approval request without any user confirmation.
 *
 * This is the Codex `--dangerously-bypass-approvals-and-sandbox` equivalent.
 * It is only wired in when the operator passed `--dangerously-bypass-approvals`
 * as an explicit CLI flag; it is never a persisted setting. A cancelled Turn
 * still resolves to `cancelled` so an aborted Turn never executes a side effect.
 */
export function createAutoApproveResolver(): ApprovalResolver {
  return {
    async resolve({ signal }) {
      if (signal.aborted) return { status: "cancelled", reason: "approval_wait_cancelled" };
      return { status: "approved" };
    },
  };
}
