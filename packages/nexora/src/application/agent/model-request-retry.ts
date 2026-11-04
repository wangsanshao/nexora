import {
  ModelProviderError,
  type ModelInputItem,
  type ModelProvider,
  type ModelProviderFailure,
  type ModelRequest,
  type ModelStreamEvent,
} from "../../ports/model-provider.js";
import {
  collectCompletedModelResponse,
  type CompletedModelResponse,
  type ModelResponseDelta,
} from "./model-response-collector.js";

export interface ModelRetryPolicy {
  /** Total attempts including the first one. */
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** Fraction of the delay that may be shaved off at random. */
  readonly jitterRatio: number;
}

export const defaultModelRetryPolicy: ModelRetryPolicy = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  jitterRatio: 0.2,
});

export interface ModelRetryObservation {
  readonly attempt: number;
  readonly delayMs: number;
  readonly kind: ModelProviderFailure["kind"];
  readonly code: string | null;
}

export interface CollectModelResponseWithRetryOptions {
  readonly provider: ModelProvider;
  readonly request: ModelRequest;
  readonly signal: AbortSignal;
  readonly policy?: Partial<ModelRetryPolicy>;
  readonly onDelta?: (delta: ModelResponseDelta) => void | Promise<void>;
  /** Observability hook; a throwing observer must not change retry behavior. */
  readonly onRetry?: (observation: ModelRetryObservation) => void;
  /** Test seams: deterministic waiting and jitter. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly random?: () => number;
}

interface EmissionState {
  content: boolean;
}

/**
 * Collects one model response, retrying only while a retry cannot produce a
 * duplicate.
 *
 * A retry is safe only before any content-bearing event reached the collector.
 * Once a delta or a tool call was emitted, another attempt would duplicate
 * streamed text in the surface and, after the response completes, produce a
 * second set of model items for the same step. Tool side effects are never at
 * risk here because tools only run after the response is complete and durable.
 *
 * Non-retryable regardless of timing: aborts, protocol violations, output
 * validation failures, incomplete responses and partial streams. A partial
 * stream means the provider already started answering, and re-asking can
 * produce a different answer for text the caller has partly seen.
 */
export async function collectModelResponseWithRetry(
  options: CollectModelResponseWithRetryOptions,
): Promise<CompletedModelResponse> {
  const policy = normalizePolicy(options.policy ?? {});
  const sleep = options.sleep ?? sleepWithSignal;
  const random = options.random ?? Math.random;

  for (let attempt = 1; ; attempt += 1) {
    const emission: EmissionState = { content: false };
    try {
      return await collectCompletedModelResponse({
        provider: trackEmission(options.provider, emission),
        request: options.request,
        signal: options.signal,
        ...(options.onDelta ? { onDelta: options.onDelta } : {}),
      });
    } catch (error) {
      const failure = retryableFailure(error, emission, attempt, policy);
      if (failure === null) throw error;
      const delayMs = retryDelayMs(failure, attempt, policy, random);
      if (delayMs === null) throw error;
      if (options.onRetry) {
        try {
          options.onRetry({ attempt, delayMs, kind: failure.kind, code: "code" in failure ? failure.code : null });
        } catch {
          // Observability must not change whether a retry happens.
        }
      }
      await sleep(delayMs, options.signal);
    }
  }
}

function retryableFailure(
  error: unknown,
  emission: EmissionState,
  attempt: number,
  policy: ModelRetryPolicy,
): ModelProviderFailure | null {
  if (!(error instanceof ModelProviderError)) return null;
  if (attempt >= policy.maxAttempts) return null;
  if (emission.content) return null;
  const failure = error.failure;
  switch (failure.kind) {
    case "http":
    case "transport":
      return failure.retryable ? failure : null;
    case "timeout":
      // A timeout before the first event means no answer was produced yet.
      return failure;
    default:
      return null;
  }
}

/**
 * Returns the wait before the next attempt, or null when the server asked for
 * more patience than the policy allows — retrying earlier than asked is likely
 * to spend another request for the same rejection.
 */
function retryDelayMs(
  failure: ModelProviderFailure,
  attempt: number,
  policy: ModelRetryPolicy,
  random: () => number,
): number | null {
  if (failure.kind === "http" && failure.retryAfterMs !== undefined) {
    if (failure.retryAfterMs > policy.maxDelayMs) return null;
    return Math.max(0, failure.retryAfterMs);
  }
  const exponential = Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);
  if (policy.jitterRatio === 0) return exponential;
  // Jitter only shaves time off, so the configured maximum stays an upper bound.
  return Math.round(exponential * (1 - policy.jitterRatio * clamp01(random())));
}

function normalizePolicy(overrides: Partial<ModelRetryPolicy>): ModelRetryPolicy {
  const policy = { ...defaultModelRetryPolicy, ...overrides };
  if (!Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
    throw new RangeError("retry maxAttempts must be a positive safe integer");
  }
  for (const [value, name] of [
    [policy.baseDelayMs, "baseDelayMs"],
    [policy.maxDelayMs, "maxDelayMs"],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`retry ${name} must be a non-negative safe integer`);
    }
  }
  if (policy.maxDelayMs < policy.baseDelayMs) {
    throw new RangeError("retry maxDelayMs must not be below baseDelayMs");
  }
  if (!Number.isFinite(policy.jitterRatio) || policy.jitterRatio < 0 || policy.jitterRatio > 1) {
    throw new RangeError("retry jitterRatio must be between 0 and 1");
  }
  return policy;
}

function trackEmission(provider: ModelProvider, emission: EmissionState): ModelProvider {
  return {
    id: provider.id,
    resolveModel: (requested) => provider.resolveModel(requested),
    sample: (request, signal) => markContent(provider.sample(request, signal), emission),
    ...(provider.estimateTokens
      ? { estimateTokens: (items: readonly ModelInputItem[]) => provider.estimateTokens!(items) }
      : {}),
  };
}

async function* markContent(
  events: AsyncIterable<ModelStreamEvent>,
  emission: EmissionState,
): AsyncGenerator<ModelStreamEvent> {
  for await (const event of events) {
    if (isContentEvent(event)) emission.content = true;
    yield event;
  }
}

function isContentEvent(event: ModelStreamEvent): boolean {
  switch (event.type) {
    case "response.started":
    case "response.completed":
    case "response.failed":
      return false;
    default:
      return true;
  }
}

const abortError = (): ModelProviderError =>
  new ModelProviderError("Model request retry aborted", { kind: "aborted" });

/**
 * Abortable delay. The Turn signal is the retry sleep's cancellation node: a
 * single abort wakes the sleep and rejects, so shutdown never waits out a
 * backoff window.
 */
export function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
