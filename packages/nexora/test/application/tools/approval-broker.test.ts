import { describe, expect, it } from "vitest";

import {
  ApprovalBroker,
  ApprovalBrokerApprovalNotPendingError,
  ApprovalBrokerDuplicateApprovalError,
  ApprovalBrokerIntentHashMismatchError,
} from "../../../src/application/tools/approval-broker.js";
import { createToolCallIntentV1, hashCanonicalIntent } from "../../../src/domain/canonical-intent.js";
import { approvalId, samplingStepId, threadId, toolCallId, turnId } from "../../../src/domain/model.js";
import type { PolicyDecision } from "../../../src/domain/policy.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const CALL_ID = toolCallId("call-1");
const APPROVAL_ID = approvalId("approval-1");

function intent() {
  return createToolCallIntentV1({
    call: { threadId: THREAD_ID, turnId: TURN_ID, stepId: STEP_ID, callId: CALL_ID, callIndex: 0 },
    tool: { name: "read_file", revision: "tool:v1" },
    argumentsHash: "sha256:args",
    arguments: { path: "a.txt" },
    snapshot: { toolCatalogRevision: "catalog-1", visibleSpecsHash: "sha256:tools" },
    environment: { cwd: "/workspace", workspaceRoots: ["/workspace"], platform: "darwin" },
    policyRevision: "policy-1",
  });
}

function decision(): Extract<PolicyDecision, { outcome: "needs_approval" }> {
  const canonicalIntent = intent();
  return {
    outcome: "needs_approval",
    approval: "required",
    intentHash: hashCanonicalIntent(canonicalIntent),
    policyRevision: "policy-1",
    permissionProfile: "untrusted",
    approvalMode: "always",
    risk: "read",
    requiredProfile: "untrusted",
    reasonCode: "approval_required",
  };
}

function resolveInput(signal = new AbortController().signal) {
  return {
    approvalId: APPROVAL_ID,
    intent: intent(),
    decision: decision(),
    signal,
  };
}

describe("ApprovalBroker", () => {
  it("registers pending approvals and resolves approval responses", async () => {
    const broker = new ApprovalBroker();
    const pending = broker.resolve(resolveInput());

    expect(broker.pending()).toHaveLength(1);
    expect(broker.get(APPROVAL_ID)).toMatchObject({ approvalId: APPROVAL_ID, decision: { intentHash: decision().intentHash } });

    broker.approve({ approvalId: APPROVAL_ID, intentHash: decision().intentHash, reason: "ok" });

    await expect(pending).resolves.toEqual({ status: "approved", reason: "ok" });
    expect(broker.pending()).toHaveLength(0);
    expect(broker.get(APPROVAL_ID)).toBeNull();
  });

  it("supports deny, cancel, and expire responses", async () => {
    for (const status of ["denied", "cancelled", "expired"] as const) {
      const broker = new ApprovalBroker();
      const pending = broker.resolve(resolveInput());

      broker[status === "denied" ? "deny" : status === "cancelled" ? "cancel" : "expire"]({
        approvalId: APPROVAL_ID,
        reason: status,
      });

      await expect(pending).resolves.toEqual({ status, reason: status });
      expect(broker.pending()).toHaveLength(0);
    }
  });

  it("rejects unknown, duplicate, and hash-mismatched responses", async () => {
    const broker = new ApprovalBroker();
    expect(() => broker.approve({ approvalId: APPROVAL_ID })).toThrow(ApprovalBrokerApprovalNotPendingError);

    const pending = broker.resolve(resolveInput());
    await expect(broker.resolve(resolveInput())).rejects.toThrow(ApprovalBrokerDuplicateApprovalError);

    expect(() =>
      broker.approve({
        approvalId: APPROVAL_ID,
        intentHash: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      }),
    ).toThrow(ApprovalBrokerIntentHashMismatchError);
    expect(broker.pending()).toHaveLength(1);

    broker.deny({ approvalId: APPROVAL_ID });
    await expect(pending).resolves.toEqual({ status: "denied", reason: null });
  });

  it("returns cancelled and cleans up when the wait signal aborts", async () => {
    const broker = new ApprovalBroker();
    const controller = new AbortController();
    const pending = broker.resolve(resolveInput(controller.signal));

    controller.abort(new Error("stop"));

    await expect(pending).resolves.toEqual({ status: "cancelled", reason: "approval_wait_aborted" });
    expect(broker.pending()).toHaveLength(0);
  });

  it("keeps abort as the single terminal result when responses arrive later", async () => {
    const broker = new ApprovalBroker();
    const controller = new AbortController();
    const pending = broker.resolve(resolveInput(controller.signal));

    controller.abort(new Error("stop"));
    await expect(pending).resolves.toEqual({ status: "cancelled", reason: "approval_wait_aborted" });
    expect(() => broker.approve({ approvalId: APPROVAL_ID })).toThrow(ApprovalBrokerApprovalNotPendingError);
    expect(() => broker.deny({ approvalId: APPROVAL_ID })).toThrow(ApprovalBrokerApprovalNotPendingError);
    expect(() => broker.cancel({ approvalId: APPROVAL_ID })).toThrow(ApprovalBrokerApprovalNotPendingError);
    expect(broker.pending()).toHaveLength(0);
  });

  it("keeps approval response as the single terminal result when abort arrives later", async () => {
    const broker = new ApprovalBroker();
    const controller = new AbortController();
    const pending = broker.resolve(resolveInput(controller.signal));

    broker.approve({ approvalId: APPROVAL_ID, reason: "ok" });
    controller.abort(new Error("stop"));

    await expect(pending).resolves.toEqual({ status: "approved", reason: "ok" });
    expect(broker.pending()).toHaveLength(0);
  });

  it("immediately cancels already aborted waits", async () => {
    const broker = new ApprovalBroker();
    const controller = new AbortController();
    controller.abort();

    await expect(broker.resolve(resolveInput(controller.signal))).resolves.toEqual({
      status: "cancelled",
      reason: "approval_wait_aborted",
    });
    expect(broker.pending()).toHaveLength(0);
  });
});
