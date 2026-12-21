import { execFile } from "node:child_process";

/**
 * Opens an http(s) URL in the system's external browser with zero npm
 * dependencies (ADR-0059). macOS uses `open`, Linux uses `xdg-open`, and
 * Windows uses `cmd /c start` — always via `execFile` with `shell: false`.
 *
 * The scheme is whitelisted to http/https before any command is resolved, so
 * `file://`, `javascript:`, and every other scheme are rejected without ever
 * spawning a process. Like `clipboard-image-reader.ts`, the opener is pure
 * with respect to the injected `platform`/`run`, so tests never spawn a real
 * browser or system command.
 */

export type UrlOpenOutcome =
  | { readonly status: "ok" }
  | { readonly status: "invalid_scheme" }
  | { readonly status: "no_command"; readonly program: string }
  | { readonly status: "unsupported_platform"; readonly platform: string }
  | { readonly status: "failed" };

/** Result of one URL-open command: the process exit code. */
export interface UrlOpenResult {
  readonly exitCode: number;
}

/**
 * Runs the platform's URL-open command. Tests inject a fake so no real browser
 * or system command is ever touched.
 */
export type UrlCommandRunner = (
  program: string,
  args: readonly string[],
) => Promise<UrlOpenResult>;

export interface UrlOpenerOptions {
  readonly platform?: NodeJS.Platform;
  readonly run?: UrlCommandRunner;
}

type ResolvedCommand =
  | { readonly kind: "command"; readonly program: string; readonly args: readonly string[] }
  | { readonly kind: "unsupported"; readonly platform: string };

function resolveCommand(platform: NodeJS.Platform, url: string): ResolvedCommand {
  if (platform === "darwin") return { kind: "command", program: "open", args: [url] };
  if (platform === "linux") return { kind: "command", program: "xdg-open", args: [url] };
  if (platform === "win32") {
    // `start` treats its first quoted argument as a window title; the empty
    // title keeps the URL as the target rather than the title.
    return { kind: "command", program: "cmd", args: ["/c", "start", "", url] };
  }
  return { kind: "unsupported", platform };
}

/** Only http/https are allowed; anything else is rejected as invalid_scheme. */
function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isMissingCommand(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error as { code?: unknown }).code === "ENOENT";
}

function defaultRun(program: string, args: readonly string[]): Promise<UrlOpenResult> {
  return new Promise((resolve, reject) => {
    execFile(program, args, { shell: false }, (error) => {
      if (error === null) {
        resolve({ exitCode: 0 });
        return;
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        reject(Object.assign(new Error(`Command not found: ${program}`), { code: "ENOENT" }));
        return;
      }
      if (typeof code === "number") {
        resolve({ exitCode: code });
        return;
      }
      reject(Object.assign(new Error(error.message), { code: "url_open_failed" }));
    });
  });
}

/**
 * Returns a function that opens an http(s) URL for the resolved platform.
 */
export function createUrlOpener(
  options: UrlOpenerOptions = {},
): (url: string) => Promise<UrlOpenOutcome> {
  const platform = options.platform ?? process.platform;
  const run = options.run ?? defaultRun;

  return async (url) => {
    if (!isHttpUrl(url)) return { status: "invalid_scheme" };
    const command = resolveCommand(platform, url);
    if (command.kind === "unsupported") {
      return { status: "unsupported_platform", platform: command.platform };
    }

    let result: UrlOpenResult;
    try {
      result = await run(command.program, command.args);
    } catch (error) {
      if (isMissingCommand(error)) return { status: "no_command", program: command.program };
      return { status: "failed" };
    }
    return result.exitCode === 0 ? { status: "ok" } : { status: "failed" };
  };
}
