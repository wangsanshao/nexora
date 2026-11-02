import { ApprovalQueue, type ApprovalDecision, type ApprovalRequestView } from "../application/approval/approval-queue.js";

export type TuiApprovalDecision = ApprovalDecision;

/** What the modal shows. Deliberately narrow: no raw tool arguments. */
export type TuiApprovalRequest = ApprovalRequestView;

export interface TuiApprovalController {
  readonly resolver: import("../application/tools/approval-resolver.js").ApprovalResolver;
  /** Oldest unresolved request, if any. */
  current(): TuiApprovalRequest | null;
  /** Resolves the oldest request; returns false when nothing is pending. */
  respond(decision: TuiApprovalDecision): boolean;
  cancel(reason?: string): void;
  onChange(listener: () => void): () => void;
}

/**
 * TUI binding of the shared approval queue. The queue itself lives under
 * `application/approval` so the app-server can use the same FIFO, abort-first
 * semantics without importing surface code.
 */
export class InProcessApprovalController extends ApprovalQueue implements TuiApprovalController {}
