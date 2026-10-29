import path from "node:path";

import type { ThreadId, CommandId, RecordId } from "../../domain/model.js";
import type { DurabilitySyncHooks } from "./durability-sync.js";
import type { ThreadRecord } from "../../domain/records.js";
import type { ThreadLockHandle, ThreadLockManager } from "../../ports/thread-lock.js";
import {
  ThreadJournalTerminalFailureError,
  type Awaitable,
  type JournalAppendAck,
  ThreadJournalClosedError,
  type JournalBarrierAck,
  type JournalBarrierRequest,
  type JournalCloseAck,
  type ThreadJournal,
} from "../../ports/thread-journal.js";
import { DirectoryThreadLockManager } from "./directory-thread-lock.js";
import {
  ensureStateDirectory,
  ensureThreadDirectory,
  threadJournalPath,
  type StateDirectoryPlatformHooks,
} from "./state-directory.js";
import { JsonlThreadJournal } from "./jsonl-thread-journal.js";
import { SegmentedThreadJournal, type SegmentedThreadJournalOptions } from "./segmented-thread-journal.js";

export interface FencedThreadJournalOptions {
  readonly threadId: ThreadId;
  readonly threadDirectory: string;
  readonly ownerLabel: string;
  readonly lockManager: ThreadLockManager;
  readonly createJournal: () => ThreadJournal;
}

export interface CreateFencedJsonlThreadJournalOptions {
  readonly threadId: ThreadId;
  readonly stateRoot: string;
  readonly ownerLabel: string;
  readonly lockManager?: ThreadLockManager;
  readonly stateDirectoryHooks?: StateDirectoryPlatformHooks;
  readonly durabilityHooks?: DurabilitySyncHooks;
}

export interface CreateFencedSegmentedThreadJournalOptions extends CreateFencedJsonlThreadJournalOptions {
  readonly segmentOptions?: Pick<SegmentedThreadJournalOptions, "maxSegmentBytes" | "maxSegmentRecords">;
}

export class FencedThreadJournal implements ThreadJournal {
  readonly #options: FencedThreadJournalOptions;
  #lock: ThreadLockHandle | null = null;
  #journal: ThreadJournal | null = null;
  #closedAck: JournalCloseAck | null = null;
  #opening: Promise<{ readonly journal: ThreadJournal; readonly lock: ThreadLockHandle }> | null = null;
  #terminalFailure: ThreadJournalTerminalFailureError | null = null;

  constructor(options: FencedThreadJournalOptions) {
    this.#options = options;
  }

  readAll(signal?: AbortSignal): Awaitable<readonly ThreadRecord[]> {
    return this.#withOwnedJournal((journal) => journal.readAll(signal), signal);
  }

  append(record: ThreadRecord, signal?: AbortSignal): Awaitable<JournalAppendAck> {
    return this.#withOwnedMutation((journal) => journal.append(record, signal), signal);
  }

  barrier(request: JournalBarrierRequest, signal?: AbortSignal): Awaitable<JournalBarrierAck> {
    return this.#withOwnedMutation((journal) => journal.barrier(request, signal), signal);
  }

  findByRecordId(recordId: RecordId, signal?: AbortSignal): Awaitable<ThreadRecord | null> {
    return this.#withOwnedJournal((journal) => journal.findByRecordId(recordId, signal), signal);
  }

  findByCommandId(commandId: CommandId, signal?: AbortSignal): Awaitable<ThreadRecord | null> {
    return this.#withOwnedJournal((journal) => journal.findByCommandId(commandId, signal), signal);
  }

  async close(signal?: AbortSignal): Promise<JournalCloseAck> {
    this.#assertUsable();
    signal?.throwIfAborted();
    if (this.#closedAck) return this.#closedAck;
    try {
      if (this.#opening) await this.#opening;
      this.#assertUsable();
      const journal = this.#journal;
      const lock = this.#lock;
      const ack = journal && lock
        ? await lock.withMutation(() => journal.close(signal), signal)
        : { status: "closed" as const, closedRecordSequence: 0, highestDurableRecordSequence: 0 };
      if (lock) {
        await lock.release(signal);
        this.#lock = null;
        this.#journal = null;
      }
      this.#closedAck = ack;
      return ack;
    } catch (error) {
      throw this.#failTerminal("Fenced thread journal close failed", error);
    }
  }

  #withOwnedJournal<T>(operation: (journal: ThreadJournal) => Awaitable<T>, signal?: AbortSignal): Awaitable<T> {
    try {
      return this.#runOwned(operation, signal);
    } catch (error) {
      throw this.#failTerminal("Fenced thread journal ownership check failed", error);
    }
  }

  #withOwnedMutation<T>(operation: (journal: ThreadJournal) => Awaitable<T>, signal?: AbortSignal): Awaitable<T> {
    try {
      return this.#runOwned(operation, signal);
    } catch (error) {
      throw this.#failTerminal("Fenced thread journal mutation failed", error);
    }
  }

  #runOwned<T>(operation: (journal: ThreadJournal) => Awaitable<T>, signal?: AbortSignal): Awaitable<T> {
    const opened = this.#ensureOpen(signal);
    const run = ({ journal, lock }: { readonly journal: ThreadJournal; readonly lock: ThreadLockHandle }): Awaitable<T> => {
      this.#assertUsable();
      return lock.withMutation(() => operation(journal), signal);
    };
    return this.#guardRejection(isPromiseLike(opened) ? Promise.resolve(opened).then(run) : run(opened));
  }

  #ensureOpen(signal?: AbortSignal): Awaitable<{ readonly journal: ThreadJournal; readonly lock: ThreadLockHandle }> {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    if (this.#opening) return this.#opening;
    if (this.#lock) return { journal: this.#journal!, lock: this.#lock };
    const acquired = this.#options.lockManager.acquire({
      threadId: this.#options.threadId,
      threadDirectory: this.#options.threadDirectory,
      ownerLabel: this.#options.ownerLabel,
    }, signal);
    const open = (lock: ThreadLockHandle) => {
      this.#assertUsable();
      this.#lock = lock;
      this.#journal = this.#options.createJournal();
      return { journal: this.#journal, lock };
    };
    if (isPromiseLike(acquired)) {
      this.#opening = Promise.resolve(acquired).then(open).finally(() => { this.#opening = null; });
      return this.#opening;
    }
    return open(acquired);
  }

  #guardRejection<T>(result: Awaitable<T>): Awaitable<T> {
    if (isPromiseLike(result)) {
      return Promise.resolve(result).catch((error: unknown) => {
        throw this.#failTerminal("Fenced thread journal asynchronous operation failed", error);
      });
    }
    return result;
  }

  #assertOpen(): void {
    if (this.#closedAck) throw new ThreadJournalClosedError();
  }

  #assertUsable(): void {
    if (this.#terminalFailure) {
      throw this.#terminalFailure;
    }
  }

  #failTerminal(message: string, cause: unknown): ThreadJournalTerminalFailureError {
    if (!this.#terminalFailure) {
      this.#terminalFailure =
        cause instanceof ThreadJournalTerminalFailureError
          ? cause
          : new ThreadJournalTerminalFailureError(message, { cause });
    }
    return this.#terminalFailure;
  }
}

function isPromiseLike<T>(value: Awaitable<T>): value is PromiseLike<T> {
  return (typeof value === "object" && value !== null || typeof value === "function") && "then" in value;
}

export function createFencedJsonlThreadJournal({
  threadId,
  stateRoot,
  ownerLabel,
  lockManager,
  stateDirectoryHooks,
  durabilityHooks,
}: CreateFencedJsonlThreadJournalOptions): ThreadJournal {
  const resolvedStateRoot = path.resolve(stateRoot);
  const directoryHooks = { ...stateDirectoryHooks, ...durabilityHooks };
  ensureStateDirectory(resolvedStateRoot, directoryHooks);
  const threadDirectory = ensureThreadDirectory(resolvedStateRoot, threadId, directoryHooks);
  return new FencedThreadJournal({
    threadId,
    threadDirectory,
    ownerLabel,
    lockManager: lockManager ?? new DirectoryThreadLockManager(directoryHooks),
    createJournal: () => new JsonlThreadJournal(threadId, threadJournalPath(resolvedStateRoot, threadId), {
      ...(durabilityHooks ? { durabilityHooks } : {}),
      ...(stateDirectoryHooks ? { stateDirectoryHooks } : {}),
    }),
  });
}

export function createFencedSegmentedThreadJournal({
  threadId,
  stateRoot,
  ownerLabel,
  lockManager,
  stateDirectoryHooks,
  durabilityHooks,
  segmentOptions,
}: CreateFencedSegmentedThreadJournalOptions): ThreadJournal {
  const resolvedStateRoot = path.resolve(stateRoot);
  const directoryHooks = { ...stateDirectoryHooks, ...durabilityHooks };
  ensureStateDirectory(resolvedStateRoot, directoryHooks);
  const threadDirectory = ensureThreadDirectory(resolvedStateRoot, threadId, directoryHooks);
  return new FencedThreadJournal({
    threadId,
    threadDirectory,
    ownerLabel,
    lockManager: lockManager ?? new DirectoryThreadLockManager(directoryHooks),
    createJournal: () => new SegmentedThreadJournal(threadId, resolvedStateRoot, {
      ...(durabilityHooks ? { durabilityHooks } : {}),
      ...(stateDirectoryHooks ? { stateDirectoryHooks } : {}),
      ...(segmentOptions?.maxSegmentBytes !== undefined ? { maxSegmentBytes: segmentOptions.maxSegmentBytes } : {}),
      ...(segmentOptions?.maxSegmentRecords !== undefined ? { maxSegmentRecords: segmentOptions.maxSegmentRecords } : {}),
    }),
  });
}
