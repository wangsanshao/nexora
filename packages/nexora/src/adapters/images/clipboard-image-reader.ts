import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Reads an image off the OS clipboard as PNG bytes.
 *
 * This adapter only owns "run the right system command and return the bytes";
 * format and byte-budget validation happens later in the image pipeline
 * (`copyImageInputs`), exactly as it does for `/attach`. Phase 2 covers macOS
 * and Linux (X11 + Wayland); Windows and WSL are deferred.
 *
 * macOS first asks osascript to coerce the clipboard to PNG (`«class PNGf»`),
 * which sidesteps the default TIFF representation a screenshot leaves behind.
 * osascript writes the result to stdout as AppleScript's data literal
 * `«data PNGf<hex>»`, so this adapter hex-decodes it. When no PNG representation
 * exists, the clipboard types are inspected: a bitmap representation (TIFF,
 * JPEG, ...) is extracted and converted with the system `sips` tool via a
 * private temporary directory; a Finder file URL is read directly from disk.
 * Linux X11 asks xclip for the `image/png` target and Wayland asks wl-paste for
 * `image/png`; both already emit raw PNG bytes.
 *
 * A clipboard with no image is not an error: macOS confirms via `clipboard info`
 * that no image type is present and reports `no_image`. Command failures and
 * failed conversions report `failed` so they are not misreported as an empty
 * clipboard. A missing command reports a fixed code so the UI can suggest what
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
  /** Base directory for conversion scratch files; defaults to `os.tmpdir()`. */
  readonly tempDir?: string;
}

/** Upper bound on a single clipboard read; the real 512 KiB limit is enforced later. */
const maxClipboardReadBytes = 8 * 1024 * 1024;

/** osascript emits hex text, so a full-size PNG takes roughly twice its byte size. */
const maxOsascriptStdoutBytes = maxClipboardReadBytes * 2 + 64 * 1024;
const osascriptTimeoutMs = 5_000;
const sipsTimeoutMs = 15_000;
const fallbackCommandTimeoutMs = 5_000;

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

/** xclip and wl-paste already emit raw PNG bytes. */
function rawDecoder(stdout: Buffer): Uint8Array {
  return new Uint8Array(stdout);
}

/**
 * osascript prints data as `«data <4-char type><hex>»` rather than raw bytes.
 * The type code is exactly four characters (PNGf, TIFF, JPEG, ...); the hex
 * payload starts right after it.
 */
function macosDataDecoder(stdout: Buffer): Uint8Array | null {
  const text = stdout.toString("utf8");
  const marker = /«data\s+/u.exec(text);
  if (marker === null) return null;
  const start = marker.index + marker[0].length;
  const end = text.indexOf("»", start);
  if (end === -1) return null;
  const body = text.slice(start, end);
  if (body.length < 5) return null;
  if (body.slice(0, 4).trim().length === 0) return null;
  const hex = body.slice(4).trim();
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9A-Fa-f]+$/u.test(hex)) return null;
  const bytes = Buffer.from(hex, "hex");
  if (bytes.byteLength === 0) return null;
  return new Uint8Array(bytes);
}

function isMissingCommand(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error as { code?: unknown }).code === "ENOENT";
}

function commandLimits(program: string): { readonly timeout: number; readonly maxBuffer: number } {
  if (program === "osascript") return { timeout: osascriptTimeoutMs, maxBuffer: maxOsascriptStdoutBytes };
  if (program === "sips") return { timeout: sipsTimeoutMs, maxBuffer: 64 * 1024 };
  return { timeout: fallbackCommandTimeoutMs, maxBuffer: maxClipboardReadBytes };
}

function defaultRun(program: string, args: readonly string[]): Promise<ClipboardCommandResult> {
  const limits = commandLimits(program);
  return new Promise((resolve, reject) => {
    execFile(
      program,
      args,
      {
        encoding: "buffer",
        shell: false,
        maxBuffer: limits.maxBuffer,
        timeout: limits.timeout,
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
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
        // A non-zero exit is a normal "clipboard has no image" signal for the primary read.
        if (typeof code === "number") {
          resolve({ stdout: asBuffer(stdout), exitCode: code });
          return;
        }
        const timedOut = error.killed === true
          || typeof (error as NodeJS.ErrnoException & { signal?: unknown }).signal === "string";
        reject(Object.assign(new Error(error.message), {
          code: timedOut ? "clipboard_command_timeout" : "clipboard_command_failed",
        }));
      },
    );
  });
}

function asBuffer(value: string | Buffer | undefined): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value ?? "");
}

type RunOutcome =
  | { readonly kind: "ok"; readonly stdout: Buffer }
  | { readonly kind: "nonzero"; readonly stdout: Buffer; readonly exitCode: number }
  | { readonly kind: "no_command"; readonly program: string }
  | { readonly kind: "failed" };

async function runSafely(
  run: ClipboardCommandRunner,
  program: string,
  args: readonly string[],
): Promise<RunOutcome> {
  try {
    const result = await run(program, args);
    if (result.exitCode !== 0) return { kind: "nonzero", stdout: result.stdout, exitCode: result.exitCode };
    return { kind: "ok", stdout: result.stdout };
  } catch (error) {
    if (isMissingCommand(error)) return { kind: "no_command", program };
    return { kind: "failed" };
  }
}

function fitsLimit(bytes: Uint8Array): boolean {
  return bytes.byteLength > 0 && bytes.byteLength <= maxClipboardReadBytes;
}

type ClipboardImageFormat = "png" | "tiff" | "jpeg" | "gif" | "heic" | "bmp" | "jp2" | "pict";

const imageClassFormats = new Map<string, ClipboardImageFormat>([
  ["pngf", "png"],
  ["png", "png"],
  ["tiff", "tiff"],
  ["tif", "tiff"],
  ["jpeg", "jpeg"],
  ["jpg", "jpeg"],
  ["giff", "gif"],
  ["gif", "gif"],
  ["heic", "heic"],
  ["bmp", "bmp"],
  ["jp2", "jp2"],
  ["pict", "pict"],
]);

const imageFormatPriority: Record<ClipboardImageFormat, number> = {
  tiff: 0,
  jpeg: 1,
  gif: 2,
  heic: 3,
  bmp: 4,
  jp2: 5,
  pict: 6,
  png: 7,
};

const imageFormatExtensions: Record<ClipboardImageFormat, string> = {
  png: ".png",
  tiff: ".tiff",
  jpeg: ".jpg",
  gif: ".gif",
  heic: ".heic",
  bmp: ".bmp",
  jp2: ".jp2",
  pict: ".pict",
};

const imageFileExtensions = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif", ".tiff",
  ".heic", ".heif", ".avif", ".ico", ".jp2",
]);

const textClassNames = new Set(["utf8", "ut16", "string", "text"]);

/**
 * `clipboard info` prints known types with human-readable names such as
 * `TIFF picture`, `JPEG picture` and `GIF picture`. Map those back to the
 * four-character AppleScript class codes accepted by `as «class ...»`.
 */
const pictureDisplayNames = new Map<string, string>([
  ["png", "PNGf"],
  ["tiff", "TIFF"],
  ["tif", "TIFF"],
  ["jpeg", "JPEG"],
  ["jpg", "JPEG"],
  ["gif", "GIFf"],
  ["pict", "PICT"],
  ["bmp", "BMP "],
  ["jp2", "jp2 "],
  ["heic", "HEIC"],
]);

function imageFormatForToken(token: string): ClipboardImageFormat | null {
  return imageClassFormats.get(token.trim().toLowerCase()) ?? null;
}

function parseClipboardClasses(text: string): readonly string[] | null {
  const classes: string[] = [];
  const seen = new Set<string>();
  const add = (token: string): void => {
    const key = token.trim().toLowerCase();
    if (key.length === 0 || seen.has(key)) return;
    seen.add(key);
    classes.push(token);
  };
  for (const match of text.matchAll(/«class\s+([^»]+)»/gu)) add(match[1] ?? "");
  for (const match of text.matchAll(/\b([A-Za-z0-9]+)\s+picture\b/gu)) {
    const code = pictureDisplayNames.get((match[1] ?? "").toLowerCase());
    if (code !== undefined) add(code);
  }
  if (classes.length > 0) return classes;
  // Empty output means the clipboard has no types at all; anything else is an
  // unexpected format we cannot trust as "no image".
  return text.trim().length === 0 ? [] : null;
}

function isTextClassToken(token: string): boolean {
  return textClassNames.has(token.trim().toLowerCase());
}

function isPngBytes(bytes: Uint8Array): boolean {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return bytes.byteLength >= signature.length && signature.every((value, index) => bytes[index] === value);
}

type ConversionOutcome =
  | { readonly kind: "ok"; readonly content: Uint8Array }
  | { readonly kind: "no_command"; readonly program: string }
  | { readonly kind: "failed" };

/**
 * Writes the decoded bitmap to a private 0600 temp file, converts it to PNG
 * with `sips`, reads the result back, and always removes the scratch directory.
 */
async function convertBitmapToPng(
  run: ClipboardCommandRunner,
  tempRoot: string,
  bytes: Uint8Array,
  format: ClipboardImageFormat,
): Promise<ConversionOutcome> {
  let scratchDir: string | null = null;
  try {
    scratchDir = await mkdtemp(path.join(tempRoot, "nexora-clipboard-"));
    const inputPath = path.join(scratchDir, `clipboard${imageFormatExtensions[format]}`);
    const outputPath = path.join(scratchDir, "clipboard.png");
    await writeFile(inputPath, bytes, { mode: 0o600, flag: "wx" });

    const conversion = await runSafely(run, "sips", ["-s", "format", "png", inputPath, "--out", outputPath]);
    if (conversion.kind === "no_command") return conversion;
    if (conversion.kind !== "ok") return { kind: "failed" };

    await chmod(outputPath, 0o600).catch(() => { /* absent output is reported as failed below */ });
    const outputStat = await stat(outputPath).catch(() => null);
    if (outputStat === null || !outputStat.isFile() || outputStat.size === 0 || outputStat.size > maxClipboardReadBytes) {
      return { kind: "failed" };
    }
    const converted = await readFile(outputPath).catch(() => null);
    if (converted === null || !fitsLimit(converted) || !isPngBytes(converted)) return { kind: "failed" };
    return { kind: "ok", content: new Uint8Array(converted) };
  } catch {
    return { kind: "failed" };
  } finally {
    if (scratchDir !== null) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => { /* best-effort cleanup */ });
    }
  }
}

function resolveClipboardFilePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let candidate: string;
  if (trimmed.startsWith("file://")) {
    try {
      candidate = fileURLToPath(new URL(trimmed));
    } catch {
      return null;
    }
  } else if (trimmed.startsWith("/")) {
    candidate = trimmed;
  } else {
    return null;
  }
  if (!candidate.startsWith("/") || candidate.includes("\0")) return null;
  if (!imageFileExtensions.has(path.extname(candidate).toLowerCase())) return null;
  return candidate;
}

type FileReadOutcome =
  | { readonly kind: "ok"; readonly content: Uint8Array }
  | { readonly kind: "no_image" }
  | { readonly kind: "failed" };

async function readImageFile(filePath: string): Promise<FileReadOutcome> {
  if (!imageFileExtensions.has(path.extname(filePath).toLowerCase())) return { kind: "no_image" };
  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "no_image" };
    return { kind: "failed" };
  }
  if (!fileStat.isFile() || fileStat.size === 0) return { kind: "no_image" };
  if (fileStat.size > maxClipboardReadBytes) return { kind: "failed" };
  try {
    const content = await readFile(filePath);
    if (content.byteLength === 0) return { kind: "no_image" };
    if (content.byteLength > maxClipboardReadBytes) return { kind: "failed" };
    return { kind: "ok", content: new Uint8Array(content) };
  } catch {
    return { kind: "failed" };
  }
}

function outcomeFromFile(result: FileReadOutcome): ClipboardImageOutcome {
  if (result.kind === "ok") return { status: "ok", content: result.content };
  if (result.kind === "no_image") return { status: "no_image" };
  return { status: "failed" };
}

async function readMacOsClipboard(
  run: ClipboardCommandRunner,
  tempRoot: string,
  primary: { readonly program: string; readonly args: readonly string[] },
): Promise<ClipboardImageOutcome> {
  const pngOutcome = await runSafely(run, primary.program, primary.args);
  if (pngOutcome.kind === "no_command") return { status: "no_command", program: pngOutcome.program };
  if (pngOutcome.kind === "failed") return { status: "failed" };
  if (pngOutcome.kind === "ok") {
    if (pngOutcome.stdout.byteLength > 0) {
      const content = macosDataDecoder(pngOutcome.stdout);
      if (content === null || !fitsLimit(content)) return { status: "failed" };
      return { status: "ok", content };
    }
    // Empty successful read: fall through to inspect the clipboard types.
  }
  // Non-zero exit is osascript's normal "no PNG representation" signal.

  const infoOutcome = await runSafely(run, "osascript", ["-e", "clipboard info"]);
  if (infoOutcome.kind === "no_command") return { status: "no_command", program: infoOutcome.program };
  if (infoOutcome.kind !== "ok") return { status: "failed" };
  const classes = parseClipboardClasses(infoOutcome.stdout.toString("utf8"));
  if (classes === null) return { status: "failed" };
  if (classes.length === 0) return { status: "no_image" };

  const hasAnyImageClass = classes.some((token) => imageFormatForToken(token) !== null);
  if (hasAnyImageClass) {
    const candidates = classes
      .map((token) => ({ token, format: imageFormatForToken(token) }))
      .filter((entry): entry is { readonly token: string; readonly format: ClipboardImageFormat } => (
        entry.format !== null && entry.format !== "png"
      ))
      .sort((left, right) => imageFormatPriority[left.format] - imageFormatPriority[right.format]);

    for (const candidate of candidates) {
      const dataOutcome = await runSafely(run, "osascript", ["-e", `the clipboard as «class ${candidate.token}»`]);
      if (dataOutcome.kind === "no_command") return { status: "no_command", program: dataOutcome.program };
      if (dataOutcome.kind !== "ok") continue;
      const bytes = macosDataDecoder(dataOutcome.stdout);
      if (bytes === null || !fitsLimit(bytes)) continue;
      const conversion = await convertBitmapToPng(run, tempRoot, bytes, candidate.format);
      if (conversion.kind === "no_command") return { status: "no_command", program: conversion.program };
      if (conversion.kind === "ok") return { status: "ok", content: conversion.content };
    }
    // The clipboard advertises an image representation, but none could be
    // extracted/converted; that is a failure, not an empty clipboard.
    return { status: "failed" };
  }

  if (classes.some((token) => token.trim().toLowerCase() === "furl")) {
    const furlOutcome = await runSafely(run, "osascript", ["-e", "POSIX path of (the clipboard as «class furl»)"]);
    if (furlOutcome.kind === "no_command") return { status: "no_command", program: furlOutcome.program };
    if (furlOutcome.kind !== "ok") return { status: "failed" };
    const filePath = resolveClipboardFilePath(furlOutcome.stdout.toString("utf8"));
    if (filePath === null) return { status: "no_image" };
    return outcomeFromFile(await readImageFile(filePath));
  }

  if (classes.some(isTextClassToken)) {
    const textOutcome = await runSafely(run, "osascript", ["-e", "the clipboard as text"]);
    if (textOutcome.kind === "no_command") return { status: "no_command", program: textOutcome.program };
    if (textOutcome.kind !== "ok") return { status: "failed" };
    const filePath = resolveClipboardFilePath(textOutcome.stdout.toString("utf8"));
    if (filePath === null) return { status: "no_image" };
    return outcomeFromFile(await readImageFile(filePath));
  }

  return { status: "no_image" };
}

async function readLinuxClipboard(
  run: ClipboardCommandRunner,
  program: string,
  args: readonly string[],
): Promise<ClipboardImageOutcome> {
  const result = await runSafely(run, program, args);
  if (result.kind === "no_command") return { status: "no_command", program: result.program };
  if (result.kind === "failed") return { status: "failed" };
  if (result.kind === "nonzero" || result.stdout.byteLength === 0) return { status: "no_image" };
  const content = rawDecoder(result.stdout);
  if (!fitsLimit(content)) return { status: "failed" };
  return { status: "ok", content };
}

/**
 * Returns a function that reads the clipboard image for the resolved platform.
 * The returned reader is pure with respect to the injected `platform`/`env`/
 * `run`/`tempDir`, so tests exercise every branch without a real clipboard.
 */
export function createClipboardImageReader(
  options: ClipboardImageReaderOptions = {},
): () => Promise<ClipboardImageOutcome> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const run = options.run ?? defaultRun;
  const tempRoot = options.tempDir ?? tmpdir();
  const command = resolveCommand(platform, env);
  return async () => {
    if (command.kind === "unsupported") return { status: "unsupported_platform", platform: command.platform };
    if (command.kind === "unavailable") return { status: "failed" };
    if (platform === "darwin") {
      return readMacOsClipboard(run, tempRoot, { program: command.program, args: command.args });
    }
    return readLinuxClipboard(run, command.program, command.args);
  };
}
