export const MAILBOX_CLOSED = Symbol("MAILBOX_CLOSED");

export type MailboxTakeResult<T> = T | typeof MAILBOX_CLOSED;
export type MailboxOfferResult = "accepted" | "full" | "closed";

interface PendingTake<T> {
  readonly resolve: (value: MailboxTakeResult<T>) => void;
  readonly reject: (reason: unknown) => void;
}

interface PendingPut<T> {
  readonly value: T;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: (() => void) | null;
  readonly resolve: (result: "accepted" | "closed") => void;
  readonly reject: (reason: unknown) => void;
}

export class BoundedMailbox<T> {
  readonly #capacity: number;
  readonly #queue: T[] = [];
  readonly #pendingPuts: PendingPut<T>[] = [];
  #pendingTake: PendingTake<T> | null = null;
  #closed = false;
  #aborted = false;
  #abortReason: unknown;

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new RangeError("mailbox capacity must be a positive safe integer");
    }
    this.#capacity = capacity;
  }

  get capacity(): number {
    return this.#capacity;
  }

  get size(): number {
    return this.#queue.length;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get pendingPutCount(): number {
    return this.#pendingPuts.length;
  }

  offer(value: T): MailboxOfferResult {
    if (this.#closed) {
      return "closed";
    }
    if (this.#pendingTake) {
      const pendingTake = this.#pendingTake;
      this.#pendingTake = null;
      pendingTake.resolve(value);
      return "accepted";
    }
    if (this.#queue.length === this.#capacity) {
      return "full";
    }
    this.#queue.push(value);
    return "accepted";
  }

  put(value: T, signal?: AbortSignal): Promise<"accepted" | "closed"> {
    signal?.throwIfAborted();
    const offerResult = this.offer(value);
    if (offerResult !== "full") {
      return Promise.resolve(offerResult);
    }
    if (this.#pendingPuts.length === this.#capacity) {
      return Promise.reject(new Error("BoundedMailbox pending producer capacity is full"));
    }
    return new Promise<"accepted" | "closed">((resolve, reject) => {
      const pending: PendingPut<T> = {
        value,
        signal,
        onAbort: signal ? () => this.#abortPendingPut(pending, signal.reason) : null,
        resolve,
        reject,
      };
      this.#pendingPuts.push(pending);
      if (signal && pending.onAbort) {
        signal.addEventListener("abort", pending.onAbort, { once: true });
      }
    });
  }

  take(): Promise<MailboxTakeResult<T>> {
    if (this.#queue.length > 0) {
      const value = this.#queue.shift()!;
      this.#promotePendingPut();
      return Promise.resolve(value);
    }
    if (this.#aborted) {
      return Promise.reject(this.#abortReason);
    }
    if (this.#closed) {
      return Promise.resolve(MAILBOX_CLOSED);
    }
    if (this.#pendingTake) {
      return Promise.reject(new Error("BoundedMailbox supports only one consumer"));
    }
    return new Promise<MailboxTakeResult<T>>((resolve, reject) => {
      this.#pendingTake = { resolve, reject };
    });
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const pending of this.#pendingPuts.splice(0)) {
      this.#disposePendingPut(pending);
      pending.resolve("closed");
    }
    if (this.#queue.length === 0 && this.#pendingTake) {
      const pendingTake = this.#pendingTake;
      this.#pendingTake = null;
      pendingTake.resolve(MAILBOX_CLOSED);
    }
  }

  abort(reason: unknown): readonly T[] {
    if (this.#aborted) {
      return [];
    }
    this.#closed = true;
    this.#aborted = true;
    this.#abortReason = reason;
    const queued = this.#queue.splice(0);
    for (const pending of this.#pendingPuts.splice(0)) {
      this.#disposePendingPut(pending);
      pending.reject(reason);
    }
    if (this.#pendingTake) {
      const pendingTake = this.#pendingTake;
      this.#pendingTake = null;
      pendingTake.reject(reason);
    }
    return queued;
  }

  #promotePendingPut(): void {
    while (!this.#closed && this.#queue.length < this.#capacity && this.#pendingPuts.length > 0) {
      const pending = this.#pendingPuts.shift()!;
      this.#disposePendingPut(pending);
      if (pending.signal?.aborted) {
        pending.reject(pending.signal.reason);
        continue;
      }
      this.#queue.push(pending.value);
      pending.resolve("accepted");
      return;
    }
  }

  #abortPendingPut(pending: PendingPut<T>, reason: unknown): void {
    const index = this.#pendingPuts.indexOf(pending);
    if (index === -1) {
      return;
    }
    this.#pendingPuts.splice(index, 1);
    this.#disposePendingPut(pending);
    pending.reject(reason);
  }

  #disposePendingPut(pending: PendingPut<T>): void {
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
  }
}
