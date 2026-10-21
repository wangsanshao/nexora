import { hashCanonicalIntent, type CanonicalIntentHash, type CanonicalIntentV1 } from "./canonical-intent.js";

export type PermissionProfile = "untrusted" | "workspace-write" | "dangerous-host-access";
export type ApprovalMode = "always" | "on-risk" | "never";
export type PolicySideEffect = "none" | "read" | "write" | "process" | "network";
export type PolicyRisk = "none" | "read" | "write" | "network" | "dangerous-host-access";
export type PolicyDecisionOutcome = "allow" | "needs_approval" | "deny";

export interface PolicyConfig {
  readonly policyRevision: string;
  readonly permissionProfile: PermissionProfile;
  readonly approvalMode: ApprovalMode;
}

export interface PolicyToolDescriptor {
  readonly name: string;
  readonly revision: string;
  readonly sideEffect: PolicySideEffect;
}

export interface PolicyEvaluationInput {
  readonly intent: CanonicalIntentV1;
  readonly tool: PolicyToolDescriptor;
}

export type PolicyDecision =
  | {
      readonly outcome: "allow";
      readonly approval: "none";
      readonly intentHash: CanonicalIntentHash;
      readonly policyRevision: string;
      readonly permissionProfile: PermissionProfile;
      readonly approvalMode: ApprovalMode;
      readonly risk: PolicyRisk;
      readonly reasonCode: string;
    }
  | {
      readonly outcome: "needs_approval";
      readonly approval: "required";
      readonly intentHash: CanonicalIntentHash;
      readonly policyRevision: string;
      readonly permissionProfile: PermissionProfile;
      readonly approvalMode: ApprovalMode;
      readonly risk: PolicyRisk;
      readonly requiredProfile: PermissionProfile;
      readonly reasonCode: "approval_required";
    }
  | {
      readonly outcome: "deny";
      readonly approval: "none" | "required";
      readonly intentHash: CanonicalIntentHash | null;
      readonly policyRevision: string;
      readonly permissionProfile: PermissionProfile | null;
      readonly approvalMode: ApprovalMode | null;
      readonly risk: PolicyRisk | "unknown";
      readonly requiredProfile: PermissionProfile | null;
      readonly reasonCode: string;
    };

export function decidePolicy(config: PolicyConfig, input: PolicyEvaluationInput): PolicyDecision {
  const configError = validateConfig(config);
  if (configError) {
    return deny(null, config, "unknown", null, "invalid_policy_config", "none");
  }
  const toolError = validateTool(input.tool);
  let intentHash: CanonicalIntentHash | null = null;
  try {
    intentHash = hashCanonicalIntent(input.intent);
  } catch {
    return deny(null, config, "unknown", null, "invalid_canonical_intent", "none");
  }
  if (toolError) {
    return deny(intentHash, config, "unknown", null, "invalid_tool_policy_descriptor", "none");
  }
  if (input.intent.policyRevision !== config.policyRevision) {
    return deny(intentHash, config, riskForSideEffect(input.tool.sideEffect), requiredProfileForSideEffect(input.tool.sideEffect), "policy_revision_mismatch", "none");
  }
  if (input.intent.tool.name !== input.tool.name || input.intent.tool.revision !== input.tool.revision) {
    return deny(intentHash, config, riskForSideEffect(input.tool.sideEffect), requiredProfileForSideEffect(input.tool.sideEffect), "tool_descriptor_mismatch", "none");
  }

  const risk = riskForSideEffect(input.tool.sideEffect);
  const requiredProfile = requiredProfileForSideEffect(input.tool.sideEffect);
  if (!profileAllows(config.permissionProfile, input.tool.sideEffect)) {
    return deny(intentHash, config, risk, requiredProfile, "permission_profile_insufficient", "none");
  }

  if (requiresApproval(config.approvalMode, input.tool.sideEffect)) {
    if (config.approvalMode === "never") {
      return deny(intentHash, config, risk, requiredProfile, "approval_required_but_disabled", "required");
    }
    return deepFreeze({
      outcome: "needs_approval",
      approval: "required",
      intentHash,
      policyRevision: config.policyRevision,
      permissionProfile: config.permissionProfile,
      approvalMode: config.approvalMode,
      risk,
      requiredProfile,
      reasonCode: "approval_required",
    });
  }

  return deepFreeze({
    outcome: "allow",
    approval: "none",
    intentHash,
    policyRevision: config.policyRevision,
    permissionProfile: config.permissionProfile,
    approvalMode: config.approvalMode,
    risk,
    reasonCode: input.tool.sideEffect === "none" ? "no_side_effect" : "approved_by_policy",
  });
}

export function riskForSideEffect(sideEffect: PolicySideEffect): PolicyRisk {
  switch (sideEffect) {
    case "none":
      return "none";
    case "read":
      return "read";
    case "write":
      return "write";
    case "network":
      return "network";
    case "process":
      return "dangerous-host-access";
  }
}

export function requiredProfileForSideEffect(sideEffect: PolicySideEffect): PermissionProfile {
  switch (sideEffect) {
    case "none":
    case "read":
      return "untrusted";
    case "write":
      return "workspace-write";
    case "process":
    case "network":
      return "dangerous-host-access";
  }
}

function profileAllows(profile: PermissionProfile, sideEffect: PolicySideEffect): boolean {
  switch (profile) {
    case "untrusted":
      return sideEffect === "none" || sideEffect === "read";
    case "workspace-write":
      return sideEffect === "none" || sideEffect === "read" || sideEffect === "write";
    case "dangerous-host-access":
      return true;
  }
}

function requiresApproval(mode: ApprovalMode, sideEffect: PolicySideEffect): boolean {
  switch (mode) {
    case "always":
      return true;
    case "on-risk":
    case "never":
      return sideEffect !== "none";
  }
}

function deny(
  intentHash: CanonicalIntentHash | null,
  config: PolicyConfig,
  risk: PolicyRisk | "unknown",
  requiredProfile: PermissionProfile | null,
  reasonCode: string,
  approval: "none" | "required",
): PolicyDecision {
  return deepFreeze({
    outcome: "deny",
    approval,
    intentHash,
    policyRevision: typeof config.policyRevision === "string" ? config.policyRevision : "",
    permissionProfile: isPermissionProfile(config.permissionProfile) ? config.permissionProfile : null,
    approvalMode: isApprovalMode(config.approvalMode) ? config.approvalMode : null,
    risk,
    requiredProfile,
    reasonCode,
  });
}

function validateConfig(config: PolicyConfig): string | null {
  if (typeof config.policyRevision !== "string" || config.policyRevision.length === 0) {
    return "invalid_policy_revision";
  }
  if (!isPermissionProfile(config.permissionProfile)) {
    return "invalid_permission_profile";
  }
  if (!isApprovalMode(config.approvalMode)) {
    return "invalid_approval_mode";
  }
  return null;
}

function validateTool(tool: PolicyToolDescriptor): string | null {
  if (typeof tool.name !== "string" || tool.name.length === 0) {
    return "invalid_tool_name";
  }
  if (typeof tool.revision !== "string" || tool.revision.length === 0) {
    return "invalid_tool_revision";
  }
  if (!isPolicySideEffect(tool.sideEffect)) {
    return "invalid_side_effect";
  }
  return null;
}

function isPermissionProfile(value: unknown): value is PermissionProfile {
  return value === "untrusted" || value === "workspace-write" || value === "dangerous-host-access";
}

function isApprovalMode(value: unknown): value is ApprovalMode {
  return value === "always" || value === "on-risk" || value === "never";
}

function isPolicySideEffect(value: unknown): value is PolicySideEffect {
  return value === "none" || value === "read" || value === "write" || value === "process" || value === "network";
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
