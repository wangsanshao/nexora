import { execa } from "execa";

import type { ProcessExecBackend, ProcessExecRequest, ProcessExecResult, ProcessExecTermination } from "../../ports/process-exec-backend.js";
import { terminateProcessTree, type ProcessTreeTerminatorHooks } from "./process-tree-terminator.js";

export interface ExecaProcessExecBackendOptions {
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly terminationGraceMs?: number;
  readonly terminatorHooks?: ProcessTreeTerminatorHooks;
}

export class ExecaProcessExecBackend implements ProcessExecBackend {
  readonly backend = { kind: "process" as const, revision: "execa:v2" };
  readonly #now: () => number;
  readonly #platform: NodeJS.Platform;
  readonly #terminationGraceMs: number | undefined;
  readonly #terminatorHooks: ProcessTreeTerminatorHooks;

  constructor(options: ExecaProcessExecBackendOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#platform = options.platform ?? process.platform;
    this.#terminationGraceMs = options.terminationGraceMs;
    this.#terminatorHooks = options.terminatorHooks ?? {};
  }

  async execute(request: ProcessExecRequest): Promise<ProcessExecResult> {
    validateRequest(request);
    const startedAt = this.#now();
    const stdout = createBoundedCollector(request.output.maxStdoutBytes);
    const stderr = createBoundedCollector(request.output.maxStderrBytes);
    if (request.signal.aborted) {
      return resultFromTermination(preSpawnCancelledTermination(this.#platform), {
        durationMs: this.#now() - startedAt,
        exitCode: null,
        signal: null,
        stderr: "",
        stdout: "",
        truncated: { stdout: false, stderr: false },
      });
    }
    let termination: ProcessExecTermination | null = null;
    let terminationPromise: Promise<void> | null = null;
    let terminationStarted = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    let subprocessPid: number | null = null;

    const startTermination = (reason: "cancelled" | "timeout") => {
      if (terminationStarted || subprocessPid === null) {
        return;
      }
      terminationStarted = true;
      terminationPromise = terminateProcessTree({
        rootPid: subprocessPid,
        reason,
        platform: this.#platform,
        ...(this.#terminationGraceMs !== undefined ? { graceMs: this.#terminationGraceMs } : {}),
      }, this.#terminatorHooks).then((result) => {
        termination = result;
      });
    };

    const abortFromParent = () => {
      startTermination("cancelled");
    };
    request.signal.addEventListener("abort", abortFromParent, { once: true });

    try {
      const running = execa(request.program, [...request.argv], {
        cwd: request.cwd,
        detached: this.#platform !== "win32",
        env: request.env ? { ...request.env } : {},
        extendEnv: false,
        reject: false,
        shell: false,
        stderr: "pipe",
        stdin: "ignore",
        stdout: "pipe",
      });
      subprocessPid = running.pid ?? null;
      running.stdout?.on("data", (chunk: Buffer | string) => stdout.push(chunk));
      running.stderr?.on("data", (chunk: Buffer | string) => stderr.push(chunk));
      timeout = setTimeout(() => {
        startTermination("timeout");
      }, request.timeoutMs);

      const raced = await Promise.race([
        running.then((result) => ({ type: "process" as const, result })),
        waitForTermination(() => terminationPromise).then(() => ({ type: "termination" as const })),
      ]);
      if (raced.type === "termination") {
        const durationMs = this.#now() - startedAt;
        return resultFromTermination(termination!, {
          durationMs,
          exitCode: null,
          signal: null,
          stderr: stderr.text(),
          stdout: stdout.text(),
          truncated: { stdout: stdout.truncated, stderr: stderr.truncated },
        });
      }
      const result = raced.result;
      if (terminationPromise) await terminationPromise;
      const durationMs = this.#now() - startedAt;
      if (termination) {
        return resultFromTermination(termination, {
          durationMs,
          exitCode: result.exitCode ?? null,
          signal: result.signal ?? null,
          stderr: stderr.text(),
          stdout: stdout.text(),
          truncated: { stdout: stdout.truncated, stderr: stderr.truncated },
        });
      }
      if (result.failed && result.exitCode === undefined && result.signal === undefined) {
        return {
          status: "failed_to_start",
          durationMs,
          error: { code: "process_failed_to_start", message: result.shortMessage || "Process failed to start" },
          stderr: stderr.text(),
          stdout: stdout.text(),
          truncated: { stdout: stdout.truncated, stderr: stderr.truncated },
        };
      }
      return {
        status: "completed",
        durationMs,
        exitCode: result.exitCode ?? null,
        signal: result.signal ?? null,
        stderr: stderr.text(),
        stdout: stdout.text(),
        truncated: { stdout: stdout.truncated, stderr: stderr.truncated },
      };
    } catch (error) {
      if (terminationPromise) await terminationPromise;
      const durationMs = this.#now() - startedAt;
      const exitCode = exitCodeFromError(error);
      const signal = signalFromError(error);
      if (termination) {
        return resultFromTermination(termination, {
          durationMs,
          exitCode,
          signal,
          stderr: stderr.text(),
          stdout: stdout.text(),
          truncated: { stdout: stdout.truncated, stderr: stderr.truncated },
        });
      }
      return {
        status: "failed_to_start",
        durationMs,
        error: { code: "process_failed_to_start", message: error instanceof Error ? error.message : "Process failed to start" },
        stderr: stderr.text(),
        stdout: stdout.text(),
        truncated: { stdout: stdout.truncated, stderr: stderr.truncated },
      };
    } finally {
      if (timeout) clearTimeout(timeout);
      request.signal.removeEventListener("abort", abortFromParent);
    }
  }
}

function preSpawnCancelledTermination(platform: NodeJS.Platform): ProcessExecTermination & { readonly confirmed: true } {
  return {
    confirmed: true,
    method: platform === "win32" ? "windows_taskkill" : "posix_process_group",
    probe: platform === "win32" ? "taskkill_best_effort" : "process_group_gone",
    reason: "cancelled",
    rootPid: null,
  };
}

async function waitForTermination(getPromise: () => Promise<void> | null): Promise<void> {
  for (;;) {
    const promise = getPromise();
    if (promise) {
      await promise;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function resultFromTermination(
  termination: ProcessExecTermination,
  base: {
    readonly durationMs: number;
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly stderr: string;
    readonly stdout: string;
    readonly truncated: { readonly stdout: boolean; readonly stderr: boolean };
  },
): ProcessExecResult {
  if (termination.confirmed) {
    const confirmedTermination = termination as ProcessExecTermination & { readonly confirmed: true };
    return {
      status: "cancelled",
      confirmed: true,
      reason: confirmedTermination.reason,
      termination: confirmedTermination,
      ...base,
    };
  }
  return {
    status: "uncertain",
    reasonCode: uncertainReasonCode(termination),
    termination,
    ...base,
  };
}

function uncertainReasonCode(termination: ProcessExecTermination): "cancelled_process_tree_unconfirmed" | "descendant_process_survived" | "process_tree_probe_unknown" | "timeout_process_tree_unconfirmed" {
  if (termination.probe === "process_group_still_alive") return "descendant_process_survived";
  if (termination.probe === "probe_failed") return "process_tree_probe_unknown";
  return termination.reason === "timeout" ? "timeout_process_tree_unconfirmed" : "cancelled_process_tree_unconfirmed";
}

function createBoundedCollector(maxBytes: number): { readonly truncated: boolean; push(chunk: Buffer | string): void; text(): string } {
  let bytes = Buffer.alloc(0);
  let truncated = false;
  return {
    get truncated() {
      return truncated;
    },
    push(chunk) {
      if (bytes.byteLength >= maxBytes) {
        truncated = true;
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxBytes - bytes.byteLength;
      if (buffer.byteLength > remaining) {
        bytes = Buffer.concat([bytes, buffer.subarray(0, remaining)]);
        truncated = true;
        return;
      }
      bytes = Buffer.concat([bytes, buffer]);
    },
    text() {
      return bytes.toString("utf8");
    },
  };
}

function validateRequest(request: ProcessExecRequest): void {
  assertNonEmptyString(request.program, "program");
  assertPositiveSafeInteger(request.timeoutMs, "timeoutMs");
  assertPositiveSafeInteger(request.output.maxStdoutBytes, "output.maxStdoutBytes");
  assertPositiveSafeInteger(request.output.maxStderrBytes, "output.maxStderrBytes");
  for (const [index, arg] of request.argv.entries()) {
    assertString(arg, `argv[${index}]`);
  }
}

function assertNonEmptyString(value: string, label: string): void {
  assertString(value, label);
  if (value.length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
}

function assertString(value: string, label: string): void {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new TypeError(`${label} must be a string without NUL bytes`);
  }
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive safe integer`);
  }
}

function exitCodeFromError(error: unknown): number | null {
  return typeof error === "object" && error !== null && "exitCode" in error && typeof error.exitCode === "number"
    ? error.exitCode
    : null;
}

function signalFromError(error: unknown): string | null {
  return typeof error === "object" && error !== null && "signal" in error && typeof error.signal === "string"
    ? error.signal
    : null;
}
