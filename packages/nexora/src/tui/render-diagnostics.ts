import type { Logger } from "../ports/logger.js";
import { createFileLogger, defaultLogDirectory } from "../adapters/logging/ndjson-file-logger.js";

/**
 * Opt-in rendering diagnostics for the TUI.
 *
 * The scrollbar-jump / frame-flash bug has two competing hypotheses: the
 * alternate screen buffer is not actually taking effect, or a frame still
 * occasionally exceeds the terminal height and trips Ink's fullscreen
 * `clearTerminal` (`\x1b[2J\x1b[3J\x1b[H`). Both are visible only as bytes on
 * `stdout`, so this module records those bytes without disturbing the frame
 * itself.
 *
 * Enabled by `NEXORA_TUI_DEBUG=1`. When disabled the module is never imported
 * past its predicate, and the TUI-side instrumentation is a no-op singleton, so
 * the default path keeps its current cost.
 *
 * Records are NDJSON lines written to `~/.nexora/logs/<stamp>-tui-debug-<pid>.log`
 * via the same bounded file logger the rest of the process uses. Only control
 * sequence names, line/row counts, sizes and timestamps are logged — never
 * prompt, tool or file content.
 */

const ALT_SCREEN_ENTER = "\u001b[?1049h";
const ALT_SCREEN_EXIT = "\u001b[?1049l";
const ERASE_SCREEN = "\u001b[2J";
const ERASE_SCROLLBACK = "\u001b[3J";
const CURSOR_HIDE = "\u001b[?25l";
const CURSOR_SHOW = "\u001b[?25h";

/** One logical frame, captured from the TUI component's render pass. */
export interface TuiFrameMetrics {
  /** Monotonic frame counter maintained by the component. */
  readonly frame: number;
  readonly columns: number;
  /** Terminal height; undefined when the stream reports none. */
  readonly rows: number | undefined;
  /** Estimated fixed chrome rows (header, footer, composer, modal). */
  readonly chromeRows: number;
  /** Total transcript entries in the view. */
  readonly entryCount: number;
  /** Transcript entries rendered this frame after viewport budgeting. */
  readonly visibleEntries: number;
  /** Estimated frame height: chrome rows plus rendered transcript rows. */
  readonly estimatedFrameHeight: number;
}

/** Record methods handed to the TUI component. */
export interface TuiRenderDiagnostics {
  /** One-time configuration: alternate-screen decision and stream facts. */
  config(fields: Readonly<Record<string, unknown>>): void;
  frame(metrics: TuiFrameMetrics): void;
  resize(columns: number | undefined, rows: number | undefined): void;
}

/** A zero-cost stand-in used when diagnostics are disabled. */
export const noopTuiRenderDiagnostics: TuiRenderDiagnostics = Object.freeze({
  config: () => undefined,
  frame: () => undefined,
  resize: () => undefined,
});

export function isTuiRenderDebugEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NEXORA_TUI_DEBUG === "1";
}

export interface TuiRenderDiagnosticsHandle {
  readonly diagnostics: TuiRenderDiagnostics;
  /** Log file path, or null when the sink could not be opened. */
  readonly file: string | null;
  close(): void;
}

export interface StartTuiRenderDiagnosticsOptions {
  readonly stdout: NodeJS.WriteStream;
  readonly env?: NodeJS.ProcessEnv;
  /** Override the log directory (tests). */
  readonly directory?: string;
  readonly now?: () => Date;
}

/**
 * Starts diagnostics when `NEXORA_TUI_DEBUG=1`, otherwise returns null.
 *
 * Wraps `stdout.write` so every byte Ink (or `renderTui`) emits is scanned for
 * the control sequences that distinguish the two hypotheses. The wrapper only
 * forwards; it never drops, alters or delays a write, and it is restored by
 * `close()`.
 */
export function startTuiRenderDiagnostics(
  options: StartTuiRenderDiagnosticsOptions,
): TuiRenderDiagnosticsHandle | null {
  const env = options.env ?? process.env;
  if (!isTuiRenderDebugEnabled(env)) return null;

  const directory = options.directory ?? defaultLogDirectory();
  const fileLogger = createFileLogger({
    directory,
    invocationId: `tui-debug-${process.pid}`,
    level: "debug",
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const logger = fileLogger.logger;

  // The most recent estimated frame height, so a fullscreen clear can report
  // the estimate next to the actual frame height it overflowed by. This is the
  // calibration signal that shows how far the estimate runs low.
  let lastEstimatedFrameHeight: number | null = null;

  const restore = wrapStdoutWrite(options.stdout, (chunk) => {
    analyzeWrite(chunk, options.stdout, logger, () => lastEstimatedFrameHeight);
  });

  const stdout = options.stdout;
  const initialRows = typeof stdout.rows === "number" && stdout.rows > 0 ? Math.floor(stdout.rows) : undefined;
  const initialColumns = typeof stdout.columns === "number" && stdout.columns > 0 ? Math.floor(stdout.columns) : undefined;
  logger.debug("tui.start", {
    rows: initialRows ?? null,
    columns: initialColumns ?? null,
    isTTY: stdout.isTTY === true,
  });

  const diagnostics: TuiRenderDiagnostics = {
    config(fields) {
      logger.debug("tui.config", fields);
    },
    frame(metrics) {
      lastEstimatedFrameHeight = metrics.estimatedFrameHeight;
      const overflow = metrics.rows !== undefined && metrics.estimatedFrameHeight >= metrics.rows;
      (overflow ? logger.warn : logger.debug)("tui.frame", {
        frame: metrics.frame,
        columns: metrics.columns,
        rows: metrics.rows ?? null,
        chromeRows: metrics.chromeRows,
        entryCount: metrics.entryCount,
        visibleEntries: metrics.visibleEntries,
        estimatedFrameHeight: metrics.estimatedFrameHeight,
        overflow,
      });
    },
    resize(columns, rows) {
      logger.debug("tui.resize", {
        columns: columns ?? null,
        rows: rows ?? null,
      });
    },
  };

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    restore();
    fileLogger.close();
  };

  return { diagnostics, file: fileLogger.diagnostics().file, close };
}

/**
 * Replaces `stdout.write` with a forwarder that reports each chunk to
 * `onWrite`. Returns a restore function. Any failure to wrap or analyze leaves
 * the original write in place; diagnostics must never break rendering.
 */
function wrapStdoutWrite(
  stdout: NodeJS.WriteStream,
  onWrite: (chunk: string) => void,
): () => void {
  const original = stdout.write.bind(stdout);
  const wrapped = function (
    this: unknown,
    chunk: unknown,
    encoding?: unknown,
    callback?: unknown,
  ): boolean {
    try {
      if (typeof chunk === "string") onWrite(chunk);
      else if (Buffer.isBuffer(chunk)) onWrite(chunk.toString("utf8"));
      else if (chunk instanceof Uint8Array) onWrite(Buffer.from(chunk).toString("utf8"));
    } catch {
      // Analysis is best effort; a throw here must not swallow the frame.
    }
    // `write` accepts both `(chunk, cb)` and `(chunk, encoding, cb)`; the
    // original normalises the second argument itself, so forward verbatim.
    return original(chunk as never, encoding as never, callback as never);
  } as typeof stdout.write;
  try {
    stdout.write = wrapped;
  } catch {
    return () => undefined;
  }
  return () => {
    try {
      stdout.write = original;
    } catch {
      // Restoring is best effort; the process is exiting anyway.
    }
  };
}

/** Scans one written chunk and emits a log event per significant control sequence. */
function analyzeWrite(
  chunk: string,
  stdout: NodeJS.WriteStream,
  logger: Logger,
  lastEstimatedFrameHeight: () => number | null,
): void {
  const altEnter = count(chunk, ALT_SCREEN_ENTER);
  const altExit = count(chunk, ALT_SCREEN_EXIT);
  const eraseScreen = count(chunk, ERASE_SCREEN);
  const eraseScrollback = count(chunk, ERASE_SCROLLBACK);
  const cursorHide = count(chunk, CURSOR_HIDE);
  const cursorShow = count(chunk, CURSOR_SHOW);

  if (altEnter > 0) logger.debug("tui.alt_screen", { direction: "enter", count: altEnter });
  if (altExit > 0) logger.debug("tui.alt_screen", { direction: "exit", count: altExit });

  if (eraseScreen > 0) {
    // Ink's clearTerminal is `\x1b[2J\x1b[3J\x1b[H`; a full-frame fallback write
    // carries the whole frame, so its newline count approximates the frame
    // height that overflowed. Reporting the last estimate next to it surfaces
    // how far the estimate ran low.
    const rows = typeof stdout.rows === "number" && stdout.rows > 0 ? Math.floor(stdout.rows) : undefined;
    logger.warn("tui.clear_terminal", {
      eraseScreen,
      eraseScrollback,
      newlines: countNewlines(chunk),
      rows: rows ?? null,
      estimatedFrameHeight: lastEstimatedFrameHeight(),
    });
  }

  if (cursorHide > 0) logger.debug("tui.cursor", { state: "hidden" });
  if (cursorShow > 0) logger.debug("tui.cursor", { state: "shown" });
}

function count(text: string, needle: string): number {
  let found = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    found += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return found;
}

function countNewlines(text: string): number {
  let found = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") found += 1;
  }
  return found;
}
