import { createToolCallIntentV1, hashCanonicalIntent } from "../../src/domain/canonical-intent.js";
import type { JsonValue } from "../../src/domain/json-value.js";
import { approvalId, samplingStepId, threadId, toolCallId, turnId } from "../../src/domain/model.js";
import type { ApprovalResolverInput } from "../../src/application/tools/approval-resolver.js";
import type { ApprovalPurpose } from "../../src/domain/approval.js";

export interface ApprovalFixtureOptions {
  readonly approvalId?: string;
  readonly purpose?: ApprovalPurpose;
  readonly arguments?: JsonValue;
  readonly signal?: AbortSignal;
  readonly toolName?: string;
}

export function approvalResolverInput(options: ApprovalFixtureOptions = {}): ApprovalResolverInput {
  const intent = createToolCallIntentV1({
    call: {
      threadId: threadId("thread-approval"),
      turnId: turnId("turn-approval"),
      stepId: samplingStepId("step-approval"),
      callId: toolCallId("call-approval"),
      callIndex: 0,
    },
    tool: { name: options.toolName ?? "apply_patch", revision: "node-file-patch:v2" },
    argumentsHash: "sha256:arguments",
    arguments: options.arguments ?? { relativePath: "src/a.ts", find: "before", replace: "after" },
    snapshot: { toolCatalogRevision: "catalog-1", visibleSpecsHash: "sha256:specs" },
    environment: { cwd: "/workspace", workspaceRoots: ["/workspace"], platform: process.platform },
    policyRevision: "policy-1",
    backend: { kind: "file", revision: "node-file-patch:v2" },
  });
  return {
    approvalId: approvalId(options.approvalId ?? "approval-1"),
    ...(options.purpose ? { purpose: options.purpose } : {}),
    intent,
    decision: {
      outcome: "needs_approval",
      approval: "required",
      intentHash: hashCanonicalIntent(intent),
      policyRevision: "policy-1",
      permissionProfile: "untrusted",
      approvalMode: "on-risk",
      risk: "write",
      requiredProfile: "workspace-write",
      reasonCode: "approval_required",
    },
    signal: options.signal ?? new AbortController().signal,
  };
}
