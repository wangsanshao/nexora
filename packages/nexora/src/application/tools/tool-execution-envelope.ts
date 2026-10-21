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
  readonly outputLimits?: JsonValueLimits;
}

export const DEFAULT_TOOL_OUTPUT_LIMITS: JsonValueLimits = Object.freeze({
  maxDepth: 16,
  maxArrayItems: 1_024,
  maxObjectEntries: 1_024,
  maxStringBytes: 64 * 1024,
  maxNodes: 16_384,
  maxTotalBytes: 256 * 1024,
});

const abortSettleGraceMs = 5;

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

export async function executeToolWithEnvelope<TInput = unknown>({
  input,
  execute,
  signal,
  timeoutMs,
  outputLimits = DEFAULT_TOOL_OUTPUT_LIMITS,
}: ExecuteToolWithEnvelopeInput<TInput>): Promise<ToolExecutionEnvelopeResult> {
  if (signal.aborted) {
    return cancelledOutput();
  }

  const controller = new AbortController();
  const abortFromParent = () => controller.abort(signal.reason ?? new Error("Tool execution cancelled"));
  signal.addEventListener("abort", abortFromParent, { once: true });

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("Tool execution timed out"));
    }, timeoutMs);
  }

  const execution = Promise.resolve()
    .then(() => execute(input, { signal: controller.signal }))
    .then(
      (output) => ({ type: "fulfilled" as const, output }),
      (error: unknown) => ({ type: "rejected" as const, error }),
    );
  execution.catch(() => undefined);

  try {
    const result = await Promise.race([
      execution,
      waitForAbort(controller.signal).then(() => ({ type: "aborted" as const })),
    ]);

    if (result.type === "fulfilled") {
      return validateOutput(result.output, outputLimits);
    }
    if (result.type === "rejected") {
      if (result.error instanceof ToolExecutionCancelledError) {
        return { status: "cancelled", output: result.error.output };
      }
      if (result.error instanceof ToolExecutionUncertainError) {
        return { status: "uncertain", output: result.error.output };
      }
      return errorOutput("tool_failed", result.error instanceof Error ? result.error.message : "Tool failed");
    }

    const settled = await settleAfterAbort(execution);
    if (!settled) {
      return timedOut ? uncertainOutput("tool_timeout_uncertain") : uncertainOutput("tool_cancelled_uncertain");
    }
    if (settled.type === "fulfilled") {
      return timedOut ? errorOutput("tool_timeout", "Tool execution timed out") : cancelledOutput();
    }
    if (settled.error instanceof ToolExecutionCancelledError) {
      return { status: "cancelled", output: settled.error.output };
    }
    if (settled.error instanceof ToolExecutionUncertainError) {
      return { status: "uncertain", output: settled.error.output };
    }
    return timedOut ? errorOutput("tool_timeout", "Tool execution timed out") : cancelledOutput();
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    signal.removeEventListener("abort", abortFromParent);
  }
}

function validateOutput(output: unknown, limits: JsonValueLimits): ToolExecutionEnvelopeResult {
  try {
    return { status: "ok", output: cloneJsonValue(output, limits) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Tool output is not a valid JSON value";
    const code = error instanceof RangeError ? "tool_output_exceeded" : "tool_output_invalid";
    return errorOutput(code, message);
  }
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

async function settleAfterAbort<T>(promise: Promise<T>): Promise<T | null> {
  const result = await Promise.race([
    promise.then((value) => ({ settled: true as const, value })),
    new Promise<{ readonly settled: false }>((resolve) =>
      setTimeout(() => resolve({ settled: false }), abortSettleGraceMs),
    ),
  ]);
  return result.settled ? result.value : null;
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
