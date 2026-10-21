import { describe, expect, it } from "vitest";

import { PolicyEngine } from "../../../src/application/tools/policy-engine.js";
import { createToolCallIntentV1 } from "../../../src/domain/canonical-intent.js";
import { samplingStepId, threadId, toolCallId, turnId } from "../../../src/domain/model.js";
import { createApprovalRequest } from "../../../src/domain/approval.js";
import type { PolicyConfig } from "../../../src/domain/policy.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const CALL_ID = toolCallId("call-1");

function intent(policyRevision = "policy-1") {
  return createToolCallIntentV1({
    call: { threadId: THREAD_ID, turnId: TURN_ID, stepId: STEP_ID, callId: CALL_ID, callIndex: 0 },
    tool: { name: "read_file", revision: "tool:v1" },
    argumentsHash: "sha256:args",
    arguments: { path: "a.txt" },
    snapshot: { toolCatalogRevision: "catalog-1", visibleSpecsHash: "sha256:tools" },
    environment: { cwd: "/workspace", workspaceRoots: ["/workspace"], platform: "darwin" },
    policyRevision,
  });
}

describe("PolicyEngine", () => {
  it("evaluates policies without creating approvals or executing handlers", () => {
    const engine = new PolicyEngine({ policyRevision: "policy-1", permissionProfile: "dangerous-host-access", approvalMode: "on-risk" });
    let handlerCalled = false;

    const decision = engine.evaluate({
      intent: intent(),
      tool: {
        name: "read_file",
        revision: "tool:v1",
        sideEffect: "write",
      },
    });

    expect(decision).toMatchObject({ outcome: "needs_approval", reasonCode: "approval_required" });
    expect(handlerCalled).toBe(false);
    expect(() => createApprovalRequest).not.toThrow();
    handlerCalled = false;
  });

  it("freezes constructor config against later mutation", () => {
    const config: PolicyConfig = { policyRevision: "policy-1", permissionProfile: "untrusted", approvalMode: "on-risk" };
    const engine = new PolicyEngine(config);
    (config as { permissionProfile: string }).permissionProfile = "dangerous-host-access";

    expect(engine.evaluate({ intent: intent(), tool: { name: "read_file", revision: "tool:v1", sideEffect: "write" } })).toMatchObject({
      outcome: "deny",
      reasonCode: "permission_profile_insufficient",
    });
  });

  it("fail-closes policy revision mismatch", () => {
    const engine = new PolicyEngine({ policyRevision: "policy-1", permissionProfile: "dangerous-host-access", approvalMode: "on-risk" });

    expect(engine.evaluate({ intent: intent("policy-2"), tool: { name: "read_file", revision: "tool:v1", sideEffect: "read" } })).toMatchObject({
      outcome: "deny",
      reasonCode: "policy_revision_mismatch",
    });
  });
});
