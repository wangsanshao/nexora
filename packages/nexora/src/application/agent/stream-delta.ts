import type { SamplingStepId, TurnId } from "../../domain/model.js";
import type { ModelResponseDelta } from "./model-response-collector.js";

/**
 * Advisory stream text for interactive surfaces.
 *
 * Deltas are never persisted, never enter the reducer and never reach
 * machine-readable protocols. Tool-argument deltas are intentionally not
 * forwarded: they can carry file content and paths long before approval.
 */
export type AgentStreamDelta =
  | {
      readonly kind: "text";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly providerItemId: string;
      readonly delta: string;
    }
  | {
      readonly kind: "reasoning";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly providerItemId: string;
      readonly delta: string;
    };

export function streamDeltaFromProviderEvent(input: {
  readonly turnId: TurnId;
  readonly stepId: SamplingStepId;
  readonly event: ModelResponseDelta;
}): AgentStreamDelta | null {
  const event = input.event;
  if (event.type === "output_text.delta") {
    return {
      kind: "text",
      turnId: input.turnId,
      stepId: input.stepId,
      providerItemId: event.providerItemId,
      delta: event.delta,
    };
  }
  if (event.type === "reasoning_summary.delta") {
    return {
      kind: "reasoning",
      turnId: input.turnId,
      stepId: input.stepId,
      providerItemId: event.providerItemId,
      delta: event.delta,
    };
  }
  return null;
}
