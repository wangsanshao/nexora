import { describe, expect, it } from "vitest";

import {
  ApprovalStateError,
  approveApproval,
  cancelApproval,
  createApprovalRequest,
  denyApproval,
  expireApproval,
} from "../../src/domain/approval.js";
import { approvalId } from "../../src/domain/model.js";
import type { CanonicalIntentHash } from "../../src/domain/canonical-intent.js";

const APPROVAL_ID = approvalId("approval-1");
const INTENT_HASH = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as CanonicalIntentHash;
const OTHER_HASH = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as CanonicalIntentHash;
const REQUESTED_AT = "2026-01-01T00:00:00.000Z";
const RESOLVED_AT = "2026-01-01T00:00:01.000Z";

function request() {
  return createApprovalRequest({
    approvalId: APPROVAL_ID,
    intentHash: INTENT_HASH,
    requestedAt: REQUESTED_AT,
    summary: {
      title: "Read file",
      risk: "read",
      detailsHash: "sha256:summary",
    },
  });
}

describe("approval domain lifecycle", () => {
  it("creates requested approvals without storing full arguments", () => {
    const approval = request();

    expect(approval).toEqual({
      approvalId: APPROVAL_ID,
      intentHash: INTENT_HASH,
      intentSchemaVersion: 1,
      status: "requested",
      requestedAt: REQUESTED_AT,
      resolvedAt: null,
      summary: { title: "Read file", risk: "read", detailsHash: "sha256:summary" },
      resolutionReason: null,
    });
    expect(JSON.stringify(approval)).not.toContain("argumentsJson");
    expect(JSON.stringify(approval)).not.toContain("/secret/path");
  });

  it("resolves requested approvals to terminal states", () => {
    expect(approveApproval(request(), { approvalId: APPROVAL_ID, intentHash: INTENT_HASH, resolvedAt: RESOLVED_AT }).status).toBe("approved");
    expect(denyApproval(request(), { approvalId: APPROVAL_ID, intentHash: INTENT_HASH, resolvedAt: RESOLVED_AT, reason: "too broad" })).toMatchObject({
      status: "denied",
      resolutionReason: "too broad",
    });
    expect(cancelApproval(request(), { approvalId: APPROVAL_ID, intentHash: INTENT_HASH, resolvedAt: RESOLVED_AT }).status).toBe("cancelled");
    expect(expireApproval(request(), { approvalId: APPROVAL_ID, intentHash: INTENT_HASH, resolvedAt: RESOLVED_AT }).status).toBe("expired");
  });

  it("rejects mismatched approval id or intent hash", () => {
    expect(() =>
      approveApproval(request(), { approvalId: approvalId("approval-2"), intentHash: INTENT_HASH, resolvedAt: RESOLVED_AT }),
    ).toThrow(ApprovalStateError);
    expect(() =>
      approveApproval(request(), { approvalId: APPROVAL_ID, intentHash: OTHER_HASH, resolvedAt: RESOLVED_AT }),
    ).toThrow(ApprovalStateError);
  });

  it("rejects terminal approvals being resolved again", () => {
    const approved = approveApproval(request(), { approvalId: APPROVAL_ID, intentHash: INTENT_HASH, resolvedAt: RESOLVED_AT });

    expect(() =>
      denyApproval(approved, { approvalId: APPROVAL_ID, intentHash: INTENT_HASH, resolvedAt: "2026-01-01T00:00:02.000Z" }),
    ).toThrow("Approval is already terminal: approved");
  });

  it("validates hashes, timestamps, and summary", () => {
    expect(() =>
      createApprovalRequest({
        approvalId: APPROVAL_ID,
        intentHash: "sha256:not-hex" as CanonicalIntentHash,
        requestedAt: REQUESTED_AT,
        summary: { title: "Read file", risk: "read", detailsHash: "sha256:summary" },
      }),
    ).toThrow("intentHash");
    expect(() =>
      createApprovalRequest({
        approvalId: APPROVAL_ID,
        intentHash: INTENT_HASH,
        requestedAt: "not-a-date",
        summary: { title: "Read file", risk: "read", detailsHash: "sha256:summary" },
      }),
    ).toThrow("requestedAt");
    expect(() =>
      createApprovalRequest({
        approvalId: APPROVAL_ID,
        intentHash: INTENT_HASH,
        requestedAt: REQUESTED_AT,
        summary: { title: "", risk: "read", detailsHash: "sha256:summary" },
      }),
    ).toThrow("title");
  });
});
