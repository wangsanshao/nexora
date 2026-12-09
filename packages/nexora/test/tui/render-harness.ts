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
  // eslint-disable-next-line no-control-regex
  return value.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "");
}
