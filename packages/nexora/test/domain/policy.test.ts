import { describe, expect, it } from "vitest";

import { createToolCallIntentV1, hashCanonicalIntent, type CanonicalIntentV1 } from "../../src/domain/canonical-intent.js";
import {
  decidePolicy,
  requiredProfileForSideEffect,
  riskForSideEffect,
  type ApprovalMode,
  type PermissionProfile,
  type PolicyConfig,
  type PolicySideEffect,
  type PolicyToolDescriptor,
} from "../../src/domain/policy.js";
import { samplingStepId, threadId, toolCallId, turnId } from "../../src/domain/model.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const CALL_ID = toolCallId("call-1");

function intent(overrides: Partial<CanonicalIntentV1> = {}): CanonicalIntentV1 {
  const base = createToolCallIntentV1({
    call: { threadId: THREAD_ID, turnId: TURN_ID, stepId: STEP_ID, callId: CALL_ID, callIndex: 0 },
    tool: { name: "read_file", revision: "tool:v1" },
    argumentsHash: "sha256:args",
    arguments: { path: "a.txt" },
    snapshot: { toolCatalogRevision: "catalog-1", visibleSpecsHash: "sha256:tools" },
    environment: { cwd: "/workspace", workspaceRoots: ["/workspace"], platform: "darwin" },
    policyRevision: "policy-1",
  });
  return { ...base, ...overrides } as CanonicalIntentV1;
}

function config(permissionProfile: PermissionProfile, approvalMode: ApprovalMode = "on-risk"): PolicyConfig {
  return { policyRevision: "policy-1", permissionProfile, approvalMode };
}

function tool(sideEffect: PolicySideEffect): PolicyToolDescriptor {
  return { name: "read_file", revision: "tool:v1", sideEffect };
}

describe("policy domain", () => {
  it("applies the permission profile matrix before approval decisions", () => {
    const cases: readonly [PermissionProfile, PolicySideEffect, string][] = [
      ["untrusted", "none", "allow"],
      ["untrusted", "read", "needs_approval"],
      ["untrusted", "write", "deny"],
      ["untrusted", "process", "deny"],
      ["untrusted", "network", "deny"],
      ["workspace-write", "none", "allow"],
      ["workspace-write", "read", "needs_approval"],
      ["workspace-write", "write", "needs_approval"],
      ["workspace-write", "process", "deny"],
      ["workspace-write", "network", "deny"],
      ["dangerous-host-access", "none", "allow"],
      ["dangerous-host-access", "read", "needs_approval"],
      ["dangerous-host-access", "write", "needs_approval"],
      ["dangerous-host-access", "process", "needs_approval"],
      ["dangerous-host-access", "network", "needs_approval"],
    ];

    for (const [profile, sideEffect, outcome] of cases) {
      expect(decidePolicy(config(profile), { intent: intent(), tool: tool(sideEffect) }).outcome).toBe(outcome);
    }
  });

  it("applies approval modes without turning never into auto-approve", () => {
    expect(decidePolicy(config("dangerous-host-access", "always"), { intent: intent(), tool: tool("none") })).toMatchObject({
      outcome: "needs_approval",
      reasonCode: "approval_required",
    });
    expect(decidePolicy(config("dangerous-host-access", "on-risk"), { intent: intent(), tool: tool("none") })).toMatchObject({
      outcome: "allow",
      approval: "none",
    });
    expect(decidePolicy(config("dangerous-host-access", "never"), { intent: intent(), tool: tool("none") }).outcome).toBe("allow");
    expect(decidePolicy(config("dangerous-host-access", "never"), { intent: intent(), tool: tool("write") })).toMatchObject({
      outcome: "deny",
      approval: "required",
      reasonCode: "approval_required_but_disabled",
    });
  });

  it("maps risks and required profiles", () => {
    expect(riskForSideEffect("none")).toBe("none");
    expect(riskForSideEffect("read")).toBe("read");
    expect(riskForSideEffect("write")).toBe("write");
    expect(riskForSideEffect("network")).toBe("network");
    expect(riskForSideEffect("process")).toBe("dangerous-host-access");
    expect(requiredProfileForSideEffect("write")).toBe("workspace-write");
    expect(requiredProfileForSideEffect("process")).toBe("dangerous-host-access");
  });

  it("binds decisions to canonical intent hash and fail-closes mismatches", () => {
    const canonical = intent();
    const decision = decidePolicy(config("dangerous-host-access"), { intent: canonical, tool: tool("read") });
    expect(decision.intentHash).toBe(hashCanonicalIntent(canonical));

    expect(decidePolicy({ ...config("dangerous-host-access"), policyRevision: "policy-2" }, { intent: canonical, tool: tool("read") })).toMatchObject({
      outcome: "deny",
      reasonCode: "policy_revision_mismatch",
    });
    expect(decidePolicy(config("dangerous-host-access"), { intent: canonical, tool: { ...tool("read"), revision: "tool:v2" } })).toMatchObject({
      outcome: "deny",
      reasonCode: "tool_descriptor_mismatch",
    });
  });

  it("fail-closes invalid runtime enum values and returns frozen decisions", () => {
    const invalidProfile = decidePolicy(
      { policyRevision: "policy-1", permissionProfile: "root" as never, approvalMode: "on-risk" },
      { intent: intent(), tool: tool("none") },
    );
    expect(invalidProfile).toMatchObject({ outcome: "deny", reasonCode: "invalid_policy_config" });
    expect(decidePolicy(config("untrusted"), { intent: intent(), tool: { ...tool("none"), sideEffect: "shell" as never } })).toMatchObject({
      outcome: "deny",
      reasonCode: "invalid_tool_policy_descriptor",
    });

    const decision = decidePolicy(config("untrusted"), { intent: intent(), tool: tool("none") });
    expect(Object.isFrozen(decision)).toBe(true);
    expect(() => ((decision as { outcome: string }).outcome = "deny")).toThrow();
  });
});
