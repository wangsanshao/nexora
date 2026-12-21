import { spawn } from "node:child_process";

/**
 * Runs `npm install -g ...` with `shell: false`. The global installer is the
 * only side effect; it never runs sudo and never touches npm configuration.
 * Output is bounded so a noisy install cannot grow memory without limit.
 */

export interface UpdateInstallRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

export interface UpdateInstallOutcome {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnError?: string;
}

export type UpdateInstallRunner = (request: UpdateInstallRequest) => Promise<UpdateInstallOutcome>;

export const DEFAULT_UPDATE_INSTALL_TIMEOUT_MS = 120_000;
const maxCapturedChars = 4_096;

function cap(text: string): string {
  if (text.length <= maxCapturedChars) return text;
  return `…${text.slice(text.length - maxCapturedChars)}`;
}

export function defaultNpmInstallRunner(request: UpdateInstallRequest): Promise<UpdateInstallOutcome> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError: string | undefined;
    let settled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolve({
        exitCode,
        stdout: cap(stdout),
        stderr: cap(stderr),
        timedOut,
        ...(spawnError === undefined ? {} : { spawnError }),
      });
    };

    const child = spawn(request.command, [...request.args], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: process.env,
    });

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < maxCapturedChars * 2) stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < maxCapturedChars * 2) stderr += chunk;
    });
    child.on("error", (error: unknown) => {
      const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
        ? error.code
        : "spawn_error";
      spawnError = code;
      finish(null);
    });
    child.on("close", (code) => {
      finish(code);
    });

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* the process may have exited already */
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, 500);
      killTimer.unref?.();
    }, Number.isFinite(request.timeoutMs) && request.timeoutMs > 0 ? request.timeoutMs : DEFAULT_UPDATE_INSTALL_TIMEOUT_MS);
    timeoutTimer.unref?.();
  });
}
