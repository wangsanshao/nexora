import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Reads an image off the OS clipboard as PNG bytes.
 *
 * This adapter only owns "run the right system command and return the bytes";
 * format and byte-budget validation happens later in the image pipeline
 * (`copyImageInputs`), exactly as it does for `/attach`. macOS and Linux
 * (X11 + Wayland) are covered here, plus Windows and WSL via the system
 * `powershell.exe` (zero npm dependencies).
 *
 * macOS first asks osascript to coerce the clipboard to PNG (`«class PNGf»`),
 * which sidesteps the default TIFF representation a screenshot leaves behind.
 * osascript writes the result to stdout as AppleScript's data literal
 * `«data PNGf<hex>»`, so this adapter hex-decodes it. When no PNG representation
 * exists, the clipboard types are inspected: a bitmap representation (TIFF,
 * JPEG, ...) is extracted and converted with the system `sips` tool via a
 * private temporary directory; a Finder file URL is read directly from disk.
 * Linux X11 asks xclip for the `image/png` target and Wayland asks wl-paste for
 * `image/png`; both already emit raw PNG bytes. WSL (detected before the
 * X11/Wayland branch) calls Windows `powershell.exe` to read the Windows
 * clipboard and receives base64 PNG on stdout. Native Windows calls
 * `powershell.exe -NoProfile -STA` to save the clipboard bitmap as PNG into a
 * private temp directory that this adapter always removes.
 *
 * A clipboard with no image is not an error: macOS confirms via `clipboard info`
 * that no image type is present and reports `no_image`; Windows PowerShell
 * exits with a dedicated "no image" code. Command failures and failed
 * conversions report `failed` so they are not misreported as an empty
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

/**
 * Filesystem probes used to confirm WSL when environment markers are absent.
 * Tests inject these so the real `/proc` filesystem is never consulted.
 */
export interface WslDetectionProbes {
  readonly isWslInteropRegistered?: () => boolean;
  readonly readProcVersion?: () => string | null;
}

export interface ClipboardImageReaderOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: ClipboardCommandRunner;
  /** Base directory for conversion scratch files; defaults to `os.tmpdir()`. */
  readonly tempDir?: string;
  /** WSL detection probes; default to `/proc/sys/fs/binfmt_misc/WSLInterop` and `/proc/version`. */
  readonly wslProbes?: WslDetectionProbes;
}

/** Upper bound on a single clipboard read; the real 512 KiB limit is enforced later. */
const maxClipboardReadBytes = 8 * 1024 * 1024;

/** osascript emits hex text, so a full-size PNG takes roughly twice its byte size. */
const maxOsascriptStdoutBytes = maxClipboardReadBytes * 2 + 64 * 1024;
const osascriptTimeoutMs = 5_000;
const sipsTimeoutMs = 15_000;
const fallbackCommandTimeoutMs = 5_000;

const powershellProgram = "powershell.exe";
/** Base64 expands the PNG by 4/3; leave headroom for whitespace/newlines. */
const maxPowershellStdoutBytes = Math.ceil((maxClipboardReadBytes * 4) / 3) + 64 * 1024;
const powershellTimeoutMs = 15_000;
/** PowerShell exits with 2 when Clipboard::GetImage() returns no bitmap. */
const powershellNoImageExitCode = 2;

type ResolvedCommand =
  | { readonly kind: "darwin"; readonly program: string; readonly args: readonly string[] }
  | { readonly kind: "windows-temp-file" }
  | { readonly kind: "windows-base64" }
  | { readonly kind: "linux"; readonly program: string; readonly args: readonly string[] }
  | { readonly kind: "unsupported"; readonly platform: string }
  | { readonly kind: "unavailable" };

function defaultIsWslInteropRegistered(): boolean {
  try {
    return existsSync("/proc/sys/fs/binfmt_misc/WSLInterop");
  } catch {
    return false;
  }
}

function defaultReadProcVersion(): string | null {
  try {
    return readFileSync("/proc/version", "utf8");
  } catch {
    return null;
  }
}

/**
 * WSL detection (Linux platform only), in order:
 * 1. `WSL_DISTRO_NAME` is non-empty (set by WSL on launch), or
 * 2. `WSL_INTEROP` is non-empty (WSL2 interop socket), or
 * 3. `/proc/sys/fs/binfmt_misc/WSLInterop` exists (interop registered), or
 * 4. `/proc/version` mentions "Microsoft" or "WSL" (WSL1/WSL2 kernels).
 * Any single signal is sufficient; plain Linux matches none of them.
 */
function isWslEnvironment(env: NodeJS.ProcessEnv, probes: WslDetectionProbes): boolean {
  if ((env.WSL_DISTRO_NAME ?? "").trim().length > 0) return true;
  if ((env.WSL_INTEROP ?? "").trim().length > 0) return true;
  const isInteropRegistered = probes.isWslInteropRegistered ?? defaultIsWslInteropRegistered;
  try {
    if (isInteropRegistered()) return true;
  } catch {
    // A broken probe must not be mistaken for WSL.
  }
  const readProcVersion = probes.readProcVersion ?? defaultReadProcVersion;
  try {
    const version = readProcVersion();
    if (version !== null && /microsoft|wsl/iu.test(version)) return true;
  } catch {
    // Treat unreadable /proc/version as "not WSL".
  }
  return false;
}

function resolveCommand(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  wslProbes: WslDetectionProbes,
): ResolvedCommand {
  if (platform === "darwin") {
    return { kind: "darwin", program: "osascript", args: ["-e", "the clipboard as «class PNGf»"] };
  }
  if (platform === "win32") {
    return { kind: "windows-temp-file" };
  }
  if (platform === "linux") {
    if (isWslEnvironment(env, wslProbes)) return { kind: "windows-base64" };
    if (env.WAYLAND_DISPLAY) return { kind: "linux", program: "wl-paste", args: ["--type", "image/png"] };
    if (env.DISPLAY) return { kind: "linux", program: "xclip", args: ["-selection", "clipboard", "-t", "image/png", "-o"] };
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
  if (program === powershellProgram) return { timeout: powershellTimeoutMs, maxBuffer: maxPowershellStdoutBytes };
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
  } else if (path.isAbsolute(trimmed)) {
    candidate = trimmed;
  } else {
    return null;
  }
  if (!path.isAbsolute(candidate) || candidate.includes("\0")) return null;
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

function quotePowerShellLiteral(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

function powershellArgs(script: string): readonly string[] {
  return ["-NoProfile", "-STA", "-Command", script];
}

/**
 * PowerShell script that saves the clipboard bitmap as PNG to `outputPath`.
 * Exit codes: 0 = saved, 2 = clipboard has no image, anything else = failure.
 * Output goes to a file rather than stdout so no image bytes ever reach logs.
 */
function windowsTempFileScript(outputPath: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$code = 3",
    "try {",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$image = [System.Windows.Forms.Clipboard]::GetImage()",
    "if ($null -eq $image) { $code = 2 }",
    "else {",
    "try {",
    `$image.Save(${quotePowerShellLiteral(outputPath)}, [System.Drawing.Imaging.ImageFormat]::Png)`,
    "$code = 0",
    "} finally { $image.Dispose() }",
    "}",
    "} catch { $code = 3 }",
    "exit $code",
  ].join(" ");
}

/**
 * PowerShell script for WSL: Windows PowerShell cannot reach a WSL temp path,
 * so the PNG is base64-encoded on stdout. Exit codes match the native script.
 */
function windowsBase64Script(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$code = 3",
    "try {",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$image = [System.Windows.Forms.Clipboard]::GetImage()",
    "if ($null -eq $image) { $code = 2 }",
    "else {",
    "$stream = New-Object System.IO.MemoryStream",
    "try {",
    "$image.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)",
    "[Console]::Out.Write([Convert]::ToBase64String($stream.ToArray()))",
    "[Console]::Out.Flush()",
    "$code = 0",
    "} finally { $stream.Dispose(); $image.Dispose() }",
    "}",
    "} catch { $code = 3 }",
    "exit $code",
  ].join(" ");
}

/**
 * Decodes PowerShell stdout as base64 PNG. Handles UTF-8 (with optional BOM),
 * UTF-16LE with BOM, and NUL-interleaved ASCII output defensively; anything
 * that is not strict base64 returns null so the caller reports `failed`.
 */
function decodeWindowsBase64(stdout: Buffer): Uint8Array | null {
  let text: string;
  if (stdout.byteLength >= 2 && stdout[0] === 0xff && stdout[1] === 0xfe) {
    text = stdout.subarray(2).toString("utf16le");
  } else {
    text = stdout.toString("utf8").replace(/^\uFEFF/u, "").replace(/\0/gu, "");
  }
  const compact = text.replace(/\s+/gu, "");
  if (compact.length === 0 || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(compact)) {
    return null;
  }
  const bytes = Buffer.from(compact, "base64");
  if (bytes.byteLength === 0) return null;
  return new Uint8Array(bytes);
}

async function readWindowsClipboardViaTempFile(
  run: ClipboardCommandRunner,
  tempRoot: string,
): Promise<ClipboardImageOutcome> {
  let scratchDir: string | null = null;
  try {
    scratchDir = await mkdtemp(path.join(tempRoot, "nexora-clipboard-"));
    const outputPath = path.join(scratchDir, "clipboard.png");
    const outcome = await runSafely(
      run,
      powershellProgram,
      powershellArgs(windowsTempFileScript(outputPath)),
    );
    if (outcome.kind === "no_command") return { status: "no_command", program: outcome.program };
    if (outcome.kind === "failed") return { status: "failed" };
    if (outcome.kind === "nonzero") {
      return outcome.exitCode === powershellNoImageExitCode ? { status: "no_image" } : { status: "failed" };
    }
    await chmod(outputPath, 0o600).catch(() => { /* absent output is reported as failed below */ });
    const outputStat = await stat(outputPath).catch(() => null);
    if (outputStat === null || !outputStat.isFile() || outputStat.size === 0 || outputStat.size > maxClipboardReadBytes) {
      return { status: "failed" };
    }
    const bytes = await readFile(outputPath).catch(() => null);
    if (bytes === null || !fitsLimit(bytes) || !isPngBytes(bytes)) return { status: "failed" };
    return { status: "ok", content: new Uint8Array(bytes) };
  } catch {
    return { status: "failed" };
  } finally {
    if (scratchDir !== null) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => { /* best-effort cleanup */ });
    }
  }
}

async function readWslClipboard(run: ClipboardCommandRunner): Promise<ClipboardImageOutcome> {
  const outcome = await runSafely(run, powershellProgram, powershellArgs(windowsBase64Script()));
  if (outcome.kind === "no_command") return { status: "no_command", program: outcome.program };
  if (outcome.kind === "failed") return { status: "failed" };
  if (outcome.kind === "nonzero") {
    return outcome.exitCode === powershellNoImageExitCode ? { status: "no_image" } : { status: "failed" };
  }
  const content = decodeWindowsBase64(outcome.stdout);
  if (content === null || !fitsLimit(content) || !isPngBytes(content)) return { status: "failed" };
  return { status: "ok", content };
}

/**
 * Returns a function that reads the clipboard image for the resolved platform.
 * The returned reader is pure with respect to the injected `platform`/`env`/
 * `run`/`tempDir`/`wslProbes`, so tests exercise every branch without a real
 * clipboard.
 */
export function createClipboardImageReader(
  options: ClipboardImageReaderOptions = {},
): () => Promise<ClipboardImageOutcome> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const run = options.run ?? defaultRun;
  const tempRoot = options.tempDir ?? tmpdir();
  const wslProbes = options.wslProbes ?? {};
  const command = resolveCommand(platform, env, wslProbes);
  return async () => {
    if (command.kind === "unsupported") return { status: "unsupported_platform", platform: command.platform };
    if (command.kind === "unavailable") return { status: "failed" };
    if (command.kind === "windows-temp-file") {
      return readWindowsClipboardViaTempFile(run, tempRoot);
    }
    if (command.kind === "windows-base64") {
      return readWslClipboard(run);
    }
    if (command.kind === "darwin") {
      return readMacOsClipboard(run, tempRoot, { program: command.program, args: command.args });
    }
    return readLinuxClipboard(run, command.program, command.args);
  };
}
