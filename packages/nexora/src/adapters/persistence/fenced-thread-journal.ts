import path from "node:path";

import type { ThreadId, CommandId, RecordId } from "../../domain/model.js";
import type { DurabilitySyncHooks } from "./durability-sync.js";
import type { ThreadRecord } from "../../domain/records.js";
import type { ThreadLockHandle, ThreadLockManager } from "../../ports/thread-lock.js";
import {
  ThreadJournalTerminalFailureError,
  type Awaitable,
  type JournalAppendAck,
  type JournalBarrierAck,
  type JournalBarrierRequest,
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

export class FencedThreadJournal implements ThreadJournal {
  readonly #options: FencedThreadJournalOptions;
  #lock: ThreadLockHandle | null = null;
  #journal: ThreadJournal | null = null;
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

  async close(signal?: AbortSignal): Promise<void> {
    this.#assertUsable();
    signal?.throwIfAborted();
    const journal = this.#journal;
    const lock = this.#lock;
    if (journal?.close) {
      await journal.close(signal);
    }
    if (lock) {
      await lock.release(signal);
      this.#lock = null;
      this.#journal = null;
    }
  }

  #withOwnedJournal<T>(operation: (journal: ThreadJournal) => Awaitable<T>, signal?: AbortSignal): Awaitable<T> {
    try {
      const { journal, lock } = this.#ensureOpen(signal);
      const result = lock.withMutation(() => operation(journal), signal);
      return result;
    } catch (error) {
      throw this.#failTerminal("Fenced thread journal ownership check failed", error);
    }
  }

  #withOwnedMutation<T>(operation: (journal: ThreadJournal) => Awaitable<T>, signal?: AbortSignal): Awaitable<T> {
    try {
      const { journal, lock } = this.#ensureOpen(signal);
      return lock.withMutation(() => operation(journal), signal);
    } catch (error) {
      throw this.#failTerminal("Fenced thread journal mutation failed", error);
    }
  }

  #ensureOpen(signal?: AbortSignal): { readonly journal: ThreadJournal; readonly lock: ThreadLockHandle } {
    this.#assertUsable();
    signal?.throwIfAborted();
    if (!this.#lock) {
      this.#lock = this.#options.lockManager.acquire(
        {
          threadId: this.#options.threadId,
          threadDirectory: this.#options.threadDirectory,
          ownerLabel: this.#options.ownerLabel,
        },
        signal,
      ) as ThreadLockHandle;
      this.#journal = this.#options.createJournal();
    }
    return { journal: this.#journal!, lock: this.#lock };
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

export function createFencedJsonlThreadJournal({
  threadId,
  stateRoot,
  ownerLabel,
  lockManager = new DirectoryThreadLockManager(),
  stateDirectoryHooks,
  durabilityHooks,
}: CreateFencedJsonlThreadJournalOptions): ThreadJournal {
  const resolvedStateRoot = path.resolve(stateRoot);
  ensureStateDirectory(resolvedStateRoot, stateDirectoryHooks);
  const threadDirectory = ensureThreadDirectory(resolvedStateRoot, threadId, stateDirectoryHooks);
  return new FencedThreadJournal({
    threadId,
    threadDirectory,
    ownerLabel,
    lockManager,
    createJournal: () => new JsonlThreadJournal(threadId, threadJournalPath(resolvedStateRoot, threadId), {
      ...(durabilityHooks ? { durabilityHooks } : {}),
    }),
  });
}
