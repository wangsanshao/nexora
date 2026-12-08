import { DeterministicIdSource } from "@nexora-codeworks/testkit";
import { describe, expect, it } from "vitest";

import type { CommittedCommandResult } from "../../../src/application/actor/thread-actor.js";
import type { ThreadCommandSubmission } from "../../../src/application/actor/thread-command.js";
import type { NormalizedToolCall } from "../../../src/application/agent/model-response-normalizer.js";
import { createAutoApproveResolver } from "../../../src/application/tools/auto-approve-resolver.js";
import { DeterministicToolScheduler } from "../../../src/application/tools/deterministic-tool-scheduler.js";
import { createFakeReadFileTool } from "../../../src/application/tools/fake-tools.js";
import { PolicyEngine } from "../../../src/application/tools/policy-engine.js";
import { ToolRegistry, type ToolDefinition } from "../../../src/application/tools/tool-registry.js";
import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import { correlationId, samplingStepId, threadId, toolCallId, turnId } from "../../../src/domain/model.js";
import { parseStoredStepSnapshot } from "../../../src/domain/step-snapshot.js";
import { createValidatedStepSnapshot } from "../../fixtures/step-snapshot-fixture.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const CORRELATION_ID = correlationId("correlation-1");

class RecordingSink {
  readonly submissions: ThreadCommandSubmission[] = [];

  async submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult> {
    this.submissions.push(submission);
    return {
      status: "committed",
      commandId: submission.commandId,
      recordId: `record-${this.submissions.length}` as CommittedCommandResult["recordId"],
      recordSequence: this.submissions.length,
      activitySequence: this.submissions.length,
    };
  }
}

function call(index: number, name: string): NormalizedToolCall {
  return {
    callId: toolCallId(`call-${index}`),
    itemId: `tool-call-${index}` as NormalizedToolCall["itemId"],
    stepId: STEP_ID,
    callIndex: index,
    name,
    argumentsJson: JSON.stringify({ path: `${index}.txt` }),
    argumentsHash: hashCanonicalJson({ path: `${index}.txt` }),
    providerItemId: `provider-item-${index}`,
    providerCallId: `provider-call-${index}`,
    providerOutputIndex: index,
  };
}

function executeInput(calls: readonly NormalizedToolCall[], router: ReturnType<ToolRegistry["snapshot"]>) {
  const snapshot = createValidatedStepSnapshot({ stepId: STEP_ID });
  return {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    calls,
    snapshot: parseStoredStepSnapshot({
      ...snapshot,
      tools: {
        catalogRevision: router.catalogRevision,
        visibleSpecsHash: router.visibleSpecsHash,
        entries: router.entries,
        visibleSpecs: router.visibleSpecs,
      },
    }),
    correlationId: CORRELATION_ID,
    signal: new AbortController().signal,
  };
}

describe("createAutoApproveResolver", () => {
  it("approves unconditionally while the Turn is live", async () => {
    const resolver = createAutoApproveResolver();
    await expect(resolver.resolve({ signal: new AbortController().signal } as never))
      .resolves.toEqual({ status: "approved" });
  });

  it("still returns cancelled when the AbortSignal is aborted", async () => {
    const resolver = createAutoApproveResolver();
    const controller = new AbortController();
    controller.abort();
    await expect(resolver.resolve({ signal: controller.signal } as never))
      .resolves.toEqual({ status: "cancelled", reason: "approval_wait_cancelled" });
  });

  it("auto-approves write and network tools through the scheduler under a forced dangerous-host-access policy", async () => {
    const sink = new RecordingSink();
    const registry = new ToolRegistry();
    const base = createFakeReadFileTool({ files: {} });
    const executed: string[] = [];
    const writeTool: ToolDefinition<{ readonly path: string }> = {
      ...base,
      name: "write_file",
      sideEffect: "write",
      async execute() { executed.push("write"); return {}; },
    };
    const networkTool: ToolDefinition<{ readonly path: string }> = {
      ...base,
      name: "fetch_url",
      sideEffect: "network",
      async execute() { executed.push("network"); return {}; },
    };
    registry.register(writeTool);
    registry.register(networkTool);
    const router = registry.snapshot();

    const instance = new DeterministicToolScheduler({
      actor: sink,
      router,
      // What `--dangerously-bypass-approvals` forces at the policy layer.
      policy: new PolicyEngine({ policyRevision: "policy-1", permissionProfile: "dangerous-host-access", approvalMode: "on-risk" }),
      approvalResolver: createAutoApproveResolver(),
      approvalIds: new DeterministicIdSource("approval", 1),
      sideEffectSafetyGate: { decide: () => ({ outcome: "allow" }) },
      ids: { commandIds: new DeterministicIdSource("command", 1), modelItemIds: new DeterministicIdSource("model", 1) },
    });

    const result = await instance.executeToolCalls(executeInput([call(0, "write_file"), call(1, "fetch_url")], router));

    expect(result.type).toBe("completed");
    expect(executed).toEqual(["write", "network"]);
    const approvals = sink.submissions.filter(({ command }) => command.type === "approval.resolve");
    expect(approvals).toHaveLength(2);
    for (const approval of approvals) {
      expect(approval.command).toMatchObject({ type: "approval.resolve", status: "approved" });
    }
  });
});
