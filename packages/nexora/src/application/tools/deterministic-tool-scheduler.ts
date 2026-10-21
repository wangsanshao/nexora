import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import {
  createToolCallIntentV1,
  hashCanonicalIntent,
  type CanonicalIntentV1,
} from "../../domain/canonical-intent.js";
import type { JsonValue } from "../../domain/json-value.js";
import type {
  ActivityRef,
  ApprovalId,
  CommandId,
  CorrelationId,
  ModelItemId,
  ThreadId,
  TurnId,
} from "../../domain/model.js";
import { approvalId, commandId, modelItemId } from "../../domain/model.js";
import type { PolicyDecision, PolicyEvaluationInput } from "../../domain/policy.js";
import type { ValidatedStepSnapshot } from "../../domain/step-snapshot.js";
import type { IdSource } from "../../ports/id-source.js";
import type { CommittedCommandResult } from "../actor/thread-actor.js";
import type { ThreadCommandSubmission } from "../actor/thread-command.js";
import type { NormalizedToolCall } from "../agent/model-response-normalizer.js";
import type { ApprovalResolver, ApprovalResolverResult } from "./approval-resolver.js";
import { DefaultSideEffectSafetyGate, type SideEffectSafetyGate } from "./side-effect-safety-gate.js";
import { executeToolWithEnvelope } from "./tool-execution-envelope.js";
import type { RegisteredToolDefinition, ToolIntentBinding, ToolRouterSnapshot } from "./tool-registry.js";

export type { ApprovalResolver, ApprovalResolverInput, ApprovalResolverResult } from "./approval-resolver.js";

export interface ToolSchedulerCommandSink {
  /**
   * Resolves only after the submitted command has been appended and covered by the journal durability barrier.
   */
  submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult>;
}

export interface ToolPolicy {
  evaluate(input: PolicyEvaluationInput): PolicyDecision;
}

export type ToolSchedulerPhaseChange = (
  from: "sampling" | "awaitingApproval",
  to: "awaitingApproval" | "executingTools",
) => Promise<void>;

export interface DeterministicToolSchedulerOptions {
  readonly actor: ToolSchedulerCommandSink;
  readonly router: ToolRouterSnapshot;
  readonly policy?: ToolPolicy;
  readonly approvalResolver?: ApprovalResolver;
  readonly approvalIds?: IdSource;
  readonly sideEffectSafetyGate?: SideEffectSafetyGate;
  readonly changePhase?: ToolSchedulerPhaseChange;
  readonly ids: {
    readonly commandIds: IdSource;
    readonly modelItemIds: IdSource;
  };
}

export interface ExecuteToolCallsInput {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly calls: readonly NormalizedToolCall[];
  readonly snapshot: ValidatedStepSnapshot;
  readonly correlationId: CorrelationId;
  readonly causationId?: ActivityRef | null;
  readonly signal: AbortSignal;
}

export type ExecuteToolCallsResult =
  | { readonly type: "completed" }
  | { readonly type: "cancelled" }
  | { readonly type: "failed"; readonly failure: { readonly code: string; readonly message: string } }
  | { readonly type: "uncertain"; readonly failure: { readonly code: string; readonly message: string } };

interface PreparedCall {
  readonly call: NormalizedToolCall;
  readonly definition: RegisteredToolDefinition | null;
  readonly parsedInput: unknown;
  readonly validationFailure: string | null;
  readonly intentBinding: ToolIntentBinding | null;
  readonly intent: CanonicalIntentV1 | null;
}

interface ApprovedCall {
  readonly prepared: PreparedCall;
  readonly approved: true;
}

interface TerminalCall {
  readonly prepared: PreparedCall;
  readonly result: { readonly status: "cancelled" | "denied" | "error" | "unknown_tool"; readonly output: unknown };
}

type GatedCall = ApprovedCall | TerminalCall;

export class DeterministicToolScheduler {
  readonly #actor: ToolSchedulerCommandSink;
  readonly #router: ToolRouterSnapshot;
  readonly #policy: ToolPolicy | null;
  readonly #approvalResolver: ApprovalResolver | null;
  readonly #approvalIds: IdSource | null;
  readonly #sideEffectSafetyGate: SideEffectSafetyGate;
  readonly #changePhase: ToolSchedulerPhaseChange | null;
  readonly #ids: DeterministicToolSchedulerOptions["ids"];

  constructor(options: DeterministicToolSchedulerOptions) {
    this.#actor = options.actor;
    this.#router = options.router;
    this.#policy = options.policy ?? null;
    this.#approvalResolver = options.approvalResolver ?? null;
    this.#approvalIds = options.approvalIds ?? null;
    this.#sideEffectSafetyGate = options.sideEffectSafetyGate ?? new DefaultSideEffectSafetyGate();
    this.#changePhase = options.changePhase ?? null;
    this.#ids = options.ids;
  }

  async executeToolCalls(input: ExecuteToolCallsInput): Promise<ExecuteToolCallsResult> {
    const calls = [...input.calls].sort((left, right) => left.callIndex - right.callIndex);
    const gatedCalls = await this.#preparePolicyAndApprovals(input, calls);
    if (gatedCalls.length === 0) {
      return { type: "completed" };
    }

    let index = 0;
    while (index < gatedCalls.length) {
      const gated = gatedCalls[index]!;
      if ("result" in gated) {
        await this.#commitTerminalOutput(input, gated.prepared, gated.result);
        const blocking = blockingTerminalResult(gated.result);
        if (blocking) {
          return blocking;
        }
        index += 1;
        continue;
      }
      if (input.signal.aborted) {
        const result = cancelledOutput();
        await this.#commitTerminalOutput(input, gated.prepared, result);
        return { type: "cancelled" };
      }

      const batch: PreparedCall[] = [gated.prepared];
      index += 1;
      if (gated.prepared.definition!.concurrency === "parallel-safe") {
        while (index < gatedCalls.length) {
          const next = gatedCalls[index]!;
          if ("result" in next || next.prepared.definition!.concurrency !== "parallel-safe") {
            break;
          }
          batch.push(next.prepared);
          index += 1;
        }
      }

      for (const item of batch) {
        if (input.signal.aborted) {
          const result = cancelledOutput();
          await this.#commitTerminalOutput(input, item, result);
          return { type: "cancelled" };
        }
        await this.#commitExecutionStarted(input, item);
      }

      const results = await Promise.all(batch.map((item) => runPreparedTool(item, input.signal)));
      for (const [resultIndex, result] of results.entries()) {
        await this.#commitTerminalOutput(input, batch[resultIndex]!, result);
        const blocking = blockingTerminalResult(result);
        if (blocking) {
          return blocking;
        }
      }
    }
    return { type: "completed" };
  }

  async #preparePolicyAndApprovals(input: ExecuteToolCallsInput, calls: readonly NormalizedToolCall[]): Promise<readonly GatedCall[]> {
    const gated: GatedCall[] = [];
    const approvalRequests: {
      readonly prepared: PreparedCall;
      readonly intent: CanonicalIntentV1;
      readonly decision: Extract<PolicyDecision, { readonly outcome: "needs_approval" }>;
      readonly approvalId: ApprovalId;
    }[] = [];

    for (const call of calls) {
      input.signal.throwIfAborted();
      let prepared = prepareCall(call, this.#router);
      if (!prepared.definition || prepared.validationFailure) {
        gated.push({ prepared, result: syntheticFailureOutput(prepared) });
        continue;
      }
      const bindingResult = await prepareIntentBinding(prepared, input.signal);
      if ("error" in bindingResult) {
        gated.push({ prepared, result: errorOutput("intent_binding_invalid", bindingResult.error) });
        continue;
      }
      prepared = bindingResult.prepared;
      const intentResult = createIntent(input, prepared, prepared.intentBinding?.preconditions ?? null);
      if ("error" in intentResult) {
        gated.push({ prepared, result: errorOutput("intent_invalid", intentResult.error) });
        continue;
      }
      prepared = { ...prepared, intent: intentResult.intent };
      const decision = this.#decidePolicy(intentResult.intent, prepared);
      if (decision.outcome === "allow") {
        gated.push({ prepared, approved: true });
      } else if (decision.outcome === "deny") {
        gated.push({ prepared, result: policyDeniedOutput(decision.reasonCode) });
      } else {
        approvalRequests.push({
          prepared,
          intent: intentResult.intent,
          decision,
          approvalId: nextApprovalId(this.#approvalIds, input.turnId, prepared.call.callId, decision.intentHash),
        });
        gated.push({ prepared, approved: true });
      }
    }

    if (approvalRequests.length > 0) {
      await this.#changePhase?.("sampling", "awaitingApproval");
      const deniedCallIds = new Map<string, TerminalCall["result"]>();
      for (const request of approvalRequests) {
        await this.#commitApprovalRequest(input, request.approvalId, request.intent, request.decision);
        let resolution: ApprovalResolverResult;
        try {
          resolution = this.#approvalResolver
            ? await this.#approvalResolver.resolve({
                approvalId: request.approvalId,
                intent: request.intent,
                decision: request.decision,
                signal: input.signal,
              })
            : { status: "denied" as const, reason: "approval_resolver_unavailable" };
        } catch (error) {
          if (!input.signal.aborted) {
            throw error;
          }
          resolution = { status: "cancelled", reason: "approval_wait_cancelled" };
        }
        await this.#commitApprovalResolution(input, request.approvalId, request.intent, resolution);
        if (resolution.status !== "approved") {
          deniedCallIds.set(
            request.prepared.call.callId,
            resolution.status === "cancelled" ? cancelledOutput() : policyDeniedOutput(`approval_${resolution.status}`),
          );
        }
      }
      const resolved = gated.map((item) => {
        if ("result" in item) {
          return item;
        }
        const denied = deniedCallIds.get(item.prepared.call.callId);
        return denied ? { prepared: item.prepared, result: denied } : item;
      });
      const finalized = await this.#revalidateAndGate(input, resolved);
      await this.#changePhase?.("awaitingApproval", "executingTools");
      return finalized;
    }

    const finalized = await this.#revalidateAndGate(input, gated);
    await this.#changePhase?.("sampling", "executingTools");
    return finalized;
  }

  async #revalidateAndGate(input: ExecuteToolCallsInput, gated: readonly GatedCall[]): Promise<readonly GatedCall[]> {
    const finalized: GatedCall[] = [];
    for (const item of gated) {
      if ("result" in item) {
        finalized.push(item);
        continue;
      }
      if (input.signal.aborted) {
        finalized.push({ prepared: item.prepared, result: cancelledOutput() });
        continue;
      }
      const previousIntent = item.prepared.intent;
      if (!previousIntent) {
        finalized.push({ prepared: item.prepared, result: errorOutput("intent_missing", "Tool intent was not prepared") });
        continue;
      }
      try {
        await item.prepared.intentBinding?.revalidate(input.signal);
      } catch (error) {
        finalized.push({ prepared: item.prepared, result: errorOutput("intent_revalidation_failed", errorMessage(error)) });
        continue;
      }
      const bindingResult = await prepareIntentBinding(item.prepared, input.signal);
      if ("error" in bindingResult) {
        finalized.push({ prepared: item.prepared, result: errorOutput("intent_binding_invalid", bindingResult.error) });
        continue;
      }
      const intentResult = createIntent(input, bindingResult.prepared, bindingResult.prepared.intentBinding?.preconditions ?? null);
      if ("error" in intentResult) {
        finalized.push({ prepared: item.prepared, result: errorOutput("intent_invalid", intentResult.error) });
        continue;
      }
      if (hashCanonicalIntent(intentResult.intent) !== hashCanonicalIntent(previousIntent)) {
        finalized.push({ prepared: item.prepared, result: policyDeniedOutput("intent_preconditions_changed") });
        continue;
      }
      const gate = this.#sideEffectSafetyGate.decide({
        tool: {
          name: bindingResult.prepared.definition!.name,
          sideEffect: bindingResult.prepared.definition!.sideEffect,
        },
      });
      if (gate.outcome === "deny") {
        finalized.push({ prepared: bindingResult.prepared, result: policyDeniedOutput(gate.reasonCode) });
        continue;
      }
      finalized.push({ prepared: { ...bindingResult.prepared, intent: intentResult.intent }, approved: true });
    }
    return finalized;
  }

  #decidePolicy(intent: CanonicalIntentV1, item: PreparedCall): PolicyDecision {
    const intentHash = hashCanonicalIntent(intent);
    const decision = this.#policy?.evaluate({
      intent,
      tool: { name: item.definition!.name, revision: item.definition!.revision, sideEffect: item.definition!.sideEffect },
    }) ?? (item.definition!.sideEffect === "none"
      ? {
          outcome: "allow" as const,
          approval: "none" as const,
          intentHash,
          policyRevision: intent.policyRevision,
          permissionProfile: "untrusted" as const,
          approvalMode: "never" as const,
          risk: "none" as const,
          reasonCode: "scheduler_default_allow",
        }
      : {
          outcome: "deny" as const,
          approval: "none" as const,
          intentHash,
          policyRevision: intent.policyRevision,
          permissionProfile: null,
          approvalMode: null,
          risk: "unknown" as const,
          requiredProfile: null,
          reasonCode: "policy_required_for_side_effect",
        });
    if (decision.intentHash !== intentHash) {
      return {
        outcome: "deny",
        approval: "none",
        intentHash,
        policyRevision: intent.policyRevision,
        permissionProfile: null,
        approvalMode: null,
        risk: "unknown",
        requiredProfile: null,
        reasonCode: "policy_intent_hash_mismatch",
      };
    }
    return decision;
  }

  async #commitApprovalRequest(
    input: ExecuteToolCallsInput,
    approvalIdValue: ApprovalId,
    intent: CanonicalIntentV1,
    decision: Extract<PolicyDecision, { readonly outcome: "needs_approval" }>,
  ): Promise<void> {
    await this.#actor.submit({
      commandId: nextCommandId(this.#ids.commandIds),
      causationId: input.causationId ?? null,
      correlationId: input.correlationId,
      command: {
        type: "approval.request",
        turnId: input.turnId,
        approvalId: approvalIdValue,
        intentHash: decision.intentHash,
        summary: {
          title: `Approval required for ${intent.tool.name}`,
          risk: decision.risk,
          detailsHash: decision.intentHash,
        },
      },
    });
  }

  async #commitApprovalResolution(
    input: ExecuteToolCallsInput,
    approvalIdValue: ApprovalId,
    intent: CanonicalIntentV1,
    resolution: ApprovalResolverResult,
  ): Promise<void> {
    await this.#actor.submit({
      commandId: nextCommandId(this.#ids.commandIds),
      causationId: input.causationId ?? null,
      correlationId: input.correlationId,
      command: {
        type: "approval.resolve",
        turnId: input.turnId,
        approvalId: approvalIdValue,
        intentHash: hashCanonicalIntent(intent),
        status: resolution.status,
        reason: resolution.reason ?? null,
      },
    });
  }

  async #commitExecutionStarted(input: ExecuteToolCallsInput, item: PreparedCall): Promise<void> {
    input.signal.throwIfAborted();
    await this.#actor.submit({
      commandId: nextCommandId(this.#ids.commandIds),
      causationId: input.causationId ?? null,
      correlationId: input.correlationId,
      command: {
        type: "toolExecution.start",
        turnId: input.turnId,
        stepId: item.call.stepId,
        callId: item.call.callId,
        callIndex: item.call.callIndex,
        name: item.call.name,
        toolRevision: item.definition!.revision,
        argumentsHash: item.call.argumentsHash,
      },
    });
  }

  async #commitTerminalOutput(
    input: ExecuteToolCallsInput,
    item: PreparedCall,
    result: { readonly status: "cancelled" | "denied" | "error" | "ok" | "uncertain" | "unknown_tool"; readonly output: unknown },
  ): Promise<void> {
    const output = result.output as Parameters<typeof hashCanonicalJson>[0];
    await this.#actor.submit({
      commandId: nextCommandId(this.#ids.commandIds),
      causationId: input.causationId ?? null,
      correlationId: input.correlationId,
      command: {
        type: "modelItem.append",
        item: {
          itemType: "tool_output",
          itemId: nextModelItemId(this.#ids.modelItemIds),
          threadId: input.threadId,
          turnId: input.turnId,
          stepId: item.call.stepId,
          callId: item.call.callId,
          callIndex: item.call.callIndex,
          status: result.status,
          output,
          outputHash: hashCanonicalJson(output),
        },
      },
    });
  }
}

function prepareCall(call: NormalizedToolCall, router: ToolRouterSnapshot): PreparedCall {
  const definition = router.resolve(call.name);
  if (!definition) {
    return { call, definition: null, parsedInput: null, validationFailure: "unknown_tool", intentBinding: null, intent: null };
  }
  try {
    return {
      call,
      definition,
      parsedInput: definition.input.parse(JSON.parse(call.argumentsJson)),
      validationFailure: null,
      intentBinding: null,
      intent: null,
    };
  } catch {
    return { call, definition, parsedInput: null, validationFailure: "tool_input_invalid", intentBinding: null, intent: null };
  }
}

async function prepareIntentBinding(
  item: PreparedCall,
  signal: AbortSignal,
): Promise<{ readonly prepared: PreparedCall } | { readonly error: string }> {
  try {
    const intentBinding = item.definition!.prepareIntentBinding
      ? await item.definition!.prepareIntentBinding(item.parsedInput, { signal })
      : null;
    return { prepared: { ...item, intentBinding } };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

function createIntent(
  input: ExecuteToolCallsInput,
  item: PreparedCall,
  preconditions: JsonValue | null,
): { readonly intent: CanonicalIntentV1 } | { readonly error: string } {
  try {
    return {
      intent: createToolCallIntentV1({
        call: {
          threadId: input.threadId,
          turnId: input.turnId,
          stepId: item.call.stepId,
          callId: item.call.callId,
          callIndex: item.call.callIndex,
        },
        tool: { name: item.definition!.name, revision: item.definition!.revision },
        argumentsHash: item.call.argumentsHash,
        arguments: item.parsedInput as JsonValue,
        preconditions,
        snapshot: {
          toolCatalogRevision: input.snapshot.tools.catalogRevision,
          visibleSpecsHash: input.snapshot.tools.visibleSpecsHash,
        },
        environment: {
          cwd: input.snapshot.environment.cwd,
          workspaceRoots: input.snapshot.environment.workspaceRoots,
          platform: input.snapshot.environment.platform,
        },
        policyRevision: input.snapshot.policyRevision,
        backend: item.definition!.backend,
      }),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Invalid canonical intent" };
  }
}

function blockingTerminalResult(
  result: { readonly status: string; readonly output: unknown },
): ExecuteToolCallsResult | null {
  const code = outputErrorCode(result.output);
  if (result.status === "uncertain") {
    return {
      type: "uncertain",
      failure: { code: code ?? "tool_execution_uncertain", message: "Tool execution outcome is uncertain" },
    };
  }
  if (result.status === "cancelled") {
    return { type: "cancelled" };
  }
  if (result.status !== "error") {
    return null;
  }
  if (code === "tool_output_exceeded" || code === "tool_output_invalid" || code === "tool_timeout") {
    return { type: "failed", failure: { code, message: "Tool execution failed before the next sampling step" } };
  }
  return null;
}

function outputErrorCode(output: unknown): string | null {
  if (typeof output !== "object" || output === null || !("error" in output)) {
    return null;
  }
  const error = output.error;
  if (typeof error !== "object" || error === null || !("code" in error) || typeof error.code !== "string") {
    return null;
  }
  return error.code;
}

function syntheticFailureOutput(item: PreparedCall): { readonly status: "error" | "unknown_tool"; readonly output: unknown } {
  if (!item.definition) {
    return { status: "unknown_tool", output: { error: { code: "unknown_tool", name: item.call.name } } };
  }
  return { status: "error", output: { error: { code: item.validationFailure ?? "tool_input_invalid" } } };
}

function policyDeniedOutput(reasonCode: string): { readonly status: "denied"; readonly output: unknown } {
  return { status: "denied", output: { error: { code: "policy_denied", reasonCode } } };
}

function cancelledOutput(): { readonly status: "cancelled"; readonly output: unknown } {
  return { status: "cancelled", output: { error: { code: "cancelled" } } };
}

function errorOutput(code: string, message: string): { readonly status: "error"; readonly output: unknown } {
  return { status: "error", output: { error: { code, message } } };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runPreparedTool(
  item: PreparedCall,
  signal: AbortSignal,
): Promise<{ readonly status: "cancelled" | "error" | "ok" | "uncertain"; readonly output: unknown }> {
  return executeToolWithEnvelope({
    input: item.parsedInput,
    execute: item.definition!.execute,
    signal,
    ...(item.definition!.timeoutMs !== undefined ? { timeoutMs: item.definition!.timeoutMs } : {}),
    ...(item.definition!.outputLimits !== undefined ? { outputLimits: item.definition!.outputLimits } : {}),
  });
}

function nextCommandId(source: IdSource): CommandId {
  return commandId(source.next());
}

function nextModelItemId(source: IdSource): ModelItemId {
  return modelItemId(source.next());
}

function nextApprovalId(source: IdSource | null, turnId: TurnId, callId: string, intentHash: string): ApprovalId {
  if (source) {
    return approvalId(source.next());
  }
  return approvalId(`approval:${turnId}:${callId}:${intentHash}`);
}
