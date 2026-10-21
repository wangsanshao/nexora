import { execa } from "execa";

import type { ProcessExecTermination, ProcessExecTerminationReason } from "../../ports/process-exec-backend.js";

export interface ProcessTreeTerminationRequest {
  readonly rootPid: number;
  readonly reason: ProcessExecTerminationReason;
  readonly platform?: NodeJS.Platform;
  readonly graceMs?: number;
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
    if (firstProbe === "failed") {
      return { ...base, confirmed: false, probe: "probe_failed" };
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
  try {
    if (hooks.runTaskkill) {
      await hooks.runTaskkill(request.rootPid);
    } else {
      await execa("taskkill.exe", ["/PID", String(request.rootPid), "/T", "/F"], { reject: false, shell: false });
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
