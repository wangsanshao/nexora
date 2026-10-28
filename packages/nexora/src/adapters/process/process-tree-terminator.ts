import path from "node:path";

import { execa } from "execa";

import type { ProcessExecTermination, ProcessExecTerminationReason } from "../../ports/process-exec-backend.js";

export interface ProcessTreeTerminationRequest {
  readonly rootPid: number;
  readonly reason: ProcessExecTerminationReason;
  readonly platform?: NodeJS.Platform;
  readonly graceMs?: number;
  readonly taskkillTimeoutMs?: number;
}

export interface ProcessTreeTerminatorHooks {
  readonly kill?: typeof process.kill;
  readonly runTaskkill?: (pid: number) => Promise<{ readonly exitCode: number | null }>;
  readonly wait?: (ms: number) => Promise<void>;
}

const defaultGraceMs = 250;

export async function terminateProcessTree(
  request: ProcessTreeTerminationRequest,
  hooks: ProcessTreeTerminatorHooks = {},
): Promise<ProcessExecTermination> {
  if (!Number.isSafeInteger(request.rootPid) || request.rootPid <= 0) throw new TypeError("rootPid must be a positive safe integer");
  for (const value of [request.graceMs ?? defaultGraceMs, request.taskkillTimeoutMs ?? 1000]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 1000) throw new TypeError("Process teardown grace must be bounded to 1000ms");
  }
  const platform = request.platform ?? process.platform;
  if (platform === "win32") {
    return terminateWindows(request, hooks);
  }
  return terminatePosix(request, hooks);
}

async function terminatePosix(
  request: ProcessTreeTerminationRequest,
  hooks: ProcessTreeTerminatorHooks): Promise<ProcessExecTermination> {
  const kill = hooks.kill ?? process.kill;
  const wait = hooks.wait ?? defaultWait;
  const pgid = -request.rootPid;
  const base = {
    method: "posix_process_group" as const,
    reason: request.reason,
    rootPid: request.rootPid,
  };
  try {
    safeKill(kill, pgid, "SIGTERM");
    await wait(request.graceMs ?? defaultGraceMs);
    const firstProbe = probeGroup(kill, pgid);
    if (firstProbe === "gone") {
      return { ...base, confirmed: true, probe: "process_group_gone" };
    }
    safeKill(kill, pgid, "SIGKILL");
    await wait(request.graceMs ?? defaultGraceMs);
    const secondProbe = probeGroup(kill, pgid);
    if (secondProbe === "gone") {
      return { ...base, confirmed: true, probe: "process_group_gone" };
    }
    if (secondProbe === "failed") {
      return { ...base, confirmed: false, probe: "probe_failed" };
    }
    return { ...base, confirmed: false, probe: "process_group_still_alive" };
  } catch (error) {
    return {
      ...base,
      confirmed: false,
      probe: "probe_failed",
      error: errorDetails(error),
    };
  }
}

async function terminateWindows(
  request: ProcessTreeTerminationRequest,
  hooks: ProcessTreeTerminatorHooks,
): Promise<ProcessExecTermination> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const taskkillTimeoutMs = request.taskkillTimeoutMs ?? 1000;
  let running: Pick<ReturnType<typeof execa>, "nodeChildProcess"> | undefined;
  let taskkill: PromiseLike<{ readonly exitCode?: number | null | undefined }> | undefined;
  try {
    if (!hooks.runTaskkill) {
      const systemRoot = process.env.SystemRoot ?? process.env.windir;
      if (!systemRoot || !/^[a-z]:[\\/]/i.test(systemRoot)) throw new Error("Windows system taskkill location is unavailable");
      const subprocess = execa(path.win32.join(systemRoot, "System32", "taskkill.exe"), ["/PID", String(request.rootPid), "/T", "/F"], {
        reject: false, shell: false, buffer: false, cleanup: false, killDescendants: false, stdin: "ignore", stdout: "ignore", stderr: "ignore",
      });
      running = subprocess;
      taskkill = subprocess;
    }
    const result = await Promise.race([
      hooks.runTaskkill ? hooks.runTaskkill(request.rootPid) : taskkill!,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          try { running?.nodeChildProcess.kill("SIGKILL"); }
          catch { /* taskkill cleanup remains best effort. */ }
          running?.nodeChildProcess.unref();
          reject(Object.assign(new Error("taskkill exceeded teardown deadline"), { code: "taskkill_timeout" }));
        }, taskkillTimeoutMs);
      }),
    ]);
    if (result.exitCode !== 0) {
      throw Object.assign(new Error("taskkill did not succeed"), { code: "taskkill_failed" });
    }
    return {
      method: "windows_taskkill",
      reason: request.reason,
      rootPid: request.rootPid,
      confirmed: false,
      probe: "taskkill_best_effort",
    };
  } catch (error) {
    return {
      method: "windows_taskkill",
      reason: request.reason,
      rootPid: request.rootPid,
      confirmed: false,
      probe: "taskkill_best_effort",
      error: errorDetails(error),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function safeKill(kill: typeof process.kill, pid: number, signal: NodeJS.Signals): void {
  try {
    kill(pid, signal);
  } catch (error) {
    if (isErrno(error, "ESRCH")) {
      return;
    }
    throw error;
  }
}

function probeGroup(kill: typeof process.kill, pgid: number): "failed" | "gone" | "present" {
  try {
    kill(pgid, 0);
    return "present";
  } catch (error) {
    if (isErrno(error, "ESRCH")) {
      return "gone";
    }
    if (isErrno(error, "EPERM")) {
      return "present";
    }
    return "failed";
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function errorDetails(error: unknown): { readonly code: string; readonly message: string } {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return { code: error.code, message: error instanceof Error ? error.message : error.code };
  }
  return { code: "process_tree_probe_unknown", message: error instanceof Error ? error.message : "Process tree termination failed" };
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
