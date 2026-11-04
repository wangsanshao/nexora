import type { ThreadActor, ThreadInterruptRequest } from "../application/actor/thread-actor.js";

export interface CliSignalSource {
  on(event: "SIGINT", listener: () => void): unknown;
  off(event: "SIGINT", listener: () => void): unknown;
}

type InterruptTarget = Pick<ThreadActor, "interruptTurn" | "stop" | "abort">;

export class CliInterruptedError extends Error {
  constructor() {
    super("CLI interrupted before starting new work");
    this.name = "CliInterruptedError";
  }
}

export class CliInterruptCoordinator {
  readonly #signals: CliSignalSource | undefined;
  readonly #stderr: { write(text: string): unknown };
  readonly #shutdownTimeoutMs: number;
  readonly #controller = new AbortController();
  #target: InterruptTarget | null = null;
  #request: ThreadInterruptRequest | null = null;
  #running = false;
  #interruptCount = 0;
  #stopPromise: Promise<void> | null = null;

  constructor(signals: CliSignalSource | undefined, stderr: { write(text: string): unknown }, shutdownTimeoutMs = 5_000) {
    if (!Number.isSafeInteger(shutdownTimeoutMs) || shutdownTimeoutMs <= 0) {
      throw new RangeError("shutdown timeout must be a positive safe integer");
    }
    this.#signals = signals;
    this.#stderr = stderr;
    this.#shutdownTimeoutMs = shutdownTimeoutMs;
    signals?.on("SIGINT", this.#onInterrupt);
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get interrupted(): boolean {
    return this.#interruptCount > 0;
  }

  attach(target: InterruptTarget, request: ThreadInterruptRequest): void {
    this.#target = target;
    this.#request = request;
    this.throwIfInterrupted();
  }

  markRunning(): void {
    this.#running = true;
    this.throwIfInterrupted();
  }

  throwIfInterrupted(): void {
    if (this.interrupted) throw new CliInterruptedError();
  }

  stop(): Promise<void> {
    if (!this.#target) return Promise.resolve();
    this.#stopPromise ??= this.#boundedStop(this.#target);
    return this.#stopPromise;
  }

  dispose(): void {
    this.#signals?.off("SIGINT", this.#onInterrupt);
  }

  readonly #onInterrupt = (): void => {
    this.#interruptCount += 1;
    if (this.#interruptCount === 1) {
      this.#controller.abort(new CliInterruptedError());
      this.#stderr.write("Interrupt requested; press Ctrl+C again to shut down.\n");
      if (this.#running && this.#target && this.#request) {
        // Completion may have won mailbox ordering; stop still joins the actual task.
        void this.#target.interruptTurn(this.#request).catch(() => undefined);
      }
    } else if (this.#interruptCount === 2) {
      this.#stderr.write("Shutdown requested; waiting for owned resources.\n");
      void this.stop().catch(() => undefined);
    }
  };

  async #boundedStop(target: InterruptTarget): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        target.stop(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error("shutdown_deadline_exceeded: resource cleanup was not confirmed");
            target.abort(error);
            reject(error);
          }, this.#shutdownTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
