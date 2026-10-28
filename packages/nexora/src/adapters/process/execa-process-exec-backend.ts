import { accessSync, constants, closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { execa } from "execa";

import type { ProcessExecBackend, ProcessExecRequest, ProcessExecResult, ProcessExecTermination, ProcessExecTerminationReason } from "../../ports/process-exec-backend.js";
import { terminateProcessTree, type ProcessTreeTerminatorHooks } from "./process-tree-terminator.js";

export interface ExecaProcessExecBackendOptions {
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly terminationGraceMs?: number;
  readonly terminatorHooks?: ProcessTreeTerminatorHooks;
}

export interface ProcessLaunchBinding {
  readonly program: string;
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly mode: string;
}

// Windows launchers are accepted only as explicit, verified PE executables: cross-spawn
// may otherwise resolve a bare name or a script to a cmd.exe shim despite shell:false.
export function prepareProcessLaunch(program: string, cwd: string, platform: NodeJS.Platform = process.platform): ProcessLaunchBinding {
  let candidate = program;
  if (platform === "win32") {
    if (!path.isAbsolute(program) || !/\.exe$/i.test(program)) throw new TypeError("Windows requires an absolute direct .exe executable");
  } else if (!path.isAbsolute(program)) {
    if (program.includes("/")) {
      candidate = path.resolve(cwd, program);
    } else {
      const candidates = (process.env.PATH ?? "/usr/bin:/bin").split(path.delimiter).map((directory) => path.resolve(directory || cwd, program));
      const resolved = candidates.find((entry) => {
        try { accessSync(entry, constants.X_OK); return statSync(entry).isFile(); } catch { return false; }
      });
      if (!resolved) throw new TypeError("Executable could not be resolved before start");
      candidate = resolved;
    }
  }
  const realPath = realpathSync(candidate);
  const stats = statSync(realPath, { bigint: true });
  if (!stats.isFile()) throw new TypeError("Executable must be a regular file");
  if (platform === "win32") {
    if (!/\.exe$/i.test(realPath)) throw new TypeError("Windows executable resolves to an unverified launcher");
    verifyPeExecutable(realPath);
  } else {
    accessSync(realPath, constants.X_OK);
  }
  return Object.freeze({ program: realPath, dev: String(stats.dev), ino: String(stats.ino), size: String(stats.size), mtimeNs: String(stats.mtimeNs), ctimeNs: String(stats.ctimeNs), mode: String(stats.mode) });
}

export function revalidateProcessLaunch(binding: ProcessLaunchBinding): void {
  const stats = statSync(binding.program, { bigint: true });
  if (!stats.isFile() || String(stats.dev) !== binding.dev || String(stats.ino) !== binding.ino || String(stats.size) !== binding.size || String(stats.mtimeNs) !== binding.mtimeNs || String(stats.ctimeNs) !== binding.ctimeNs || String(stats.mode) !== binding.mode || realpathSync(binding.program) !== binding.program) {
    throw new TypeError("Executable changed after intent binding");
  }
}

function verifyPeExecutable(program: string): void {
  const fd = openSync(program, "r");
  try {
    const header = Buffer.alloc(64);
    if (readSync(fd, header, 0, 64, 0) !== 64 || header.toString("ascii", 0, 2) !== "MZ") throw new TypeError("Windows executable is not a verified PE binary");
    const offset = header.readUInt32LE(60);
    const signature = Buffer.alloc(4);
    if (offset < 64 || offset > 1024 * 1024 || readSync(fd, signature, 0, 4, offset) !== 4 || !signature.equals(Buffer.from([80, 69, 0, 0]))) throw new TypeError("Windows executable is not a verified PE binary");
  } finally { closeSync(fd); }
}

export class ExecaProcessExecBackend implements ProcessExecBackend {
  readonly backend = { kind: "process" as const, revision: "execa:v3" };
  readonly #now: () => number;
  readonly #platform: NodeJS.Platform;
  readonly #terminationGraceMs: number | undefined;
  readonly #terminatorHooks: ProcessTreeTerminatorHooks;

  constructor(options: ExecaProcessExecBackendOptions = {}) {
    if (options.terminationGraceMs !== undefined && (!Number.isSafeInteger(options.terminationGraceMs) || options.terminationGraceMs < 0 || options.terminationGraceMs > 1000)) throw new TypeError("terminationGraceMs must be between 0 and 1000ms");
    this.#now = options.now ?? (() => Date.now());
    this.#platform = options.platform ?? process.platform;
    this.#terminationGraceMs = options.terminationGraceMs;
    this.#terminatorHooks = options.terminatorHooks ?? {};
  }

  async execute(request: ProcessExecRequest): Promise<ProcessExecResult> {
    validateRequest(request);
    const startedAt = this.#now();
    const stdout = createBoundedCollector(request.output.maxStdoutBytes, request.output.maxCaptureBytes);
    const stderr = createBoundedCollector(request.output.maxStderrBytes, request.output.maxCaptureBytes);
    let stdoutEnded = false;
    let stderrEnded = false;
    const onStdoutEnd = () => { stdoutEnded = true; };
    const onStderrEnd = () => { stderrEnded = true; };
    const output = () => ({
      durationMs: this.#now() - startedAt,
      previewMode: "head_tail" as const,
      stdout: stdout.text(), stderr: stderr.text(),
      truncated: { stdout: stdout.truncated, stderr: stderr.truncated },
      ...(request.output.maxCaptureBytes !== undefined ? { capture: {
        stdout: stdout.capture(), stderr: stderr.capture(),
        complete: { stdout: stdoutEnded && stdout.captureComplete, stderr: stderrEnded && stderr.captureComplete },
      } } : {}),
    });
    if (request.signal.aborted) {
      return { status: "cancelled", reason: "cancelled", confirmed: true, exitCode: null, signal: null,
        termination: { confirmed: true, method: this.#platform === "win32" ? "windows_taskkill" : "posix_process_group", probe: this.#platform === "win32" ? "taskkill_best_effort" : "process_group_gone", reason: "cancelled", rootPid: null }, ...output() };
    }
    let running: Pick<ReturnType<typeof execa>, "pid" | "nodeChildProcess"> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let spawned = false;
    let rootExited = false;
    let exitCode: number | null = null;
    let exitSignal: string | null = null;
    let terminationPromise: Promise<ProcessExecTermination> | undefined;
    let notifyTermination!: (value: ProcessExecTermination) => void;
    const terminated = new Promise<ProcessExecTermination>((resolve) => { notifyTermination = resolve; });
    const onStdout = (chunk: Buffer | string) => stdout.push(chunk);
    const onStderr = (chunk: Buffer | string) => stderr.push(chunk);
    const startTermination = (reason: ProcessExecTerminationReason) => {
      if (terminationPromise || !running?.pid) return;
      terminationPromise = terminateProcessTree({
        rootPid: running.pid, reason, platform: this.#platform,
        ...(this.#terminationGraceMs !== undefined ? { graceMs: this.#terminationGraceMs } : {}),
      }, this.#terminatorHooks).then((termination) => { notifyTermination(termination); return termination; });
    };
    const onAbort = () => startTermination("cancelled");
    const onSpawn = () => {
      spawned = true;
      if (request.signal.aborted) onAbort();
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      rootExited = true;
      exitCode = code;
      exitSignal = signal;
      if (this.#platform !== "win32" && running?.pid && !terminationPromise) {
        try { (this.#terminatorHooks.kill ?? process.kill)(-running.pid, 0); startTermination("root_exit"); }
        catch (error) {
          if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH")) startTermination("root_exit");
        }
      }
    };
    request.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const program = this.#platform === "win32" ? prepareProcessLaunch(request.program, request.cwd, this.#platform).program : request.program;
      const subprocess = execa(program, [...request.argv], {
        cwd: request.cwd, detached: this.#platform !== "win32", env: request.env ? { ...request.env } : {},
        extendEnv: false, reject: false, shell: false, buffer: false, cleanup: false, killDescendants: false,
        stderr: "pipe", stdin: "ignore", stdout: "pipe",
      });
      running = subprocess;
      running.nodeChildProcess.on("spawn", onSpawn);
      running.nodeChildProcess.on("exit", onExit);
      running.nodeChildProcess.stdout?.on("data", onStdout);
      running.nodeChildProcess.stderr?.on("data", onStderr);
      running.nodeChildProcess.stdout?.on("end", onStdoutEnd);
      running.nodeChildProcess.stderr?.on("end", onStderrEnd);
      const settled = subprocess.then(
        (result) => ({ type: "process" as const, result }),
        (error: unknown) => ({ type: "error" as const, error }),
      );
      timer = setTimeout(() => startTermination("timeout"), request.timeoutMs);
      // The notification has no timer or listener of its own; losing this race leaves
      // no active polling loop, including successful and failed-to-start executions.
      const raced = await Promise.race([settled, terminated.then((termination) => ({ type: "termination" as const, termination }))]);
      if (raced.type === "termination") return terminationResult(raced.termination, exitCode, exitSignal, output());
      if (raced.type === "error") throw raced.error;
      if (terminationPromise) return terminationResult(await terminationPromise, exitCode, exitSignal, output());
      const result = raced.result;
      if (!spawned && !running.pid) return { status: "failed_to_start", error: { code: "process_failed_to_start", message: result.shortMessage || "Process failed to start" }, ...output() };
      if (result.failed && result.exitCode === undefined && result.signal === undefined) throw new Error(result.shortMessage || "Process adapter failed after start");
      return { status: "completed", exitCode: result.exitCode ?? exitCode, signal: result.signal ?? exitSignal, ...output() };
    } catch (error) {
      if (!spawned && !running?.pid) {
        return { status: "failed_to_start", error: { code: "process_failed_to_start", message: error instanceof Error ? error.message : "Process failed to start" }, ...output() };
      }
      startTermination("adapter_failure");
      const termination = terminationPromise ? await terminationPromise : undefined;
      return { status: "uncertain", reasonCode: "process_adapter_failed", exitCode, signal: exitSignal, ...(termination ? { termination } : {}), ...output() };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      request.signal.removeEventListener("abort", onAbort);
      running?.nodeChildProcess.removeListener("spawn", onSpawn);
      running?.nodeChildProcess.removeListener("exit", onExit);
      running?.nodeChildProcess.stdout?.removeListener("data", onStdout);
      running?.nodeChildProcess.stderr?.removeListener("data", onStderr);
      running?.nodeChildProcess.stdout?.removeListener("end", onStdoutEnd);
      running?.nodeChildProcess.stderr?.removeListener("end", onStderrEnd);
      running?.nodeChildProcess.stdout?.destroy();
      running?.nodeChildProcess.stderr?.destroy();
      if (!rootExited) running?.nodeChildProcess.unref();
    }
  }
}

function terminationResult(termination: ProcessExecTermination, exitCode: number | null, signal: string | null, output: { readonly stdout: string; readonly stderr: string; readonly durationMs: number; readonly truncated: { readonly stdout: boolean; readonly stderr: boolean } }): ProcessExecResult {
  if (termination.confirmed && termination.reason === "root_exit") return { status: "completed", exitCode, signal, ...output };
  if (termination.confirmed && (termination.reason === "cancelled" || termination.reason === "timeout")) {
    return { status: "cancelled", confirmed: true, reason: termination.reason, termination: { ...termination, confirmed: true }, exitCode, signal, ...output };
  }
  const reasonCode = termination.reason === "adapter_failure" ? "process_adapter_failed"
    : termination.probe === "process_group_still_alive" || termination.reason === "root_exit" ? "descendant_process_survived"
      : termination.probe === "probe_failed" ? "process_tree_probe_unknown"
        : termination.reason === "timeout" ? "timeout_process_tree_unconfirmed" : "cancelled_process_tree_unconfirmed";
  return { status: "uncertain", reasonCode, termination, exitCode, signal, ...output };
}

function createBoundedCollector(maxBytes: number, maxCaptureBytes?: number) {
  const headLimit = Math.ceil(maxBytes / 2);
  const tailLimit = Math.floor(maxBytes / 2);
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  let captured = Buffer.alloc(0);
  let total = 0;
  return {
    get truncated() { return total > maxBytes; },
    get captureComplete() { return total <= (maxCaptureBytes ?? 0); },
    push(chunk: Buffer | string) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total = Math.min(Number.MAX_SAFE_INTEGER, total + buffer.byteLength);
      const headCount = Math.min(headLimit - head.byteLength, buffer.byteLength);
      if (headCount > 0) head = Buffer.concat([head, buffer.subarray(0, headCount)]);
      if (tailLimit > 0) {
        const rest = buffer.subarray(headCount);
        if (rest.byteLength >= tailLimit) tail = Buffer.from(rest.subarray(rest.byteLength - tailLimit));
        else if (rest.byteLength > 0) tail = Buffer.concat([tail.subarray(Math.max(0, tail.byteLength + rest.byteLength - tailLimit)), rest]);
      }
      if (maxCaptureBytes !== undefined && captured.byteLength < maxCaptureBytes) {
        captured = Buffer.concat([captured, buffer.subarray(0, maxCaptureBytes - captured.byteLength)]);
      }
    },
    text() {
      if (total <= maxBytes) return boundedUtf8(Buffer.concat([head, tail]), false);
      return boundedUtf8(head, false) + boundedUtf8(tail, true);
    },
    capture() { return captured; },
  };
}

function boundedUtf8(buffer: Buffer, trimStart: boolean): string {
  let start = 0;
  if (trimStart) while (start < buffer.byteLength && (buffer[start]! & 0xc0) === 0x80) start += 1;
  const raw = trimIncompleteUtf8End(buffer.subarray(start));
  const decoded = Buffer.from(raw.toString("utf8"));
  // Malformed child bytes expand to U+FFFD; cap the decoded representation too.
  return trimIncompleteUtf8End(decoded.subarray(0, raw.byteLength)).toString("utf8");
}

function trimIncompleteUtf8End(buffer: Buffer): Buffer {
  if (buffer.byteLength === 0) return buffer;
  let leadIndex = buffer.byteLength - 1;
  while (leadIndex > 0 && (buffer[leadIndex]! & 0xc0) === 0x80) leadIndex -= 1;
  const lead = buffer[leadIndex]!;
  const width = lead < 0x80 ? 1 : lead < 0xc0 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : lead < 0xf8 ? 4 : 1;
  return buffer.byteLength - leadIndex < width ? buffer.subarray(0, leadIndex) : buffer;
}

function validateRequest(request: ProcessExecRequest): void {
  if (typeof request.program !== "string" || !request.program || request.program.includes("\0")) throw new TypeError("program must be a non-empty string without NUL bytes");
  if (typeof request.cwd !== "string" || request.cwd.includes("\0")) throw new TypeError("cwd must be a string without NUL bytes");
  for (const [label, value, cap] of [["timeoutMs", request.timeoutMs, 2_147_483_647], ["maxStdoutBytes", request.output.maxStdoutBytes, 1024 * 1024], ["maxStderrBytes", request.output.maxStderrBytes, 1024 * 1024], ["maxCaptureBytes", request.output.maxCaptureBytes ?? 1, 8 * 1024 * 1024]] as const) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > cap) throw new TypeError(`${label} must be a positive safe integer no greater than ${cap}`);
  }
  for (const arg of request.argv) if (typeof arg !== "string" || arg.includes("\0")) throw new TypeError("argv must contain strings without NUL bytes");
}
