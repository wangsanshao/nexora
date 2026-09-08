import type {
  DomainFailure,
  ModelItemId,
  SamplingStepId,
  TurnId,
} from "../../domain/model.js";

export interface TurnTaskContext {
  readonly turnId: TurnId;
  readonly signal: AbortSignal;
  startSamplingStep(
    stepId: SamplingStepId,
    ordinal: number,
  ): Promise<readonly ModelItemId[]>;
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
