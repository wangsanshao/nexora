export class CancellationScope {
  readonly #controller = new AbortController();
  readonly #parentSignal: AbortSignal | null;
  readonly #onParentAbort: (() => void) | null;
  #disposed = false;

  constructor(parentSignal: AbortSignal | null = null) {
    this.#parentSignal = parentSignal;
    this.#onParentAbort = parentSignal
      ? () => this.#controller.abort(parentSignal.reason)
      : null;
    if (parentSignal?.aborted) {
      this.#controller.abort(parentSignal.reason);
    } else if (parentSignal && this.#onParentAbort) {
      parentSignal.addEventListener("abort", this.#onParentAbort, { once: true });
    }
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  child(): CancellationScope {
    return new CancellationScope(this.signal);
  }

  abort(reason?: unknown): void {
    this.#controller.abort(reason);
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    if (this.#parentSignal && this.#onParentAbort) {
      this.#parentSignal.removeEventListener("abort", this.#onParentAbort);
    }
  }
}
