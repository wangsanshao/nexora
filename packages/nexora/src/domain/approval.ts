import type { ApprovalId, IsoTimestamp } from "./model.js";
import type { CanonicalIntentHash } from "./canonical-intent.js";

export type ApprovalPurpose = "execution" | "metadata-loss";

export type ApprovalStatus = "requested" | "approved" | "denied" | "cancelled" | "expired";

export interface ApprovalAuditSummary {
  readonly title: string;
  readonly risk: "none" | "read" | "write" | "process" | "network" | "dangerous-host-access";
  readonly detailsHash: string;
}

export interface ApprovalRequest {
  readonly approvalId: ApprovalId;
  readonly intentHash: CanonicalIntentHash;
  readonly intentSchemaVersion: 1 | 2;
  readonly purpose?: ApprovalPurpose;
  readonly status: ApprovalStatus;
  readonly requestedAt: IsoTimestamp;
  readonly resolvedAt: IsoTimestamp | null;
  readonly summary: ApprovalAuditSummary;
  readonly resolutionReason: string | null;
}

export interface CreateApprovalRequestInput {
  readonly approvalId: ApprovalId;
  readonly intentSchemaVersion?: 1 | 2;
  readonly purpose?: ApprovalPurpose;
  readonly intentHash: CanonicalIntentHash;
  readonly requestedAt: IsoTimestamp;
  readonly summary: ApprovalAuditSummary;
}

export interface ApprovalResolutionInput {
  readonly approvalId: ApprovalId;
  readonly intentHash: CanonicalIntentHash;
  readonly resolvedAt: IsoTimestamp;
  readonly reason?: string | null;
}

export function createApprovalRequest(input: CreateApprovalRequestInput): ApprovalRequest {
  assertIntentHash(input.intentHash);
  assertIsoTimestamp(input.requestedAt, "requestedAt");
  assertSummary(input.summary);
  if (input.intentSchemaVersion !== undefined && input.intentSchemaVersion !== 1 && input.intentSchemaVersion !== 2) throw new TypeError("Unsupported approval intent schema version");
  if (input.purpose !== undefined && input.purpose !== "execution" && input.purpose !== "metadata-loss") throw new TypeError("Unsupported approval purpose");
  return deepFreeze({
    approvalId: input.approvalId,
    intentHash: input.intentHash,
    intentSchemaVersion: input.intentSchemaVersion ?? 1,
    ...(input.purpose ? { purpose: input.purpose } : {}),
    status: "requested" as const,
    requestedAt: input.requestedAt,
    resolvedAt: null,
    summary: { ...input.summary },
    resolutionReason: null,
  });
}

export function approveApproval(request: ApprovalRequest, input: ApprovalResolutionInput): ApprovalRequest {
  return resolveApproval(request, input, "approved");
}

export function denyApproval(request: ApprovalRequest, input: ApprovalResolutionInput): ApprovalRequest {
  return resolveApproval(request, input, "denied");
}

export function cancelApproval(request: ApprovalRequest, input: ApprovalResolutionInput): ApprovalRequest {
  return resolveApproval(request, input, "cancelled");
}

export function expireApproval(request: ApprovalRequest, input: ApprovalResolutionInput): ApprovalRequest {
  return resolveApproval(request, input, "expired");
}

function resolveApproval(
  request: ApprovalRequest,
  input: ApprovalResolutionInput,
  status: Exclude<ApprovalStatus, "requested">,
): ApprovalRequest {
  if (request.approvalId !== input.approvalId) {
    throw new ApprovalStateError("Approval resolution id does not match request");
  }
  if (request.intentHash !== input.intentHash) {
    throw new ApprovalStateError("Approval resolution intent hash does not match request");
  }
  if (request.status !== "requested") {
    throw new ApprovalStateError(`Approval is already terminal: ${request.status}`);
  }
  assertIsoTimestamp(input.resolvedAt, "resolvedAt");
  return deepFreeze({
    ...request,
    status,
    resolvedAt: input.resolvedAt,
    resolutionReason: input.reason ?? null,
  });
}

export class ApprovalStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalStateError";
  }
}

function assertSummary(summary: ApprovalAuditSummary): void {
  if (summary.title.length === 0) {
    throw new TypeError("approval summary title must not be empty");
  }
  if (summary.detailsHash.length === 0) {
    throw new TypeError("approval summary detailsHash must not be empty");
  }
}

function assertIntentHash(hash: string): asserts hash is CanonicalIntentHash {
  if (!/^sha256:[0-9a-f]{64}$/.test(hash)) {
    throw new TypeError("intentHash must be a sha256 hex digest");
  }
}

function assertIsoTimestamp(value: string, label: string): void {
  if (Number.isNaN(Date.parse(value))) {
    throw new TypeError(`${label} must be an ISO timestamp`);
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  Object.freeze(value);
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return value;
}
