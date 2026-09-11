import type { DomainFailure, SamplingStepId, TurnId } from "../../domain/model.js";
import type { ValidatedStepSnapshot } from "../../domain/step-snapshot.js";

export interface TurnTaskContext {
  readonly turnId: TurnId;
  readonly signal: AbortSignal;
  startSamplingStep(
    stepId: SamplingStepId,
    ordinal: number,
  ): Promise<ValidatedStepSnapshot>;
  completeSamplingStep(stepId: SamplingStepId): Promise<void>;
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
