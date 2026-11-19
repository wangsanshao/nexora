import { execFile } from "node:child_process";

/**
 * Reads an image off the OS clipboard as PNG bytes.
 *
 * This adapter only owns "run the right system command and return the bytes";
 * format and byte-budget validation happens later in the image pipeline
 * (`copyImageInputs`), exactly as it does for `/attach`. Phase 2 covers macOS
 * and Linux (X11 + Wayland); Windows and WSL are deferred.
 *
 * macOS asks osascript to coerce the clipboard to PNG (`«class PNGf»`), which
 * sidesteps the default TIFF representation a screenshot leaves behind. osascript
 * writes the result to stdout as AppleScript's data literal `«data PNGf<hex>»`,
 * so this adapter hex-decodes it. Linux X11 asks xclip for the `image/png`
 * target and Wayland asks wl-paste for `image/png`; both already emit raw PNG
 * bytes.
 *
 * A clipboard with no image is not an error: the command exits non-zero (or
 * emits nothing), and the caller turns that into a "no image" notice. A missing
 * command is the one case that reports a fixed code so the UI can suggest what
 * to install.
 */

export type ClipboardImageOutcome =
  | { readonly status: "ok"; readonly content: Uint8Array }
  | { readonly status: "no_image" }
  | { readonly status: "no_command"; readonly program: string }
  | { readonly status: "unsupported_platform"; readonly platform: string }
  | { readonly status: "failed" };

/** Result of one clipboard command: raw stdout plus the process exit code. */
export interface ClipboardCommandResult {
  readonly stdout: Buffer;
  readonly exitCode: number;
}

/**
 * Runs a clipboard command and captures its raw stdout. Tests inject a fake so
 * the real clipboard and system commands are never touched.
 */
export type ClipboardCommandRunner = (
  program: string,
  args: readonly string[],
) => Promise<ClipboardCommandResult>;

export interface ClipboardImageReaderOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: ClipboardCommandRunner;
}

/** Upper bound on a single clipboard read; the real 512 KiB limit is enforced later. */
const maxClipboardReadBytes = 8 * 1024 * 1024;

type ResolvedCommand =
  | { readonly kind: "command"; readonly program: string; readonly args: readonly string[] }
  | { readonly kind: "unsupported"; readonly platform: string }
  | { readonly kind: "unavailable" };

function resolveCommand(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): ResolvedCommand {
  if (platform === "darwin") {
    return { kind: "command", program: "osascript", args: ["-e", "the clipboard as «class PNGf»"] };
  }
  if (platform === "linux") {
    if (env.WAYLAND_DISPLAY) return { kind: "command", program: "wl-paste", args: ["--type", "image/png"] };
    if (env.DISPLAY) return { kind: "command", program: "xclip", args: ["-selection", "clipboard", "-t", "image/png", "-o"] };
    // Headless Linux has no clipboard server to read from.
    return { kind: "unavailable" };
  }
  return { kind: "unsupported", platform };
}

/** Turns a command's stdout into PNG bytes; null when the payload cannot be decoded. */
type CommandDecoder = (stdout: Buffer) => Uint8Array | null;

/** xclip and wl-paste already emit raw PNG bytes. */
function rawDecoder(stdout: Buffer): Uint8Array {
  return new Uint8Array(stdout);
}

/**
 * osascript prints data as `«data PNGf<hex>»` rather than raw bytes. The type
 * name is letters only (PNGf), so it can be skipped without eating the hex,
 * which always starts with the PNG magic byte 0x89 (`8`).
 */
function macosPngDecoder(stdout: Buffer): Uint8Array | null {
  const text = stdout.toString("utf8");
  const match = /«data\s+[A-Za-z]+([0-9A-Fa-f]+)»/u.exec(text);
  if (match === null) return null;
  const hex = match[1]!;
  if (hex.length === 0 || hex.length % 2 !== 0) return null;
  return new Uint8Array(Buffer.from(hex, "hex"));
}

function isMissingCommand(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error as { code?: unknown }).code === "ENOENT";
}

function defaultRun(program: string, args: readonly string[]): Promise<ClipboardCommandResult> {
  return new Promise((resolve, reject) => {
    execFile(program, args, { encoding: "buffer", shell: false, maxBuffer: maxClipboardReadBytes }, (error, stdout) => {
      if (error === null) {
        resolve({ stdout: asBuffer(stdout), exitCode: 0 });
        return;
      }
      const code = (error as NodeJS.ErrnoException).code;
      // The executable itself is not installed; the caller reports what to install.
      if (code === "ENOENT") {
        reject(Object.assign(new Error(`Command not found: ${program}`), { code: "ENOENT" }));
        return;
      }
      // A non-zero exit is the normal "clipboard has no image" signal.
      if (typeof code === "number") {
        resolve({ stdout: asBuffer(stdout), exitCode: code });
        return;
      }
      reject(Object.assign(new Error(error.message), { code: "clipboard_command_failed" }));
    });
  });
}

function asBuffer(value: string | Buffer | undefined): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value ?? "");
}

/**
 * Returns a function that reads the clipboard image for the resolved platform.
 * The returned reader is pure with respect to the injected `platform`/`env`/
 * `run`, so tests exercise every branch without a real clipboard.
 */
export function createClipboardImageReader(
  options: ClipboardImageReaderOptions = {},
): () => Promise<ClipboardImageOutcome> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const run = options.run ?? defaultRun;
  const command = resolveCommand(platform, env);
  const decode: CommandDecoder = platform === "darwin" ? macosPngDecoder : rawDecoder;
  return async () => {
    if (command.kind === "unsupported") return { status: "unsupported_platform", platform: command.platform };
    if (command.kind === "unavailable") return { status: "failed" };
    let result: ClipboardCommandResult;
    try {
      result = await run(command.program, command.args);
    } catch (error) {
      if (isMissingCommand(error)) return { status: "no_command", program: command.program };
      return { status: "failed" };
    }
    if (result.exitCode !== 0 || result.stdout.byteLength === 0) return { status: "no_image" };
    const content = decode(result.stdout);
    if (content === null) return { status: "failed" };
    return { status: "ok", content };
  };
}
