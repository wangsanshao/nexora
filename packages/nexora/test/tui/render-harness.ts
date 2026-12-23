import { EventEmitter } from "node:events";
import { setImmediate as waitForImmediate } from "node:timers/promises";

/**
 * Minimal fake TTY. Ink reads `stdout.columns` on every frame and repaints on
 * `resize`, so a mutable property plus an EventEmitter is enough to drive
 * width-dependent snapshots without a native PTY dependency.
 *
 * Like ink-testing-library, `write` records one frame per call, which keeps
 * assertions independent of ANSI diffing.
 */
export class FakeStdout extends EventEmitter {
  columns: number;
  rows = 24;
  isTTY = true;
  readonly frames: string[] = [];
  /** Terminal protocol control writes, kept apart from render frames. */
  readonly protocol: string[] = [];

  constructor(columns: number) {
    super();
    this.columns = columns;
  }

  write(frame: string): boolean {
    // Terminal protocol control writes (bracketed-paste mode toggles from
    // `usePaste`, alternate-screen and SGR mouse-report toggles from
    // `renderTui`) are not render output, so they must not count as frames.
    if (frame === "\u001B[?2004h" || frame === "\u001B[?2004l"
      || frame === "\u001B[?1049h" || frame === "\u001B[?1049l"
      || frame === "\u001B[?1006h\u001B[?1000h\u001B[?1002h"
      || frame === "\u001B[?1000l\u001B[?1002l\u001B[?1006l") {
      this.protocol.push(frame);
      return true;
    }
    this.frames.push(String(frame));
    return true;
  }

  lastFrame(): string {
    return stripAnsi(this.frames.at(-1) ?? "");
  }

  resize(columns: number): void {
    this.columns = columns;
    this.emit("resize");
  }
}

export class FakeStdin extends EventEmitter {
  isTTY = true;
  isRaw = false;
  #pending: string | null = null;

  setRawMode(enabled: boolean): this {
    this.isRaw = enabled;
    return this;
  }

  setEncoding(): void {
    // No-op.
  }

  resume(): void {
    // No-op.
  }

  pause(): void {
    // No-op.
  }

  ref(): void {
    // No-op.
  }

  unref(): void {
    // No-op.
  }

  read(): string | null {
    const data = this.#pending;
    this.#pending = null;
    return data;
  }

  feed(data: string): void {
    this.#pending = data;
    this.emit("data", data);
    this.emit("readable");
  }
}

export async function waitForFrame(gate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!gate() && Date.now() < deadline) {
    await waitForImmediate();
  }
  if (!gate()) throw new Error("frame was not rendered before timeout");
}

export function stripAnsi(value: string): string {
  return value
    // OSC sequences (ESC ] ... BEL / ST), e.g. OSC 8 hyperlinks: the payload
    // (URL) is not visible text.
    // eslint-disable-next-line no-control-regex
    .replace(/(?:\u001B\]|\u009D)(?:[^\u0007\u009C\u001B]|\u001B[^\u005C])*(?:\u0007|\u009C|\u001B\\)/g, "")
    // CSI sequences.
    // eslint-disable-next-line no-control-regex
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "");
}

const SYNC_FRAME_START = "\u001b[?2026h";
const SYNC_FRAME_END = "\u001b[?2026l";

/**
 * Drops a trailing synchronized-output frame whose terminator has not arrived.
 *
 * Ink wraps every frame in BSU (\x1b[?2026h) / ESU (\x1b[?2026l). A PTY can
 * deliver one frame in several reads, so rendering an arbitrary raw prefix can
 * show a half-painted screen (for example the frame up to a border, before the
 * status line bytes arrive). Callers that poll a live PTY stream should render
 * only complete frames; streams without synchronization markers are returned
 * unchanged.
 */
export function completeFrameBytes(bytes: string): string {
  const start = bytes.lastIndexOf(SYNC_FRAME_START);
  const end = bytes.lastIndexOf(SYNC_FRAME_END);
  return start > end ? bytes.slice(0, start) : bytes;
}

/**
 * Reconstructs the visible screen text from a raw terminal byte stream.
 *
 * `stripAnsi` only removes escape sequences; it leaves the cursor-movement
 * bytes' surrounding text in place, which only matches the final screen when
 * every changed line is rewritten in full (stock Ink's line-level diff). The
 * cell-level diff writes only changed cells plus `cursorTo`/`erase` escapes, so
 * a faithful assertion needs a small ANSI terminal emulator: track a cursor and
 * a grid, apply cursor/erase sequences, and ignore SGR/mode sequences.
 *
 * Handles the subset of CSI sequences Ink/nexora emit: cursor up/down/column/
 * next-line, erase line/end-line/display, `\r`/`\n`, and mode/SGR (ignored).
 * OSC sequences (`ESC ]` … terminated by BEL, C1 ST, or `ESC \`, e.g. OSC 8
 * hyperlinks) are skipped whole so their payload never becomes visible cells.
 */
export function renderScreen(bytes: string): string {
  const grid: string[][] = [];
  let row = 0;
  let col = 0;
  const ensureRow = (r: number): void => {
    while (grid.length <= r) grid.push([]);
  };
  const put = (ch: string): void => {
    ensureRow(row);
    grid[row]![col] = ch;
    col += 1;
  };

  for (let i = 0; i < bytes.length; i += 1) {
    const ch = bytes[i]!;
    if (ch === "\u001b") {
      const next = bytes[i + 1];
      if (next === "]") {
        // OSC sequence: skip the payload up to BEL, C1 ST, or ESC backslash.
        // If unterminated, drop the remainder rather than leaking it as text.
        let j = i + 2;
        let terminated = false;
        while (j < bytes.length) {
          const c = bytes[j]!;
          if (c === "\u0007" || c === "\u009C") {
            i = j;
            terminated = true;
            break;
          }
          if (c === "\u001b" && bytes[j + 1] === "\\") {
            i = j + 1;
            terminated = true;
            break;
          }
          j += 1;
        }
        if (!terminated) i = bytes.length - 1;
        continue;
      }
      if (next === "[") {
        let j = i + 2;
        let params = "";
        while (j < bytes.length && /[0-9;?]/.test(bytes[j]!)) {
          params += bytes[j];
          j += 1;
        }
        const final = bytes[j];
        i = j;
        const nums = params.split(";").map((n) => Number.parseInt(n, 10) || 0);
        const n = nums[0] || 1;
        if (final === "A") {
          row = Math.max(0, row - n);
        } else if (final === "B") {
          row += n;
        } else if (final === "C") {
          col += n;
        } else if (final === "D") {
          col = Math.max(0, col - n);
        } else if (final === "G") {
          col = n - 1;
        } else if (final === "H" || final === "f") {
          row = (nums[0] || 1) - 1;
          col = (nums[1] || 1) - 1;
        } else if (final === "E") {
          row += 1;
          col = 0;
        } else if (final === "F") {
          row = Math.max(0, row - 1);
          col = 0;
        } else if (final === "K") {
          ensureRow(row);
          const kind = nums[0] || 0;
          if (kind === 0 || kind === 2) {
            for (let c = kind === 2 ? 0 : col; c < grid[row]!.length; c += 1) grid[row]![c] = " ";
          } else if (kind === 1) {
            for (let c = 0; c <= col; c += 1) grid[row]![c] = " ";
          }
        } else if (final === "J") {
          if ((nums[0] || 0) === 2) {
            grid.length = 0;
            row = 0;
            col = 0;
          }
        } else if (final === "m" || final === "h" || final === "l") {
          // SGR / mode set / mode reset: no effect on the visible text.
        }
      }
      // Other ESC sequences (e.g. ESC c, ESC 7/8) are not emitted by Ink.
      continue;
    }
    if (ch === "\r") {
      col = 0;
    } else if (ch === "\n") {
      row += 1;
      col = 0;
    } else {
      put(ch);
    }
  }

  return grid
    .map((r) => r.map((c) => (c === undefined ? " " : c)).join("").replace(/\s+$/, ""))
    .join("\n");
}
