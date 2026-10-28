import type { JsonObject, JsonValue, JsonValueLimits } from "../../domain/json-value.js";
import { ToolExecutionCancelledError, ToolExecutionFailedError, ToolExecutionUncertainError } from "../../application/tools/tool-execution-envelope.js";
import type { ToolDefinition, ToolExecutionContext, ToolIntentBinding } from "../../application/tools/tool-registry.js";
import type { ProcessExecBackend, ProcessExecResult } from "../../ports/process-exec-backend.js";
import { prepareProcessLaunch, revalidateProcessLaunch } from "../process/execa-process-exec-backend.js";
import { WorkspacePathResolutionError, WorkspacePathResolver } from "./workspace-path-resolver.js";

export interface NodeExecToolOptions {
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly backend: ProcessExecBackend;
  readonly defaultTimeoutMs?: number;
  readonly maxTimeoutMs?: number;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
  readonly maxCaptureBytes?: number;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly outputLimits?: JsonValueLimits;
}

interface ExecInput {
  readonly program: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
}

const defaultToolTimeoutMs = 70_000;
const defaultProcessTimeoutMs = 10_000;
const defaultMaxProcessTimeoutMs = 60_000;
const defaultMaxOutputBytes = 64 * 1024;
const maxProgramBytes = 4_096;
const maxArgvItems = 128;
const maxArgBytes = 8 * 1024;
const maxCwdBytes = 4_096;
const defaultOutputLimits: JsonValueLimits = Object.freeze({
  maxDepth: 8,
  maxArrayItems: 32,
  maxObjectEntries: 32,
  maxStringBytes: 64 * 1024,
  maxNodes: 512,
  maxTotalBytes: 256 * 1024,
});

export function createNodeExecTool(options: NodeExecToolOptions): ToolDefinition<ExecInput> {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? defaultProcessTimeoutMs;
  const maxTimeoutMs = options.maxTimeoutMs ?? defaultMaxProcessTimeoutMs;
  const maxStdoutBytes = options.maxStdoutBytes ?? defaultMaxOutputBytes;
  const maxStderrBytes = options.maxStderrBytes ?? defaultMaxOutputBytes;
  const maxCaptureBytes = options.maxCaptureBytes ?? 1024 * 1024;
  const outputLimits = options.outputLimits ?? defaultOutputLimits;
  for (const [label, value, cap] of [["maxStdoutBytes", maxStdoutBytes, Math.min(defaultMaxOutputBytes, outputLimits.maxStringBytes)], ["maxStderrBytes", maxStderrBytes, Math.min(defaultMaxOutputBytes, outputLimits.maxStringBytes)], ["maxCaptureBytes", maxCaptureBytes, 8 * 1024 * 1024]] as const) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > cap) throw new TypeError(`${label} exceeds the bounded output limit`);
  }
  parseTimeout(defaultTimeoutMs, maxTimeoutMs);
  const resolver = new WorkspacePathResolver({
    workspaceRoot: options.workspaceRoot,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    maxFileBytes: 1,
  });
  const prepare = (input: ExecInput, signal: AbortSignal): ToolIntentBinding => {
    const cwd = resolver.snapshotResolvedDirectory(input.cwd, signal);
    const launch = prepareProcessLaunch(input.program, cwd.absolutePath, options.platform);
    const argv = Object.freeze([...input.argv]);
    const timeoutMs = input.timeoutMs;
    const revalidate = (executionSignal: AbortSignal) => {
      resolver.revalidateResolvedDirectory(cwd, executionSignal);
      revalidateProcessLaunch(launch);
    };
    return {
      preconditions: {
        kind: "process_exec_cwd", relativePath: cwd.relativePath, realPath: cwd.realPath,
        cwdIdentity: { device: cwd.device, inode: cwd.inode, mode: cwd.mode, uid: cwd.uid, gid: cwd.gid },
        launcher: { ...launch }, argv: [...argv], shell: false, timeoutMs,
        output: { maxStdoutBytes, maxStderrBytes, maxCaptureBytes },
      },
      revalidate,
      async execute(context) {
        revalidate(context.signal);
        let result: ProcessExecResult;
        try {
          result = await options.backend.execute({
            program: launch.program, argv, cwd: cwd.absolutePath, timeoutMs,
            output: { maxStdoutBytes, maxStderrBytes, ...(context.commitArtifact ? { maxCaptureBytes } : {}) },
            signal: context.signal,
          });
        } catch (error) {
          throw new ToolExecutionUncertainError("process_adapter_failed", {
            status: "uncertain", reasonCode: "process_adapter_failed",
            error: { code: "process_adapter_failed", message: error instanceof Error ? error.message.slice(0, 512) : "Process backend failed" },
          });
        }
        const output = await processResultOutput(result, context);
        if (result.status === "uncertain") throw new ToolExecutionUncertainError(result.reasonCode, output);
        if (result.status === "cancelled") throw new ToolExecutionCancelledError(output);
        if (result.status === "failed_to_start") throw new ToolExecutionFailedError(result.error.code, output);
        if (result.exitCode !== 0 || result.signal !== null) throw new ToolExecutionFailedError("process_exited_unsuccessfully", output);
        return output;
      },
    };
  };
  return {
    name: "node_exec",
    description: "Run a structured argv host process without shell expansion",
    revision: "node-exec:v2",
    input: { schema: execSchema, parse: (input) => parseExecInput(input, { defaultTimeoutMs, maxTimeoutMs }) },
    concurrency: "exclusive",
    sideEffect: "process",
    backend: { kind: "process", revision: options.backend.backend.revision },
    outputLimits,
    timeoutMs: options.timeoutMs ?? defaultToolTimeoutMs,
    cancellationGraceMs: 2500,
    prepareIntentBinding(input, context) {
      return prepare(input, context.signal);
    },
    async execute(input, context) {
      let binding: ToolIntentBinding;
      try {
        binding = prepare(input, context.signal);
      } catch (error) {
        const code = error instanceof WorkspacePathResolutionError ? error.code : "process_launch_not_verified";
        throw new ToolExecutionFailedError(code, { status: "failed_before_start", error: { code, message: error instanceof Error ? error.message : "Process preparation failed", path: input.cwd } });
      }
      return binding.execute!(context);
    },
  };
}

const execSchema = Object.freeze({
  type: "object",
  properties: {
    program: { type: "string" },
    argv: { type: "array", items: { type: "string" }, maxItems: maxArgvItems },
    cwd: { type: "string" },
    timeoutMs: { type: "number" },
  },
  required: ["program"],
  additionalProperties: false,
}) as JsonObject;

function parseExecInput(input: unknown, options: { readonly defaultTimeoutMs: number; readonly maxTimeoutMs: number }): ExecInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new TypeError("node_exec input must be an object");
  }
  const value = input as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (!new Set(["argv", "cwd", "program", "timeoutMs"]).has(key)) {
      throw new TypeError(`unknown node_exec field: ${key}`);
    }
  }
  const program = parseBoundedString(value.program, "program", maxProgramBytes, { nonEmpty: true });
  const argv = parseArgv(value.argv);
  const cwd = value.cwd === undefined ? "." : parseBoundedString(value.cwd, "cwd", maxCwdBytes, { nonEmpty: true });
  const timeoutMs = value.timeoutMs === undefined ? options.defaultTimeoutMs : parseTimeout(value.timeoutMs, options.maxTimeoutMs);
  return { program, argv, cwd, timeoutMs };
}

function parseArgv(value: unknown): readonly string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > maxArgvItems) {
    throw new TypeError(`argv must be an array with at most ${maxArgvItems} items`);
  }
  return value.map((arg, index) => parseBoundedString(arg, `argv[${index}]`, maxArgBytes, { nonEmpty: false }));
}

function parseBoundedString(value: unknown, label: string, maxBytes: number, options: { readonly nonEmpty: boolean }): string {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new TypeError(`${label} must be a string without NUL bytes`);
  }
  if (options.nonEmpty && value.length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
  if (new TextEncoder().encode(value).byteLength > maxBytes) {
    throw new TypeError(`${label} exceeds byte limit`);
  }
  return value;
}

function parseTimeout(value: unknown, maxTimeoutMs: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > maxTimeoutMs) {
    throw new TypeError(`timeoutMs must be a positive safe integer no greater than ${maxTimeoutMs}`);
  }
  return value;
}

async function processResultOutput(result: ProcessExecResult, context: ToolExecutionContext): Promise<JsonValue> {
  const { capture, ...preview } = result;
  if (!capture) return preview as unknown as JsonValue;
  const artifacts: Record<string, JsonValue> = {};
  for (const stream of ["stdout", "stderr"] as const) {
    if (!result.truncated[stream]) continue;
    if (!capture.complete[stream]) {
      artifacts[stream] = { saved: false, reason: "capture_incomplete_or_exceeded" };
      continue;
    }
    if (!context.commitArtifact || context.signal.aborted) {
      artifacts[stream] = { saved: false, reason: "capture_commit_unavailable" };
      continue;
    }
    try {
      const reference = await context.commitArtifact(capture[stream], context.signal);
      artifacts[stream] = { saved: true, complete: true, reference: reference as unknown as JsonValue };
    } catch (error) {
      artifacts[stream] = { saved: false, reason: "capture_commit_failed", error: error instanceof Error ? error.message.slice(0, 512) : "Artifact commit failed" };
    }
  }
  return { ...preview, artifacts } as unknown as JsonValue;
}
