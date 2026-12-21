import { spawn } from "node:child_process";

/**
 * Writes text to the OS clipboard with a two-channel fallback (ADR-0059).
 *
 * The primary channel is the platform's native clipboard command: `pbcopy`
 * (macOS), `wl-copy` / `xclip` (Linux, chosen by `WAYLAND_DISPLAY` / `DISPLAY`),
 * or `clip.exe` (Windows). When that command is missing or fails, the writer
 * falls back to the OSC 52 terminal protocol, emitting `ESC]52;c;<base64>ESC\`
 * on stdout so the terminal copies the text back to the local clipboard (which
 * also works over SSH).
 *
 * Like `clipboard-image-reader.ts`, this adapter only owns "run the right
 * command / emit the right escape sequence"; it is pure with respect to the
 * injected `platform`/`env`/`run`/`writeStdout`, so tests never touch a real
 * clipboard or spawn a real command. A command-level failure is still reported
 * to the UI (`no_command` / `failed`) even though the OSC 52 fallback was
 * attempted, so the caller can show an accurate notice.
 */

export type ClipboardWriteOutcome =
  | { readonly status: "ok" }
  | { readonly status: "no_command"; readonly program: string }
  | { readonly status: "unsupported_platform"; readonly platform: string }
  | { readonly status: "failed" };

/** Result of one clipboard write command: the process exit code. */
export interface ClipboardWriteResult {
  readonly exitCode: number;
}

/**
 * Runs a clipboard command, piping `stdin` into it. Tests inject a fake so the
 * real clipboard and system commands are never touched.
 */
export type ClipboardCommandRunner = (
  program: string,
  args: readonly string[],
  stdin: string,
) => Promise<ClipboardWriteResult>;

/** Writes the OSC 52 fallback sequence to stdout. Injected for tests. */
export type StdoutWriter = (data: string) => void;

export interface ClipboardWriterOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: ClipboardCommandRunner;
  readonly writeStdout?: StdoutWriter;
}

type ResolvedCommand =
  | { readonly kind: "command"; readonly program: string; readonly args: readonly string[] }
  | { readonly kind: "unsupported"; readonly platform: string }
  | { readonly kind: "unavailable" };

function resolveCommand(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): ResolvedCommand {
  if (platform === "darwin") return { kind: "command", program: "pbcopy", args: [] };
  if (platform === "linux") {
    if (env.WAYLAND_DISPLAY) return { kind: "command", program: "wl-copy", args: [] };
    if (env.DISPLAY) return { kind: "command", program: "xclip", args: ["-selection", "clipboard"] };
    // Headless Linux has no clipboard server to write to; OSC 52 is the only
    // channel, so it is attempted but the outcome still reports failure.
    return { kind: "unavailable" };
  }
  if (platform === "win32") return { kind: "command", program: "clip.exe", args: [] };
  return { kind: "unsupported", platform };
}

/** OSC 52 clipboard-write sequence: ESC]52;c;<base64>ESC\ . */
function osc52Sequence(text: string): string {
  const base64 = Buffer.from(text, "utf8").toString("base64");
  return `\x1b]52;c;${base64}\x1b\\`;
}

function isMissingCommand(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error as { code?: unknown }).code === "ENOENT";
}

function defaultRun(
  program: string,
  args: readonly string[],
  stdin: string,
): Promise<ClipboardWriteResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { shell: false, stdio: ["pipe", "ignore", "ignore"] });
    let settled = false;
    const settle = (fn: () => void): void => {
      if (!settled) {
        settled = true;
        fn();
      }
    };
    child.once("error", (error) => {
      settle(() => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          reject(Object.assign(new Error(`Command not found: ${program}`), { code: "ENOENT" }));
        } else {
          reject(Object.assign(new Error(error.message), { code: "clipboard_command_failed" }));
        }
      });
    });
    child.once("close", (code) => {
      settle(() => resolve({ exitCode: code ?? 1 }));
    });
    // The child may exit before consuming stdin (e.g. the command is missing);
    // swallow the resulting EPIPE so the close handler above settles the outcome.
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });
}

/**
 * Returns a function that writes `text` to the clipboard for the resolved
 * platform, falling back to OSC 52 when the native command is unavailable.
 */
export function createClipboardWriter(
  options: ClipboardWriterOptions = {},
): (text: string) => Promise<ClipboardWriteOutcome> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const run = options.run ?? defaultRun;
  const writeStdout = options.writeStdout ?? ((data: string) => process.stdout.write(data));
  const command = resolveCommand(platform, env);

  return async (text) => {
    if (command.kind === "unsupported") {
      return { status: "unsupported_platform", platform: command.platform };
    }
    if (command.kind === "unavailable") {
      writeStdout(osc52Sequence(text));
      return { status: "failed" };
    }

    let result: ClipboardWriteResult;
    try {
      result = await run(command.program, command.args, text);
    } catch (error) {
      writeStdout(osc52Sequence(text));
      if (isMissingCommand(error)) return { status: "no_command", program: command.program };
      return { status: "failed" };
    }

    if (result.exitCode !== 0) {
      writeStdout(osc52Sequence(text));
      return { status: "failed" };
    }
    return { status: "ok" };
  };
}
