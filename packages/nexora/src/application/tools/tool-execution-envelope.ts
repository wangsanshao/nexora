import { cloneJsonValue, type JsonValue, type JsonValueLimits } from "../../domain/json-value.js";
import type { ToolExecutionContext } from "./tool-registry.js";

export type ToolExecutionEnvelopeStatus = "cancelled" | "error" | "ok" | "uncertain";

export interface ToolExecutionEnvelopeResult {
  readonly status: ToolExecutionEnvelopeStatus;
  readonly output: JsonValue;
}

export interface ExecuteToolWithEnvelopeInput<TInput = unknown> {
  readonly input: TInput;
  readonly execute: (input: TInput, context: ToolExecutionContext) => Promise<JsonValue>;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
  readonly cancellationGraceMs?: number;
  readonly outputLimits?: JsonValueLimits;
  readonly metadataLossApproved?: boolean;
  readonly commitArtifact?: ToolExecutionContext["commitArtifact"];
  readonly ownResource?: (resource: Promise<unknown>) => void;
}

export const DEFAULT_TOOL_OUTPUT_LIMITS: JsonValueLimits = Object.freeze({
  maxDepth: 16,
  maxArrayItems: 1_024,
  maxObjectEntries: 1_024,
  maxStringBytes: 64 * 1024,
  maxNodes: 16_384,
  maxTotalBytes: 256 * 1024,
});

export class ToolExecutionFailedError extends Error {
  readonly code: string;
  readonly output: JsonValue;

  constructor(code: string, output: JsonValue) {
    super(code);
    this.name = "ToolExecutionFailedError";
    this.code = code;
    this.output = output;
  }
}

export class ToolExecutionUncertainError extends Error {
  readonly code: string;
  readonly output: JsonValue;

  constructor(code: string, output: JsonValue) {
    super(code);
    this.name = "ToolExecutionUncertainError";
    this.code = code;
    this.output = output;
  }
}

export class ToolExecutionCancelledError extends Error {
  readonly output: JsonValue;

  constructor(output: JsonValue) {
    super("tool_cancelled");
    this.name = "ToolExecutionCancelledError";
    this.output = output;
  }
}

type Settlement =
  | { readonly type: "fulfilled"; readonly output: JsonValue }
  | { readonly type: "rejected"; readonly error: unknown };

export async function executeToolWithEnvelope<TInput = unknown>({
  input,
  execute,
  signal,
  timeoutMs,
  cancellationGraceMs = 1_000,
  outputLimits = DEFAULT_TOOL_OUTPUT_LIMITS,
  metadataLossApproved,
  commitArtifact,
  ownResource,
}: ExecuteToolWithEnvelopeInput<TInput>): Promise<ToolExecutionEnvelopeResult> {
  if (signal.aborted) return validateResult(cancelledOutput(), outputLimits);
  if (!Number.isSafeInteger(cancellationGraceMs) || cancellationGraceMs <= 0 || cancellationGraceMs > 60_000) {
    throw new RangeError("cancellationGraceMs must be between 1 and 60000");
  }
  const controller = new AbortController();
  let resolveAbort!: (result: { readonly type: "aborted" }) => void;
  const aborted = new Promise<{ readonly type: "aborted" }>((resolve) => { resolveAbort = resolve; });
  const onAbort = () => resolveAbort({ type: "aborted" });
  const abortFromParent = () => controller.abort(signal.reason ?? new Error("Tool execution cancelled"));
  controller.signal.addEventListener("abort", onAbort, { once: true });
  signal.addEventListener("abort", abortFromParent, { once: true });
  if (signal.aborted) abortFromParent();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("Tool execution timed out"));
    }, timeoutMs);
  }
  const execution: Promise<Settlement> = Promise.resolve().then(() => {
    // The parent can cancel between scheduling and actual handler dispatch.
    controller.signal.throwIfAborted();
    return execute(input, {
      signal: controller.signal,
      ...(metadataLossApproved === true ? { metadataLossApproved: true } : {}),
      ...(commitArtifact ? { commitArtifact } : {}),
    });
  }).then(
    (output) => ({ type: "fulfilled", output }),
    (error: unknown) => ({ type: "rejected", error }),
  );
  try {
    try { ownResource?.(execution); }
    catch (error) { controller.abort(error); throw error; }
    const result = await Promise.race([execution, aborted]);
    let settled: Settlement | null;
    if (result.type === "aborted") {
      settled = await settleAfterAbort(execution, cancellationGraceMs);
    } else {
      settled = result;
    }
    if (!settled) {
      return validateResult(uncertainOutput(timedOut ? "tool_timeout_uncertain" : "tool_cancelled_uncertain"), outputLimits);
    }
    if (settled.type === "rejected") {
      const error = settled.error;
      if (error instanceof ToolExecutionUncertainError) {
        return validateResult({ status: "uncertain", output: error.output }, outputLimits);
      }
      if (error instanceof ToolExecutionCancelledError) {
        return validateResult({ status: "cancelled", output: error.output }, outputLimits);
      }
      if (error instanceof ToolExecutionFailedError) {
        return validateResult({ status: "error", output: error.output }, outputLimits);
      }
      if (!controller.signal.aborted) {
        return validateResult(errorOutput("tool_failed", error instanceof Error ? error.message : "Tool failed"), outputLimits);
      }
    }
    if (controller.signal.aborted) {
      return validateResult(timedOut ? errorOutput("tool_timeout", "Tool execution timed out") : cancelledOutput(), outputLimits);
    }
    return validateResult({ status: "ok", output: settled.type === "fulfilled" ? settled.output : null }, outputLimits);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.signal.removeEventListener("abort", onAbort);
    signal.removeEventListener("abort", abortFromParent);
  }
}

export function validateToolOutput(result: ToolExecutionEnvelopeResult, limits: JsonValueLimits = DEFAULT_TOOL_OUTPUT_LIMITS): ToolExecutionEnvelopeResult {
  return validateResult(result, limits);
}

function validateResult(result: ToolExecutionEnvelopeResult, limits: JsonValueLimits): ToolExecutionEnvelopeResult {
  try {
    return { status: result.status, output: cloneJsonValue(result.output, limits) };
  } catch (error) {
    const code = error instanceof RangeError ? "tool_output_exceeded" : "tool_output_invalid";
    // Uncertain outcomes must never be downgraded to a retryable failure.
    return { status: result.status === "uncertain" ? "uncertain" : "error", output: cloneJsonValue({ error: { code } }, DEFAULT_TOOL_OUTPUT_LIMITS) };
  }
}

async function settleAfterAbort(promise: Promise<Settlement>, graceMs: number): Promise<Settlement | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), graceMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function errorOutput(code: string, message: string): ToolExecutionEnvelopeResult {
  return { status: "error", output: { error: { code, message } } };
}

function cancelledOutput(): ToolExecutionEnvelopeResult {
  return { status: "cancelled", output: { error: { code: "cancelled" } } };
}

function uncertainOutput(code: string): ToolExecutionEnvelopeResult {
  return { status: "uncertain", output: { error: { code } } };
}
