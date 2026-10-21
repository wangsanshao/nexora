import type { JsonObject, JsonValue, JsonValueLimits } from "../../domain/json-value.js";
import { ToolExecutionCancelledError, ToolExecutionUncertainError } from "../../application/tools/tool-execution-envelope.js";
import type { ToolDefinition } from "../../application/tools/tool-registry.js";
import type { ProcessExecBackend, ProcessExecResult } from "../../ports/process-exec-backend.js";
import { WorkspacePathResolutionError, WorkspacePathResolver } from "./workspace-path-resolver.js";

export interface NodeExecToolOptions {
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly backend: ProcessExecBackend;
  readonly defaultTimeoutMs?: number;
  readonly maxTimeoutMs?: number;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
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
  const resolver = new WorkspacePathResolver({
    workspaceRoot: options.workspaceRoot,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    maxFileBytes: 1,
  });
  return {
    name: "node_exec",
    description: "Run a structured argv host process without shell expansion",
    revision: "node-exec:v1",
    input: { schema: execSchema, parse: (input) => parseExecInput(input, { defaultTimeoutMs, maxTimeoutMs }) },
    concurrency: "exclusive",
    sideEffect: "process",
    backend: { kind: "process", revision: options.backend.backend.revision },
    outputLimits: options.outputLimits ?? defaultOutputLimits,
    timeoutMs: options.timeoutMs ?? defaultToolTimeoutMs,
    prepareIntentBinding(input, context) {
      const cwd = resolver.snapshotResolvedDirectory(input.cwd, context.signal);
      return {
        preconditions: {
          kind: "process_exec_cwd",
          relativePath: cwd.relativePath,
          realPath: cwd.realPath,
          shell: false,
          timeoutMs: input.timeoutMs,
          output: { maxStdoutBytes, maxStderrBytes },
        },
        revalidate(signal) {
          resolver.revalidateResolvedDirectory(cwd, signal);
        },
      };
    },
    async execute(input, { signal }) {
      try {
        const cwd = resolver.snapshotResolvedDirectory(input.cwd, signal);
        const result = await options.backend.execute({
          program: input.program,
          argv: input.argv,
          cwd: cwd.absolutePath,
          timeoutMs: input.timeoutMs,
          output: { maxStdoutBytes, maxStderrBytes },
          signal,
        });
        if (result.status === "uncertain") {
          throw new ToolExecutionUncertainError(result.reasonCode, processResultOutput(result));
        }
        if (result.status === "cancelled") {
          throw new ToolExecutionCancelledError(processResultOutput(result));
        }
        return processResultOutput(result);
      } catch (error) {
        if (error instanceof ToolExecutionUncertainError) {
          throw error;
        }
        if (error instanceof WorkspacePathResolutionError) {
          return { status: "failed_before_start", error: { code: error.code, message: error.message, path: input.cwd } };
        }
        throw error;
      }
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

function processResultOutput(result: ProcessExecResult): JsonValue {
  return result as unknown as JsonValue;
}
