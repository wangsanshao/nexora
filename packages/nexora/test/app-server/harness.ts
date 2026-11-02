import { EventEmitter } from "node:events";

/** Feeds NDJSON lines to the server on demand; `end()` closes the stream. */
export class InputFeed implements AsyncIterable<Buffer> {
  readonly #queue: Buffer[] = [];
  readonly #waiters: Array<() => void> = [];
  #ended = false;

  push(line: string): void {
    if (this.#ended) throw new Error("input feed already ended");
    this.#queue.push(Buffer.from(`${line}\n`, "utf8"));
    this.#wake();
  }

  end(): void {
    this.#ended = true;
    this.#wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
    for (;;) {
      const next = this.#queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.#ended) return;
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }

  #wake(): void {
    const waiters = this.#waiters.splice(0);
    for (const wake of waiters) wake();
  }
}

/** Records protocol lines and can simulate stdout backpressure. */
export class OutputSink extends EventEmitter {
  readonly lines: string[] = [];
  #blockAfter: number;

  constructor(blockAfter = Number.POSITIVE_INFINITY) {
    super();
    this.#blockAfter = blockAfter;
  }

  get written(): number {
    return this.lines.length;
  }

  write(chunk: string): boolean {
    // Node accepts the chunk even when `write` returns false; the boolean only
    // signals that the caller should stop until `drain`.
    this.lines.push(String(chunk));
    return this.lines.length <= this.#blockAfter;
  }

  /** Accepts writes again and notifies the writer. */
  release(): void {
    this.#blockAfter = Number.POSITIVE_INFINITY;
    this.emit("drain");
  }

  messages(): Array<Record<string, unknown>> {
    return this.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

export function request(id: number | string, method: string, params?: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
}

export async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => setImmediate(resolve));
  }
}
