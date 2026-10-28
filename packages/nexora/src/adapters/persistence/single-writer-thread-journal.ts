import type { CommandId, RecordId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import {
  ThreadJournalClosedError,
  ThreadJournalQueueFullError,
  ThreadJournalTerminalFailureError,
  type Awaitable,
  type JournalAppendAck,
  type JournalBarrierAck,
  type JournalBarrierRequest,
  type JournalCloseAck,
  type ThreadJournal,
} from "../../ports/thread-journal.js";

export interface SingleWriterThreadJournalOptions {
  readonly capacity: number;
}

type WriterJob<T> = {
  readonly operation: () => Promise<T>;
  reject(error: unknown): void;
  resolve(value: T): void;
};

export class SingleWriterThreadJournal implements ThreadJournal {
  readonly #capacity: number;
  readonly #delegate: ThreadJournal;
  readonly #queue: WriterJob<unknown>[] = [];
  #active = false;
  #closedAck: JournalCloseAck | null = null;
  #closePromise: Promise<JournalCloseAck> | null = null;
  #closing = false;
  #terminalFailure: ThreadJournalTerminalFailureError | null = null;

  constructor(delegate: ThreadJournal, options: SingleWriterThreadJournalOptions) {
    if (!Number.isSafeInteger(options.capacity) || options.capacity <= 0) {
      throw new RangeError("Single writer journal capacity must be a positive safe integer");
    }
    this.#delegate = delegate;
    this.#capacity = options.capacity;
  }

  append(record: ThreadRecord, signal?: AbortSignal): Promise<JournalAppendAck> {
    const snapshot = structuredClone(record) as ThreadRecord;
    return this.#enqueue(() => Promise.resolve(this.#delegate.append(snapshot, signal)), signal);
  }

  barrier(request: JournalBarrierRequest, signal?: AbortSignal): Promise<JournalBarrierAck> {
    const snapshot = { throughRecordSequence: request.throughRecordSequence };
    return this.#enqueue(() => Promise.resolve(this.#delegate.barrier(snapshot, signal)), signal);
  }

  close(signal?: AbortSignal): Promise<JournalCloseAck> {
    signal?.throwIfAborted();
    if (this.#closedAck) return Promise.resolve(this.#closedAck);
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    this.#closePromise = this.#enqueue(() => Promise.resolve(this.#delegate.close(signal)), signal, { allowClosing: true })
      .then((ack) => {
        this.#closedAck = ack;
        return ack;
      });
    return this.#closePromise;
  }

  findByCommandId(commandId: CommandId, signal?: AbortSignal): Awaitable<ThreadRecord | null> {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    return this.#delegate.findByCommandId(commandId, signal);
  }

  findByRecordId(recordId: RecordId, signal?: AbortSignal): Awaitable<ThreadRecord | null> {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    return this.#delegate.findByRecordId(recordId, signal);
  }

  readAll(signal?: AbortSignal): Awaitable<readonly ThreadRecord[]> {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    return this.#delegate.readAll(signal);
  }

  #enqueue<T>(operation: () => Promise<T>, signal?: AbortSignal, options: { readonly allowClosing?: boolean } = {}): Promise<T> {
    this.#assertUsable();
    if (!options.allowClosing) this.#assertOpen();
    signal?.throwIfAborted();
    if (!options.allowClosing && this.#queue.length + (this.#active ? 1 : 0) >= this.#capacity) throw new ThreadJournalQueueFullError();
    return new Promise<T>((resolve, reject) => {
      this.#queue.push({ operation, reject, resolve } as WriterJob<unknown>);
      this.#drain();
    });
  }

  #drain(): void {
    if (this.#active) return;
    this.#active = true;
    void (async () => {
      while (this.#queue.length > 0) {
        const job = this.#queue.shift()!;
        try {
          job.resolve(await job.operation());
        } catch (error) {
          const terminal = error instanceof ThreadJournalQueueFullError || error instanceof ThreadJournalClosedError
            ? error
            : this.#failTerminal("Single writer thread journal operation failed", error);
          job.reject(terminal);
          this.#rejectQueued(terminal);
          break;
        }
      }
      this.#active = false;
    })();
  }

  #assertOpen(): void {
    if (this.#closedAck || this.#closing) throw new ThreadJournalClosedError();
  }

  #assertUsable(): void {
    if (this.#terminalFailure) throw this.#terminalFailure;
  }

  #failTerminal(message: string, cause: unknown): ThreadJournalTerminalFailureError {
    if (!this.#terminalFailure) {
      this.#terminalFailure = cause instanceof ThreadJournalTerminalFailureError
        ? cause
        : new ThreadJournalTerminalFailureError(message, { cause });
    }
    return this.#terminalFailure;
  }

  #rejectQueued(error: unknown): void {
    while (this.#queue.length > 0) this.#queue.shift()!.reject(error);
  }
}
