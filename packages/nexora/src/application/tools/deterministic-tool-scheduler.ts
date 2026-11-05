import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import { createToolCallIntentV2, hashCanonicalIntent, type CanonicalIntentV2 } from "../../domain/canonical-intent.js";
import type { ApprovalPurpose } from "../../domain/approval.js";
import type { JsonValue } from "../../domain/json-value.js";
import type { ActivityRef, ApprovalId, CommandId, CorrelationId, ModelItemId, ThreadId, TurnId } from "../../domain/model.js";
import { approvalId, commandId, modelItemId } from "../../domain/model.js";
import type { PolicyDecision, PolicyEvaluationInput } from "../../domain/policy.js";
import type { ValidatedStepSnapshot } from "../../domain/step-snapshot.js";
import type { IdSource } from "../../ports/id-source.js";
import { ThreadActorStoppedError, type CommittedCommandResult } from "../actor/thread-actor.js";
import type { ThreadCommandSubmission } from "../actor/thread-command.js";
import type { NormalizedToolCall } from "../agent/model-response-normalizer.js";
import type { ApprovalResolver, ApprovalResolverResult } from "./approval-resolver.js";
import { DefaultSideEffectSafetyGate, type SideEffectSafetyGate } from "./side-effect-safety-gate.js";
import { executeToolWithEnvelope, validateToolOutput, type ToolExecutionEnvelopeResult } from "./tool-execution-envelope.js";
import type { RegisteredToolDefinition, ToolExecutionContext, ToolIntentBinding, ToolRouterSnapshot, ToolSideEffect } from "./tool-registry.js";

export type { ApprovalResolver, ApprovalResolverInput, ApprovalResolverResult } from "./approval-resolver.js";

export interface ToolSchedulerCommandSink {
  /** Resolves only after the journal durability barrier covers the command. */
  submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult>;
}

export interface ToolPolicy { evaluate(input: PolicyEvaluationInput): PolicyDecision; }
export type ToolSchedulerPhaseChange = (
  from: "sampling" | "awaitingApproval" | "executingTools",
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
  readonly commitArtifact?: ToolExecutionContext["commitArtifact"];
  readonly ownResource?: (resource: Promise<unknown>) => void;
  readonly ids: { readonly commandIds: IdSource; readonly modelItemIds: IdSource };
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

type TerminalResult = { readonly status: "cancelled" | "denied" | "error" | "ok" | "uncertain" | "unknown_tool"; readonly output: JsonValue };
interface PreparedCall {
  readonly call: NormalizedToolCall;
  readonly definition: RegisteredToolDefinition | null;
  readonly parsedInput: unknown;
  readonly validationFailure: string | null;
  readonly intentBinding: ToolIntentBinding | null;
  readonly intent: CanonicalIntentV2 | null;
  readonly approvalId: ApprovalId | null;
  readonly metadataLossApprovalId: ApprovalId | null;
}
type GatedCall = { readonly prepared: PreparedCall; readonly result?: TerminalResult };

function gateTool(definition: RegisteredToolDefinition): { name: string; sideEffect: ToolSideEffect; duplicateExecutionGuard?: "preimage" } {
  return {
    name: definition.name,
    sideEffect: definition.sideEffect,
    ...(definition.duplicateExecutionGuard === undefined ? {} : { duplicateExecutionGuard: definition.duplicateExecutionGuard }),
  };
}

export class DeterministicToolScheduler {
  readonly #options: DeterministicToolSchedulerOptions;
  readonly #sideEffectSafetyGate: SideEffectSafetyGate;
  #phase: "sampling" | "awaitingApproval" | "executingTools" = "sampling";

  constructor(options: DeterministicToolSchedulerOptions) {
    this.#options = options;
    this.#sideEffectSafetyGate = options.sideEffectSafetyGate ?? new DefaultSideEffectSafetyGate();
  }

  async executeToolCalls(input: ExecuteToolCallsInput): Promise<ExecuteToolCallsResult> {
    const calls = [...input.calls].sort((left, right) => left.callIndex - right.callIndex);
    const gated: GatedCall[] = [];
    let blocking: ExecuteToolCallsResult | null = null;
    for (const call of calls) {
      const prepared = prepareCall(call, this.#options.router);
      const item = blocking ? { prepared, result: skippedOutput(blocking) } : await this.#prepareAndGate(input, prepared);
      gated.push(item);
      if (item.result) blocking = combineBlocking(blocking, blockingTerminalResult(item.result));
    }
    if (gated.length === 0) return { type: "completed" };
    await this.#changePhase("executingTools");

    let index = 0;
    while (index < gated.length) {
      const current = gated[index]!;
      if (current.result || blocking || input.signal.aborted) {
        const result = current.result ?? (blocking ? skippedOutput(blocking) : cancelledOutput());
        await this.#commitTerminalOutput(input, current.prepared, result);
        blocking = combineBlocking(blocking, blockingTerminalResult(result));
        index += 1;
        continue;
      }
      const batch: GatedCall[] = [current];
      index += 1;
      if (current.prepared.definition!.concurrency === "parallel-safe") {
        while (index < gated.length) {
          const next = gated[index]!;
          if (next.result || next.prepared.definition!.concurrency !== "parallel-safe") break;
          batch.push(next);
          index += 1;
        }
      }
      // Revalidate immediately before this batch, not just once after all approvals.
      const revalidated: GatedCall[] = [];
      for (const item of batch) {
        const updated = blocking ? { prepared: item.prepared, result: skippedOutput(blocking) } : await this.#revalidate(input, item, false);
        revalidated.push(updated);
        if (updated.result) blocking = combineBlocking(blocking, blockingTerminalResult(updated.result));
      }
      await this.#changePhase("executingTools");
      const started: GatedCall[] = [];
      for (const item of revalidated) {
        if (item.result || blocking || input.signal.aborted) {
          started.push({ prepared: item.prepared, result: item.result ?? (blocking ? skippedOutput(blocking) : cancelledOutput()) });
          continue;
        }
        // Writer failures propagate immediately: no synthetic output or handler is safe then.
        try {
          await this.#commitExecutionStarted(input, item.prepared);
          started.push(item);
        } catch (error) {
          if (!(error instanceof ThreadActorStoppedError) || !input.signal.aborted) throw error;
          const result = cancelledOutput();
          started.push({ prepared: item.prepared, result });
          blocking = combineBlocking(blocking, { type: "cancelled" });
        }
      }
      const executable: GatedCall[] = [];
      for (const item of started) {
        const updated = item.result ? item : await this.#revalidate(input, item, true);
        executable.push(updated);
        if (updated.result) blocking = combineBlocking(blocking, blockingTerminalResult(updated.result));
      }
      const results = await Promise.all(executable.map((item) => {
        if (item.result) return item.result;
        if (blocking) return skippedOutput(blocking);
        return runPreparedTool(item.prepared, input.signal, this.#options);
      }));
      // Drain every result in stable callIndex order even when an earlier sibling blocks.
      for (let resultIndex = 0; resultIndex < results.length; resultIndex += 1) {
        const result = results[resultIndex]!;
        await this.#commitTerminalOutput(input, executable[resultIndex]!.prepared, result);
        blocking = combineBlocking(blocking, blockingTerminalResult(result));
      }
    }
    return blocking ?? { type: "completed" };
  }

  async #prepareAndGate(input: ExecuteToolCallsInput, item: PreparedCall): Promise<GatedCall> {
    if (input.signal.aborted) return { prepared: item, result: cancelledOutput() };
    if (!item.definition || item.validationFailure) return { prepared: item, result: syntheticFailureOutput(item) };
    if (!routerMatchesSnapshot(this.#options.router, input.snapshot)) {
      return { prepared: item, result: errorOutput("tool_router_snapshot_mismatch", "Tool router does not match captured snapshot") };
    }
    let prepared: PreparedCall;
    try {
      const binding = item.definition.prepareIntentBinding
        ? await item.definition.prepareIntentBinding(item.parsedInput, { signal: input.signal }) : null;
      if (input.signal.aborted) return { prepared: item, result: cancelledOutput() };
      const intent = createIntent(input, item, binding);
      prepared = { ...item, intentBinding: binding, intent, approvalId: null, metadataLossApprovalId: null };
    } catch (error) {
      return { prepared: item, result: input.signal.aborted ? cancelledOutput() : errorOutput("intent_binding_invalid", errorMessage(error)) };
    }
    let decision: PolicyDecision;
    try { decision = this.#decidePolicy(prepared.intent!, prepared); }
    catch (error) { return { prepared, result: errorOutput("policy_evaluation_failed", errorMessage(error)) }; }
    if (input.signal.aborted) return { prepared, result: cancelledOutput() };
    if (decision.outcome === "deny") return { prepared, result: policyDeniedOutput(decision.reasonCode) };
    try {
      const gate = this.#sideEffectSafetyGate.decide({ tool: gateTool(prepared.definition!) });
      if (gate.outcome === "deny") return { prepared, result: policyDeniedOutput(gate.reasonCode) };
    } catch (error) { return { prepared, result: errorOutput("side_effect_gate_failed", errorMessage(error)) }; }
    if (decision.outcome === "needs_approval") {
      const approval = await this.#approve(input, prepared, decision, "execution");
      if (approval.result) return { prepared, result: approval.result };
      prepared = { ...prepared, approvalId: approval.approvalId };
    }
    if (prepared.intent!.metadataLoss.length > 0) {
      const metadataDecision: Extract<PolicyDecision, { readonly outcome: "needs_approval" }> = {
        outcome: "needs_approval", approval: "required", intentHash: hashCanonicalIntent(prepared.intent!),
        policyRevision: prepared.intent!.policyRevision, permissionProfile: decision.permissionProfile,
        approvalMode: "always", risk: "write", requiredProfile: "workspace-write", reasonCode: "approval_required",
      };
      const approval = await this.#approve(input, prepared, metadataDecision, "metadata-loss");
      if (approval.result) return { prepared, result: approval.result };
      prepared = { ...prepared, metadataLossApprovalId: approval.approvalId };
    }
    return { prepared };
  }

  async #approve(input: ExecuteToolCallsInput, prepared: PreparedCall,
    decision: Extract<PolicyDecision, { readonly outcome: "needs_approval" }>, purpose: ApprovalPurpose,
  ): Promise<{ readonly approvalId: ApprovalId; readonly result?: TerminalResult }> {
    const id = nextApprovalId(this.#options.approvalIds ?? null, input.turnId, prepared.call.callId, decision.intentHash, purpose);
    if (input.signal.aborted) return { approvalId: id, result: cancelledOutput() };
    try {
      await this.#changePhase("awaitingApproval");
      if (input.signal.aborted) return { approvalId: id, result: cancelledOutput() };
      await this.#options.actor.submit({
      commandId: nextCommandId(this.#options.ids.commandIds), causationId: input.causationId ?? null, correlationId: input.correlationId,
      command: {
        type: "approval.request", turnId: input.turnId, approvalId: id, intentHash: decision.intentHash,
        intentSchemaVersion: 2, purpose,
        summary: { title: `Approval required for ${prepared.intent!.tool.name} (${purpose})`, risk: decision.risk, detailsHash: decision.intentHash },
      },
      });
    } catch (error) {
      if (!(error instanceof ThreadActorStoppedError) || !input.signal.aborted) throw error;
      return { approvalId: id, result: cancelledOutput() };
    }
    let resolution: ApprovalResolverResult;
    let resolverFailed = false;
    try {
      resolution = input.signal.aborted ? { status: "cancelled", reason: "approval_wait_cancelled" }
        : this.#options.approvalResolver ? await resolveWithAbort(this.#options.approvalResolver, {
          approvalId: id, intent: prepared.intent!, decision, purpose, signal: input.signal,
        }) : { status: "denied", reason: "approval_resolver_unavailable" };
    } catch (error) {
      resolverFailed = !input.signal.aborted;
      resolution = { status: "cancelled", reason: resolverFailed ? "approval_resolver_failed" : "approval_wait_cancelled" };
    }
    if (input.signal.aborted && resolution.status === "approved") resolution = { status: "cancelled", reason: "approval_wait_cancelled" };
    const commitResolution = () => this.#options.actor.submit({
      commandId: nextCommandId(this.#options.ids.commandIds), causationId: input.causationId ?? null, correlationId: input.correlationId,
      command: { type: "approval.resolve", turnId: input.turnId, approvalId: id, intentHash: decision.intentHash, status: resolution.status, reason: resolution.reason ?? null },
    });
    try { await commitResolution(); }
    catch (error) {
      if (!(error instanceof ThreadActorStoppedError) || !input.signal.aborted) throw error;
      resolution = { status: "cancelled", reason: "approval_wait_cancelled" };
      await commitResolution();
    }
    if (resolverFailed) return { approvalId: id, result: errorOutput("approval_resolver_failed", "Approval resolver failed") };
    if (resolution.status !== "approved") return { approvalId: id, result: resolution.status === "cancelled" ? cancelledOutput() : policyDeniedOutput(`approval_${resolution.status}`) };
    return { approvalId: id };
  }

  async #revalidate(input: ExecuteToolCallsInput, item: GatedCall, started: boolean): Promise<GatedCall> {
    if (input.signal.aborted) return { prepared: item.prepared, result: cancelledOutput() };
    try {
      await item.prepared.intentBinding?.revalidate(input.signal);
      if (input.signal.aborted) return { prepared: item.prepared, result: cancelledOutput() };
      // Reuse precisely the bound resources and execution closure that were approved.
      const intent = createIntent(input, item.prepared, item.prepared.intentBinding);
      if (hashCanonicalIntent(intent) !== hashCanonicalIntent(item.prepared.intent!)) throw new Error("intent_preconditions_changed");
      const gate = this.#sideEffectSafetyGate.decide({ tool: gateTool(item.prepared.definition!) });
      if (gate.outcome === "deny") return { prepared: item.prepared, result: policyDeniedOutput(gate.reasonCode) };
      return item;
    } catch (error) {
      if (input.signal.aborted) return { prepared: item.prepared, result: cancelledOutput() };
      const code = errorCode(error);
      const explicitExpectedHash = typeof item.prepared.parsedInput === "object" && item.prepared.parsedInput !== null && "expectedSha256" in item.prepared.parsedInput;
      if (!started && !explicitExpectedHash && (code === "intent_preconditions_changed" || code === "file_precondition_changed")) {
        return this.#prepareAndGate(input, item.prepared);
      }
      return { prepared: item.prepared, result: errorOutput(started ? "intent_changed_after_started" : "intent_revalidation_failed", errorMessage(error)) };
    }
  }

  #decidePolicy(intent: CanonicalIntentV2, item: PreparedCall): PolicyDecision {
    const intentHash = hashCanonicalIntent(intent);
    const decision = this.#options.policy?.evaluate({ intent, tool: { name: item.definition!.name, revision: item.definition!.revision, sideEffect: item.definition!.sideEffect } })
      ?? (item.definition!.sideEffect === "none" ? {
        outcome: "allow" as const, approval: "none" as const, intentHash, policyRevision: intent.policyRevision,
        permissionProfile: "untrusted" as const, approvalMode: "never" as const, risk: "none" as const, reasonCode: "scheduler_default_allow",
      } : {
        outcome: "deny" as const, approval: "none" as const, intentHash, policyRevision: intent.policyRevision,
        permissionProfile: null, approvalMode: null, risk: "unknown" as const, requiredProfile: null, reasonCode: "policy_required_for_side_effect",
      });
    if (decision.intentHash !== intentHash || decision.policyRevision !== intent.policyRevision) return {
      outcome: "deny", approval: "none", intentHash, policyRevision: intent.policyRevision, permissionProfile: null,
      approvalMode: null, risk: "unknown", requiredProfile: null, reasonCode: "policy_intent_hash_mismatch",
    };
    return decision;
  }

  async #changePhase(to: "awaitingApproval" | "executingTools"): Promise<void> {
    if (this.#phase === to) return;
    await this.#options.changePhase?.(this.#phase, to);
    this.#phase = to;
  }

  async #commitExecutionStarted(input: ExecuteToolCallsInput, item: PreparedCall): Promise<void> {
    await this.#options.actor.submit({
      commandId: nextCommandId(this.#options.ids.commandIds), causationId: input.causationId ?? null, correlationId: input.correlationId,
      command: {
        type: "toolExecution.start", turnId: input.turnId, stepId: item.call.stepId, callId: item.call.callId,
        callIndex: item.call.callIndex, name: item.call.name, toolRevision: item.definition!.revision, argumentsHash: item.call.argumentsHash,
        executionSchemaVersion: 2, intent: item.intent!, intentHash: hashCanonicalIntent(item.intent!),
        approvalId: item.approvalId, metadataLossApprovalId: item.metadataLossApprovalId,
      },
    });
  }

  async #commitTerminalOutput(input: ExecuteToolCallsInput, item: PreparedCall, result: TerminalResult): Promise<void> {
    const validated = validateToolOutput(result as ToolExecutionEnvelopeResult, item.definition?.outputLimits);
    const output = validated.output;
    await this.#options.actor.submit({
      commandId: nextCommandId(this.#options.ids.commandIds), causationId: input.causationId ?? null, correlationId: input.correlationId,
      command: { type: "modelItem.append", item: {
        itemType: "tool_output", itemId: nextModelItemId(this.#options.ids.modelItemIds), threadId: input.threadId, turnId: input.turnId,
        stepId: item.call.stepId, callId: item.call.callId, callIndex: item.call.callIndex, status: validated.status, output, outputHash: hashCanonicalJson(output),
      } },
    });
  }
}

function routerMatchesSnapshot(router: ToolRouterSnapshot, snapshot: ValidatedStepSnapshot): boolean {
  return router.catalogRevision === snapshot.tools.catalogRevision && router.visibleSpecsHash === snapshot.tools.visibleSpecsHash
    && hashCanonicalJson(router.entries as unknown as JsonValue) === hashCanonicalJson(snapshot.tools.entries as unknown as JsonValue)
    && hashCanonicalJson(router.visibleSpecs as unknown as JsonValue) === hashCanonicalJson(snapshot.tools.visibleSpecs as unknown as JsonValue);
}

function prepareCall(call: NormalizedToolCall, router: ToolRouterSnapshot): PreparedCall {
  const definition = router.resolve(call.name);
  const base = { call, definition, intentBinding: null, intent: null, approvalId: null, metadataLossApprovalId: null };
  if (!definition) return { ...base, parsedInput: null, validationFailure: "unknown_tool" };
  try {
    const raw = JSON.parse(call.argumentsJson) as JsonValue;
    if (hashCanonicalJson(raw) !== call.argumentsHash) throw new Error("tool_arguments_hash_mismatch");
    return { ...base, parsedInput: definition.input.parse(raw), validationFailure: null };
  } catch { return { ...base, parsedInput: null, validationFailure: "tool_input_invalid" }; }
}

function createIntent(input: ExecuteToolCallsInput, item: PreparedCall, binding: ToolIntentBinding | null): CanonicalIntentV2 {
  return createToolCallIntentV2({
    call: { threadId: input.threadId, turnId: input.turnId, stepId: item.call.stepId, callId: item.call.callId, callIndex: item.call.callIndex },
    tool: { name: item.definition!.name, revision: item.definition!.revision }, argumentsHash: item.call.argumentsHash,
    arguments: JSON.parse(item.call.argumentsJson) as JsonValue, preconditions: binding?.preconditions ?? null,
    metadataLoss: binding?.metadataLoss ?? [], snapshot: { toolCatalogRevision: input.snapshot.tools.catalogRevision, visibleSpecsHash: input.snapshot.tools.visibleSpecsHash },
    environment: { cwd: input.snapshot.environment.cwd, workspaceRoots: input.snapshot.environment.workspaceRoots, platform: input.snapshot.environment.platform },
    policyRevision: input.snapshot.policyRevision, backend: item.definition!.backend,
  });
}

function blockingTerminalResult(result: TerminalResult): ExecuteToolCallsResult | null {
  const code = outputErrorCode(result.output);
  if (result.status === "uncertain") return { type: "uncertain", failure: { code: code ?? "tool_execution_uncertain", message: "Tool execution outcome is uncertain" } };
  if (result.status === "cancelled") return { type: "cancelled" };
  if (result.status === "denied" && typeof result.output === "object" && result.output !== null && "error" in result.output) {
    const error = result.output.error;
    if (typeof error === "object" && error !== null && "reasonCode" in error && typeof error.reasonCode === "string" && error.reasonCode.startsWith("approval_")) {
      return { type: "failed", failure: { code: error.reasonCode, message: "Tool approval was not granted" } };
    }
  }
  if (result.status === "error" && ["tool_output_exceeded", "tool_output_invalid", "tool_timeout", "approval_resolver_failed", "tool_router_snapshot_mismatch", "intent_changed_after_started", "policy_evaluation_failed", "side_effect_gate_failed"].includes(code ?? "")) {
    return { type: "failed", failure: { code: code!, message: "Tool execution failed before the next sampling step" } };
  }
  return null;
}
function combineBlocking(left: ExecuteToolCallsResult | null, right: ExecuteToolCallsResult | null): ExecuteToolCallsResult | null {
  if (!left) return right;
  if (!right) return left;
  const rank = { completed: 0, failed: 1, cancelled: 2, uncertain: 3 };
  return rank[right.type] > rank[left.type] ? right : left;
}
function outputErrorCode(output: JsonValue): string | null {
  if (typeof output !== "object" || output === null || !("error" in output)) return null;
  const error = output.error;
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : null;
}
function syntheticFailureOutput(item: PreparedCall): TerminalResult {
  return !item.definition ? { status: "unknown_tool", output: { error: { code: "unknown_tool", name: item.call.name } } }
    : { status: "error", output: { error: { code: item.validationFailure ?? "tool_input_invalid" } } };
}
function policyDeniedOutput(reasonCode: string): TerminalResult { return { status: "denied", output: { error: { code: "policy_denied", reasonCode } } }; }
function cancelledOutput(): TerminalResult { return { status: "cancelled", output: { error: { code: "cancelled" } } }; }
function errorOutput(code: string, message: string): TerminalResult { return { status: "error", output: { error: { code, message } } }; }
function skippedOutput(blocking: ExecuteToolCallsResult): TerminalResult {
  return blocking.type === "cancelled" ? cancelledOutput() : errorOutput("tool_batch_stopped", "Tool was not executed after a blocking outcome");
}
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : errorMessage(error);
}
async function runPreparedTool(item: PreparedCall, signal: AbortSignal, options: DeterministicToolSchedulerOptions): Promise<ToolExecutionEnvelopeResult> {
  return executeToolWithEnvelope({ input: item.parsedInput,
    execute: item.intentBinding?.execute ? (_input, context) => item.intentBinding!.execute!(context) : item.definition!.execute,
    signal, metadataLossApproved: item.metadataLossApprovalId !== null,
    ...(options.commitArtifact ? { commitArtifact: options.commitArtifact } : {}),
    ...(options.ownResource ? { ownResource: options.ownResource } : {}),
    ...(item.definition!.timeoutMs !== undefined ? { timeoutMs: item.definition!.timeoutMs } : {}),
    ...(item.definition!.cancellationGraceMs !== undefined ? { cancellationGraceMs: item.definition!.cancellationGraceMs } : {}),
    ...(item.definition!.outputLimits !== undefined ? { outputLimits: item.definition!.outputLimits } : {}),
  });
}
async function resolveWithAbort(resolver: ApprovalResolver, input: Parameters<ApprovalResolver["resolve"]>[0]): Promise<ApprovalResolverResult> {
  let onAbort!: () => void;
  try {
    const aborted = new Promise<ApprovalResolverResult>((resolve) => {
      onAbort = () => resolve({ status: "cancelled", reason: "approval_wait_cancelled" });
      input.signal.addEventListener("abort", onAbort, { once: true });
      if (input.signal.aborted) onAbort();
    });
    const resolution = Promise.resolve().then(() => input.signal.aborted ? { status: "cancelled" as const } : resolver.resolve(input));
    return await Promise.race([resolution, aborted]);
  } finally { input.signal.removeEventListener("abort", onAbort); }
}
function nextCommandId(source: IdSource): CommandId { return commandId(source.next()); }
function nextModelItemId(source: IdSource): ModelItemId { return modelItemId(source.next()); }
function nextApprovalId(source: IdSource | null, turnId: TurnId, callId: string, intentHash: string, purpose: ApprovalPurpose): ApprovalId {
  return approvalId(source ? source.next() : `approval:${turnId}:${callId}:${intentHash}:${purpose}`);
}
