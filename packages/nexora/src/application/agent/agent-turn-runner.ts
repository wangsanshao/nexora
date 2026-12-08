import type { CorrelationId, DomainFailure, SamplingStepId, SamplingStepUsage, ThreadId } from "../../domain/model.js";
import { commandId, samplingStepId } from "../../domain/model.js";
import type { IdSource } from "../../ports/id-source.js";
import { nullLogger, type Logger } from "../../ports/logger.js";
import { nullTelemetry, type Telemetry, type TelemetrySpan } from "../../ports/telemetry.js";
import { ModelProviderError, classifyModelProviderFailure, type ModelProvider, type ModelProviderFailure } from "../../ports/model-provider.js";
import type { CommittedCommandResult } from "../actor/thread-actor.js";
import type { ThreadCommand, ThreadCommandSubmission } from "../actor/thread-command.js";
import type { TurnTaskContext, TurnTaskOutcome, TurnTaskRunner } from "../actor/turn-task.js";
import { DeterministicToolScheduler, type ApprovalResolver, type ToolPolicy } from "../tools/deterministic-tool-scheduler.js";
import type { SideEffectSafetyGate } from "../tools/side-effect-safety-gate.js";
import type { ToolExecutionContext, ToolRouterSnapshot } from "../tools/tool-registry.js";
import { ContextBudgetError, contextBudgetFailureMessages } from "./context-budget.js";
import { StepSnapshotLimitError } from "../actor/step-snapshot-capture.js";
import type { ContextManager } from "./context-manager.js";
import type { CompletedModelResponse } from "./model-response-collector.js";
import { collectModelResponseWithRetry, type ModelRetryPolicy } from "./model-request-retry.js";
import { streamDeltaFromProviderEvent, type AgentStreamDelta } from "./stream-delta.js";
import { normalizeCompletedModelResponse, type ModelResponseNormalizerIds, type NormalizedToolCall } from "./model-response-normalizer.js";

export interface AgentTurnRunnerActorPort {
  state(): { readonly modelItems: readonly import("../../domain/model.js").ModelItem[] } | null;
  submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult>;
}

export interface AgentTurnRunnerOptions {
  readonly threadId: ThreadId;
  readonly actor: AgentTurnRunnerActorPort;
  readonly provider: ModelProvider;
  readonly contextManager: ContextManager;
  readonly toolRouter: ToolRouterSnapshot;
  readonly toolPolicy?: ToolPolicy;
  readonly approvalResolver?: ApprovalResolver;
  readonly sideEffectSafetyGate?: SideEffectSafetyGate;
  readonly commitArtifact?: ToolExecutionContext["commitArtifact"];
  readonly ids: ModelResponseNormalizerIds & {
    readonly samplingStepIds: IdSource;
    readonly commandIds: IdSource;
    readonly approvalIds?: IdSource;
  };
  readonly correlationId: CorrelationId;
  readonly maxSamplingSteps: number;
  /** Overrides for the per-request retry budget. */
  readonly retryPolicy?: Partial<ModelRetryPolicy>;
  /** Advisory stream text for interactive surfaces; never persisted. */
  readonly onDelta?: (delta: AgentStreamDelta) => void;
  /** Operational logging only; never content, and never allowed to fail the Turn. */
  readonly logger?: Logger;
  readonly telemetry?: Telemetry;
  readonly turnSpan?: TelemetrySpan;
}

export class AgentTurnRunner implements TurnTaskRunner {
  readonly #options: AgentTurnRunnerOptions;
  readonly #logger: Logger;
  readonly #telemetry: Telemetry;
  readonly #turnSpan: TelemetrySpan | undefined;

  constructor(options: AgentTurnRunnerOptions) {
    if (!Number.isSafeInteger(options.maxSamplingSteps) || options.maxSamplingSteps <= 0) throw new RangeError("maxSamplingSteps must be a positive safe integer");
    this.#options = options;
    this.#logger = options.logger ?? nullLogger;
    this.#telemetry = options.telemetry ?? nullTelemetry;
    this.#turnSpan = options.turnSpan;
  }

  async run(context: TurnTaskContext): Promise<TurnTaskOutcome> {
    for (let ordinal = 1; ordinal <= this.#options.maxSamplingSteps; ordinal += 1) {
      if (context.signal.aborted) return { type: "cancelled" };
      const stepId = nextSamplingStepId(this.#options.ids.samplingStepIds);
      const stepLogger = this.#logger.child({ stepId });
      const requestStartedMs = Date.now();
      let retries = 0;
      const modelSpan = this.#turnSpan?.child("nexora.model.request", {
        stepOrdinal: ordinal,
        provider: this.#options.provider.id,
      });
      let snapshot;
      let stepActive = false;
      const acceptedCalls: NormalizedToolCall[] = [];
      try {
        snapshot = await context.startSamplingStep(stepId, ordinal);
        stepActive = true;
        const state = this.#options.actor.state();
        if (!state) throw new Error("Thread state is unavailable");
        const request = await this.#options.contextManager.prepareModelRequest({ snapshot, modelItems: state.modelItems }, context.signal);
        const onDelta = this.#options.onDelta;
        const response = await collectModelResponseWithRetry({
          provider: this.#options.provider,
          request,
          signal: context.signal,
          ...(this.#options.retryPolicy ? { policy: this.#options.retryPolicy } : {}),
          onRetry: (observation) => {
            retries += 1;
            this.#telemetry.counter("nexora.model.retries", 1, { provider: this.#options.provider.id, code: observation.code ?? "unknown" });
            stepLogger.warn("model.request.retried", {
              attempt: observation.attempt,
              delayMs: observation.delayMs,
              kind: observation.kind,
              code: observation.code,
              stepOrdinal: ordinal,
            });
          },
          ...(onDelta
            ? {
                onDelta: (event) => {
                  const delta = streamDeltaFromProviderEvent({ turnId: context.turnId, stepId, event });
                  if (!delta) return;
                  try {
                    onDelta(delta);
                  } catch {
                    // Deltas are advisory; a surface must not fail the Turn.
                  }
                },
              }
            : {}),
        });
        const requestDurationMs = Date.now() - requestStartedMs;
        stepLogger.info("model.request.completed", {
          stepOrdinal: ordinal,
          durationMs: requestDurationMs,
          retries,
          ...usageLogFields(response),
        });
        modelSpan?.end("ok", { status: "completed" });
        this.#telemetry.histogram("nexora.model.request.duration", requestDurationMs, {
          provider: this.#options.provider.id,
          status: "completed",
        });
        for (const [kind, tokens] of Object.entries(tokenCounters(response))) {
          this.#telemetry.counter("nexora.model.tokens", tokens, { provider: this.#options.provider.id, kind });
        }
        const normalized = normalizeCompletedModelResponse({ threadId: this.#options.threadId, turnId: context.turnId, stepId, response, ids: this.#options.ids });
        for (const command of normalized.modelItemCommands) {
          if (context.signal.aborted) break;
          try { await this.#submit(context, command); }
          catch (error) { if (context.signal.aborted) break; throw error; }
          if (command.type === "modelItem.append" && command.item.itemType === "tool_call") {
            const callId = command.item.callId;
            acceptedCalls.push(normalized.toolCalls.find((call) => call.callId === callId)!);
          }
        }
        if (!context.signal.aborted) {
          for (const command of normalized.agentItemCommands) {
            if (context.signal.aborted) break;
            try { await this.#submit(context, command); }
            catch (error) { if (context.signal.aborted) break; throw error; }
          }
        }
        await context.completeSamplingStep(stepId, samplingUsage(response), response.requestId);
        stepActive = false;
        if (acceptedCalls.length === 0) return context.signal.aborted ? { type: "cancelled" } : { type: "completed" };
        const toolStartedMs = Date.now();
        const toolSpan = this.#turnSpan?.child("nexora.tool.execute", { toolCount: acceptedCalls.length });
        const toolResult = await this.#scheduler(context).executeToolCalls({
          threadId: this.#options.threadId, turnId: context.turnId, calls: acceptedCalls, snapshot,
          correlationId: this.#options.correlationId, signal: context.signal,
        });
        const toolDurationMs = Date.now() - toolStartedMs;
        stepLogger.info("tool.execution.completed", {
          stepOrdinal: ordinal,
          toolCount: acceptedCalls.length,
          durationMs: toolDurationMs,
          status: toolResult.type,
        });
        toolSpan?.end(toolResult.type === "completed" ? "ok" : "error", { status: toolResult.type });
        this.#telemetry.histogram("nexora.tool.execution.duration", toolDurationMs, { status: toolResult.type });
        if (toolResult.type !== "completed") return toolResult;
        if (context.signal.aborted) return { type: "cancelled" };
        await this.#submit(context, { type: "turn.changePhase", turnId: context.turnId, from: "executingTools", to: "sampling" });
      } catch (error) {
        const failure = failureFromError(error);
        modelSpan?.end("error", { code: failure.code });
        this.#telemetry.histogram("nexora.model.request.duration", Date.now() - requestStartedMs, {
          provider: this.#options.provider.id,
          status: "failed",
        });
        stepLogger.error("sampling.step.failed", { stepOrdinal: ordinal, code: failure.code }, error);
        if (stepActive) {
          try {
            if (acceptedCalls.length > 0 && snapshot) {
              // The response completed, but the failure happened after it; keep
              // the step's accounting unknown rather than inventing numbers.
              await context.completeSamplingStep(stepId, null, null);
              // Accepted calls still own terminal outputs on a healthy writer.
              const controller = new AbortController();
              controller.abort(error);
              const result = await this.#scheduler(context).executeToolCalls({ threadId: this.#options.threadId, turnId: context.turnId, calls: acceptedCalls, snapshot,
                correlationId: this.#options.correlationId, signal: controller.signal });
              if (result.type === "uncertain") return result;
            } else {
              await context.failSamplingStep(stepId, failure);
            }
          } catch { return { type: "uncertain", failure }; }
        }
        return context.signal.aborted ? { type: "cancelled" } : { type: "failed", failure };
      }
    }
    this.#logger.warn("sampling.steps.exceeded", { maxSamplingSteps: this.#options.maxSamplingSteps });
    return {
      type: "failed",
      failure: { code: "max_sampling_steps_exceeded", message: `Model-tool loop exceeded max sampling steps (exceeded ${this.#options.maxSamplingSteps} sampling steps)` },
    };
  }

  #scheduler(context: TurnTaskContext): DeterministicToolScheduler {
    return new DeterministicToolScheduler({
      actor: context.commandSink, router: this.#options.toolRouter,
      ...(this.#options.toolPolicy ? { policy: this.#options.toolPolicy } : {}),
      ...(this.#options.approvalResolver ? { approvalResolver: this.#options.approvalResolver } : {}),
      ...(this.#options.sideEffectSafetyGate ? { sideEffectSafetyGate: this.#options.sideEffectSafetyGate } : {}),
      ...(this.#options.ids.approvalIds ? { approvalIds: this.#options.ids.approvalIds } : {}),
      ...(this.#options.commitArtifact ? { commitArtifact: this.#options.commitArtifact } : {}),
      ownResource: (resource) => context.ownResource(resource),
      ids: { commandIds: this.#options.ids.commandIds, modelItemIds: this.#options.ids.modelItemIds },
      changePhase: (from, to) => this.#submit(context, { type: "turn.changePhase", turnId: context.turnId, from, to }).then(() => undefined),
    });
  }

  #submit(context: TurnTaskContext, command: ThreadCommand): Promise<CommittedCommandResult> {
    return context.commandSink.submit({ commandId: commandId(this.#options.ids.commandIds.next()), causationId: null, correlationId: this.#options.correlationId, command });
  }
}

function nextSamplingStepId(source: IdSource): SamplingStepId { return samplingStepId(source.next()); }

/** Non-zero exact token counts by kind; a provider that reported nothing yields none. */
function tokenCounters(response: CompletedModelResponse): Readonly<Record<string, number>> {
  const usage = response.usage;
  if (!usage) return {};
  const counters: Record<string, number> = {};
  if (usage.inputTokens > 0) counters["input"] = usage.inputTokens;
  if (usage.outputTokens > 0) counters["output"] = usage.outputTokens;
  if (usage.cachedInputTokens !== null && usage.cachedInputTokens > 0) counters["cached"] = usage.cachedInputTokens;
  if (usage.reasoningOutputTokens !== null && usage.reasoningOutputTokens > 0) counters["reasoning"] = usage.reasoningOutputTokens;
  return counters;
}

/** Exact counts only; a provider that reported nothing logs no numbers. */
function usageLogFields(response: CompletedModelResponse): Readonly<Record<string, number | null>> {
  const usage = response.usage;
  if (!usage) return {};
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    cachedInputTokens: usage.cachedInputTokens,
    reasoningOutputTokens: usage.reasoningOutputTokens,
  };
}

/**
 * Exact accounting only. A provider that reports nothing leaves the step's
 * usage null so a surface can fall back to the estimate without mixing them.
 */
function samplingUsage(response: CompletedModelResponse): SamplingStepUsage | null {
  return response.usage === null ? null : { ...response.usage, serviceTier: response.serviceTier };
}
function failureFromError(error: unknown): DomainFailure {
  if (error instanceof ModelProviderError) return domainFailureFromProviderError(error);
  if (error instanceof ContextBudgetError) return { code: error.code, message: contextBudgetFailureMessages[error.code] };
  if (error instanceof StepSnapshotLimitError) return { code: error.code, message: error.message };
  return { code: "turn_task_failed", message: error instanceof Error ? error.message : "Turn task failed" };
}

export function domainFailureFromProviderError(error: ModelProviderError): DomainFailure {
  if (classifyModelProviderFailure(error.failure) === "context_limit") {
    return { code: "context_window_exceeded", message: "Model provider rejected the request as exceeding its context window" };
  }
  return { code: `model_${error.failure.kind}`, message: providerFailureMessage(error) };
}

/**
 * Appends the stable, machine-readable provider details to the message when the
 * failure kind carries them. Only the already-sanitized `providerCode` and the
 * integer `status` are used; the provider's free-form message is never quoted.
 */
function providerFailureMessage(error: ModelProviderError): string {
  const suffix = providerFailureSuffix(error.failure);
  return suffix === null ? error.message : `${error.message} ${suffix}`;
}

function providerFailureSuffix(failure: ModelProviderFailure): string | null {
  switch (failure.kind) {
    case "http": {
      const code = typeof failure.providerCode === "string" ? ` ${failure.providerCode}` : "";
      return `(HTTP ${failure.status}${code})`;
    }
    case "stream_failed":
      return typeof failure.providerCode === "string" ? `(${failure.providerCode})` : null;
    default:
      return null;
  }
}
