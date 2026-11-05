import { deepFreeze } from "../../domain/json-value.js";
import type { ModelRequestLimits } from "../../ports/model-provider.js";

/** Raw stream caps; derived from the neutral-event limits, never configured directly. */
export interface OpenAiRawLimits {
  readonly maxEventBytes: number;
  readonly maxTotalBytes: number;
  readonly maxEvents: number;
}

const minEventBytes = 64 * 1024;
const maxEventBytesCeiling = 32 * 1024 * 1024;
const envelopeOverheadBytes = 16 * 1024;
const framingOverheadBytes = 4 * 1024;

/**
 * Derives raw stream caps from the neutral-event limits.
 *
 * A single raw event may legitimately be much larger than one neutral event:
 * `response.completed` carries the whole `response.output[]` array, including
 * every encrypted reasoning payload. The factor is therefore a memory bound,
 * not a semantic one; the collector remains the authority on what an event may
 * contain. An event beyond the cap can never produce an acceptable neutral
 * event, so failing early is always safe.
 *
 * Since the SDK parses the wire format, these caps are applied to serialized
 * SDK events rather than to SSE frames.
 */
export function deriveOpenAiRawLimits(limits: ModelRequestLimits): OpenAiRawLimits {
  const eventBudget =
    envelopeOverheadBytes +
    limits.maxTextBytes +
    limits.maxReasoningSummaryBytes +
    limits.maxToolArgumentsBytes +
    limits.maxOpaqueStateItems * limits.maxOpaqueStateBytes +
    framingOverheadBytes;
  return deepFreeze({
    maxEventBytes: clamp(eventBudget, minEventBytes, maxEventBytesCeiling),
    maxTotalBytes: Math.min(limits.maxResponseBytes * 4 + minEventBytes, Number.MAX_SAFE_INTEGER),
    maxEvents: Math.min(limits.maxEvents * 8 + 64, Number.MAX_SAFE_INTEGER),
  });
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}
