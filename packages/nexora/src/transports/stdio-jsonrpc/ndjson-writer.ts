import { appServerLimits } from "../../protocol/app-server/experimental.js";

/**
 * Writes protocol lines to stdout and respects stream backpressure.
 *
 * `write` returns false once the queue is full. The caller must then stop
 * publishing non-terminal notifications and ask the client to resync; terminal
 * lines are never silently dropped (the connection faults instead).
 */
export class NdjsonWriter {
  readonly #stream: NodeJS.WritableStream;
  readonly #maxQueued: number;
  readonly #queue: string[] = [];
  #flushing = false;
  #overflowed = false;

  constructor(stream: NodeJS.WritableStream, maxQueued: number = appServerLimits.maxQueuedNotifications) {
    this.#stream = stream;
    this.#maxQueued = maxQueued;
    this.#stream.on?.("drain", () => {
      this.#flushing = false;
      // Backpressure relieved: a client that resyncs can be served again.
      this.#overflowed = false;
      this.#flush();
    });
  }

  get overflowed(): boolean {
    return this.#overflowed;
  }

  /** Serializes one value as a single line. Returns false on queue overflow. */
  write(value: unknown): boolean {
    if (this.#overflowed) return false;
    let line: string;
    try {
      line = `${JSON.stringify(value)}\n`;
    } catch {
      return true;
    }
    if (this.#flushing) {
      if (this.#queue.length >= this.#maxQueued) {
        this.#overflowed = true;
        return false;
      }
      this.#queue.push(line);
      return true;
    }
    this.#rawWrite(line);
    return true;
  }

  /** Bypasses the overflow latch for a terminal fault line. */
  writeFault(value: unknown): void {
    try {
      this.#rawWrite(`${JSON.stringify(value)}\n`);
    } catch {
      // The stream is gone; nothing can be reported.
    }
  }

  #flush(): void {
    while (this.#queue.length > 0) {
      const next = this.#queue.shift();
      if (next === undefined) return;
      if (!this.#rawWrite(next)) return;
    }
  }

  #rawWrite(line: string): boolean {
    try {
      const accepted = this.#stream.write(line);
      if (accepted === false) this.#flushing = true;
      return accepted !== false;
    } catch {
      this.#overflowed = true;
      this.#flushing = true;
      return false;
    }
  }
}
