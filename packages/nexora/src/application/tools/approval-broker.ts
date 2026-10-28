import type { ApprovalPurpose, ApprovalStatus } from "../../domain/approval.js";
import { hashCanonicalIntent, type CanonicalIntentHash, type CanonicalIntent } from "../../domain/canonical-intent.js";
import { deepFreeze } from "../../domain/json-value.js";
import type { ApprovalId } from "../../domain/model.js";
import type { PolicyDecision } from "../../domain/policy.js";
import type { ApprovalResolver, ApprovalResolverInput, ApprovalResolverResult } from "./approval-resolver.js";

export interface PendingApproval {
  readonly approvalId: ApprovalId;
  readonly intent: CanonicalIntent;
  readonly purpose?: ApprovalPurpose;
  readonly decision: Extract<PolicyDecision, { readonly outcome: "needs_approval" }>;
}

export interface ApprovalDecisionInput {
  readonly approvalId: ApprovalId;
  readonly intentHash?: CanonicalIntentHash;
  readonly reason?: string | null;
}

interface PendingApprovalEntry extends PendingApproval {
  readonly resolve: (result: ApprovalResolverResult) => void;
  readonly cleanup: () => void;
}

export class ApprovalBroker implements ApprovalResolver {
  readonly #pending = new Map<ApprovalId, PendingApprovalEntry>();

  pending(): readonly PendingApproval[] {
    return [...this.#pending.values()].map(({ approvalId, intent, decision, purpose }) => ({ approvalId, intent, decision, ...(purpose ? { purpose } : {}) }));
  }

  get(approvalId: ApprovalId): PendingApproval | null {
    const entry = this.#pending.get(approvalId);
    return entry ? { approvalId: entry.approvalId, intent: entry.intent, decision: entry.decision, ...(entry.purpose ? { purpose: entry.purpose } : {}) } : null;
  }

  resolve(input: ApprovalResolverInput): Promise<ApprovalResolverResult> {
    if (input.signal.aborted) {
      return Promise.resolve({ status: "cancelled", reason: "approval_wait_aborted" });
    }
    if (hashCanonicalIntent(input.intent) !== input.decision.intentHash) {
      return Promise.reject(new ApprovalBrokerIntentHashMismatchError(input.approvalId));
    }
    if (this.#pending.has(input.approvalId)) {
      return Promise.reject(new ApprovalBrokerDuplicateApprovalError(input.approvalId));
    }

    let resolvePromise!: (result: ApprovalResolverResult) => void;
    const promise = new Promise<ApprovalResolverResult>((resolve) => {
      resolvePromise = resolve;
    });
    const abort = () => this.#finish(input.approvalId, { status: "cancelled", reason: "approval_wait_aborted" });
    input.signal.addEventListener("abort", abort, { once: true });
    const entry: PendingApprovalEntry = {
      approvalId: input.approvalId,
      intent: deepFreeze(structuredClone(input.intent) as CanonicalIntent),
      decision: deepFreeze(structuredClone(input.decision) as PendingApproval["decision"]),
      ...(input.purpose ? { purpose: input.purpose } : {}),
      resolve: resolvePromise,
      cleanup: () => input.signal.removeEventListener("abort", abort),
    };
    this.#pending.set(input.approvalId, entry);
    return promise;
  }

  approve(input: ApprovalDecisionInput): void {
    this.#respond(input, "approved");
  }

  deny(input: ApprovalDecisionInput): void {
    this.#respond(input, "denied");
  }

  cancel(input: ApprovalDecisionInput): void {
    this.#respond(input, "cancelled");
  }

  expire(input: ApprovalDecisionInput): void {
    this.#respond(input, "expired");
  }

  #respond(input: ApprovalDecisionInput, status: Exclude<ApprovalStatus, "requested">): void {
    const entry = this.#pending.get(input.approvalId);
    if (!entry) {
      throw new ApprovalBrokerApprovalNotPendingError(input.approvalId);
    }
    if (input.intentHash && input.intentHash !== entry.decision.intentHash) {
      throw new ApprovalBrokerIntentHashMismatchError(input.approvalId);
    }
    this.#finish(input.approvalId, { status, reason: input.reason ?? null });
  }

  #finish(approvalId: ApprovalId, result: ApprovalResolverResult): void {
    const entry = this.#pending.get(approvalId);
    if (!entry) {
      return;
    }
    this.#pending.delete(approvalId);
    entry.cleanup();
    entry.resolve(result);
  }
}

export class ApprovalBrokerDuplicateApprovalError extends Error {
  constructor(approvalId: ApprovalId) {
    super(`Approval is already pending: ${approvalId}`);
    this.name = "ApprovalBrokerDuplicateApprovalError";
  }
}

export class ApprovalBrokerApprovalNotPendingError extends Error {
  constructor(approvalId: ApprovalId) {
    super(`Approval is not pending: ${approvalId}`);
    this.name = "ApprovalBrokerApprovalNotPendingError";
  }
}

export class ApprovalBrokerIntentHashMismatchError extends Error {
  constructor(approvalId: ApprovalId) {
    super(`Approval intent hash does not match pending request: ${approvalId}`);
    this.name = "ApprovalBrokerIntentHashMismatchError";
  }
}
