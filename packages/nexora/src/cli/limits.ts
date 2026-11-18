import { HeuristicTokenEstimator } from "../adapters/model/heuristic-token-estimator.js";
import { RUNTIME_STEP_SNAPSHOT_LIMITS } from "../application/client/step-snapshot-limits.js";
import type { StepSnapshotLimits } from "../domain/step-snapshot.js";
import type { ModelRequestLimits } from "../ports/model-provider.js";

export class CliIdSource {
  #index = 1;
  constructor(readonly prefix: string) {}
  next(): string { return `${this.prefix}-${this.#index++}`; }
}

export const fixedClock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
export const tokenEstimator = new HeuristicTokenEstimator();
// The scripted preview has no provider window metadata; keep a conservative budget.
export const cliContextBudget = Object.freeze({
  estimator: tokenEstimator,
  contextWindowTokens: 128_000,
  reserveOutputTokens: 8_192,
  compactAtRatio: 0.8,
});
export const requestLimits: ModelRequestLimits = {
  maxInputItems: 512,
  maxInputBytes: 1_048_576,
  inputJson: { maxDepth: 32, maxArrayItems: 1_024, maxObjectEntries: 1_024, maxStringBytes: 1_048_576, maxNodes: 65_536, maxTotalBytes: 4_194_304 },
  outputJson: { maxDepth: 32, maxArrayItems: 1_024, maxObjectEntries: 1_024, maxStringBytes: 262_144, maxNodes: 65_536, maxTotalBytes: 262_144 },
  maxEvents: 10_000, maxEventBytes: 524_288, maxResponseBytes: 8_388_608, maxTextBytes: 1_048_576,
  maxReasoningSummaryBytes: 262_144, maxToolCalls: 64, maxToolArgumentsBytes: 262_144,
  maxOpaqueStateItems: 32, maxOpaqueStateBytes: 262_144, maxTotalOpaqueStateBytes: 4_194_304,
  maxImages: 4, maxImageBytes: 524_288, maxTotalImageBytes: 1_048_576, maxEncodedImageBytes: 1_398_112,
};

// Single source shared with AgentClient (ADR-0050); do not fork a CLI copy.
export const cliStepSnapshotLimits: StepSnapshotLimits = RUNTIME_STEP_SNAPSHOT_LIMITS;
