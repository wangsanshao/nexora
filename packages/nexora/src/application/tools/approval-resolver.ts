import type { ApprovalPurpose, ApprovalStatus } from "../../domain/approval.js";
import type { CanonicalIntent } from "../../domain/canonical-intent.js";
import type { ApprovalId } from "../../domain/model.js";
import type { PolicyDecision } from "../../domain/policy.js";

export interface ApprovalResolverInput {
  readonly approvalId: ApprovalId;
  readonly purpose?: ApprovalPurpose;
  readonly intent: CanonicalIntent;
  readonly decision: Extract<PolicyDecision, { readonly outcome: "needs_approval" }>;
  readonly signal: AbortSignal;
}

export interface ApprovalResolverResult {
  readonly status: Exclude<ApprovalStatus, "requested">;
  readonly reason?: string | null;
}

export interface ApprovalResolver {
  resolve(input: ApprovalResolverInput): Promise<ApprovalResolverResult>;
}
