import type { DomainFailure, SamplingStepId, SamplingStepUsage, TurnId } from "../../domain/model.js";
import type { CommittedCommandResult } from "./thread-actor.js";
import type { ThreadCommandSubmission } from "./thread-command.js";
import type { ValidatedStepSnapshot } from "../../domain/step-snapshot.js";

export interface TurnTaskContext {
  readonly turnId: TurnId;
  readonly signal: AbortSignal;
  readonly commandSink: { submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult> };
  ownResource(resource: Promise<unknown>): void;
  startSamplingStep(
    stepId: SamplingStepId,
    ordinal: number,
  ): Promise<ValidatedStepSnapshot>;
  completeSamplingStep(
    stepId: SamplingStepId,
    usage: SamplingStepUsage | null,
    requestId: string | null,
  ): Promise<void>;
  failSamplingStep(stepId: SamplingStepId, failure: DomainFailure): Promise<void>;
}

export type TurnTaskOutcome =
  | { readonly type: "completed" }
  | { readonly type: "failed"; readonly failure: DomainFailure }
  | { readonly type: "cancelled" }
  | { readonly type: "uncertain"; readonly failure: DomainFailure };

export interface TurnTaskRunner {
  run(context: TurnTaskContext): Promise<TurnTaskOutcome>;
}
