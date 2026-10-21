import type { CorrelationId, DomainFailure, SamplingStepId, ThreadId } from "../../domain/model.js";
import { commandId, samplingStepId } from "../../domain/model.js";
import type { IdSource } from "../../ports/id-source.js";
import { ModelProviderError, type ModelProvider } from "../../ports/model-provider.js";
import type { CommittedCommandResult } from "../actor/thread-actor.js";
import type { ThreadCommand, ThreadCommandSubmission } from "../actor/thread-command.js";
import type { TurnTaskContext, TurnTaskOutcome, TurnTaskRunner } from "../actor/turn-task.js";
import {
  DeterministicToolScheduler,
  type ApprovalResolver,
  type ToolPolicy,
} from "../tools/deterministic-tool-scheduler.js";
import type { SideEffectSafetyGate } from "../tools/side-effect-safety-gate.js";
import type { ToolRouterSnapshot } from "../tools/tool-registry.js";
import type { ContextManager } from "./context-manager.js";
import { collectCompletedModelResponse } from "./model-response-collector.js";
import { normalizeCompletedModelResponse, type ModelResponseNormalizerIds } from "./model-response-normalizer.js";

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
  readonly ids: ModelResponseNormalizerIds & {
    readonly samplingStepIds: IdSource;
    readonly commandIds: IdSource;
    readonly approvalIds?: IdSource;
  };
  readonly correlationId: CorrelationId;
  readonly maxSamplingSteps: number;
}

export class AgentTurnRunner implements TurnTaskRunner {
  readonly #options: AgentTurnRunnerOptions;

  constructor(options: AgentTurnRunnerOptions) {
    if (!Number.isSafeInteger(options.maxSamplingSteps) || options.maxSamplingSteps <= 0) {
      throw new RangeError("maxSamplingSteps must be a positive safe integer");
    }
    this.#options = options;
  }

  async run(context: TurnTaskContext): Promise<TurnTaskOutcome> {
    for (let ordinal = 1; ordinal <= this.#options.maxSamplingSteps; ordinal += 1) {
      context.signal.throwIfAborted();
      const stepId = nextSamplingStepId(this.#options.ids.samplingStepIds);
      let snapshot;
      try {
        snapshot = await context.startSamplingStep(stepId, ordinal);
        const state = this.#options.actor.state();
        if (!state) {
          return failed("missing_thread_state", "Thread state is unavailable");
        }
        const request = this.#options.contextManager.buildModelRequest({
          snapshot,
          modelItems: state.modelItems,
        });
        const response = await collectCompletedModelResponse({
          provider: this.#options.provider,
          request,
          signal: context.signal,
        });
        const normalized = normalizeCompletedModelResponse({
          threadId: this.#options.threadId,
          turnId: context.turnId,
          stepId,
          response,
          ids: this.#options.ids,
        });
        for (const command of normalized.modelItemCommands) {
          await this.#submit(command);
        }
        for (const command of normalized.agentItemCommands) {
          await this.#submit(command);
        }
        await context.completeSamplingStep(stepId);
        if (normalized.toolCalls.length === 0) {
          return { type: "completed" };
        }
        const scheduler = new DeterministicToolScheduler({
          actor: this.#options.actor,
          router: this.#options.toolRouter,
          ...(this.#options.toolPolicy ? { policy: this.#options.toolPolicy } : {}),
          ...(this.#options.approvalResolver ? { approvalResolver: this.#options.approvalResolver } : {}),
          ...(this.#options.sideEffectSafetyGate ? { sideEffectSafetyGate: this.#options.sideEffectSafetyGate } : {}),
          ...(this.#options.ids.approvalIds ? { approvalIds: this.#options.ids.approvalIds } : {}),
          ids: {
            commandIds: this.#options.ids.commandIds,
            modelItemIds: this.#options.ids.modelItemIds,
          },
          changePhase: (from, to) =>
            this.#submit({
              type: "turn.changePhase",
              turnId: context.turnId,
              from,
              to,
            }).then(() => undefined),
        });
        const toolResult = await scheduler.executeToolCalls({
          threadId: this.#options.threadId,
          turnId: context.turnId,
          calls: normalized.toolCalls,
          snapshot,
          correlationId: this.#options.correlationId,
          signal: context.signal,
        });
        if (toolResult.type === "uncertain") {
          return { type: "uncertain", failure: toolResult.failure };
        }
        if (toolResult.type === "failed") {
          return { type: "failed", failure: toolResult.failure };
        }
        if (toolResult.type === "cancelled") {
          return { type: "cancelled" };
        }
        context.signal.throwIfAborted();
        await this.#submit({
          type: "turn.changePhase",
          turnId: context.turnId,
          from: "executingTools",
          to: "sampling",
        });
      } catch (error) {
        if (context.signal.aborted) {
          return { type: "cancelled" };
        }
        const failure = failureFromError(error);
        try {
          await context.failSamplingStep(stepId, failure);
        } catch {
          return { type: "uncertain", failure };
        }
        return { type: "failed", failure };
      }
    }
    return failed("max_sampling_steps_exceeded", "Model-tool loop exceeded max sampling steps");
  }

  async #submit(command: ThreadCommand): Promise<CommittedCommandResult> {
    return this.#options.actor.submit({
      commandId: commandId(this.#options.ids.commandIds.next()),
      causationId: null,
      correlationId: this.#options.correlationId,
      command,
    });
  }
}

function failed(code: string, message: string): TurnTaskOutcome {
  return { type: "failed", failure: { code, message } };
}

function nextSamplingStepId(source: IdSource): SamplingStepId {
  return samplingStepId(source.next());
}

function failureFromError(error: unknown): DomainFailure {
  if (error instanceof ModelProviderError) {
    return { code: `model_${error.failure.kind}`, message: error.message };
  }
  return { code: "turn_task_failed", message: error instanceof Error ? error.message : "Turn task failed" };
}
