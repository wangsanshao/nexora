import type { ThreadId } from "../domain/model.js";
import type { Awaitable } from "./thread-journal.js";

export interface ThreadLockOwnerRecord {
  readonly schemaVersion: 1;
  readonly threadId: ThreadId;
  readonly ownerToken: string;
  readonly ownerLabel: string;
  readonly generation: number;
  readonly pid: number;
  readonly acquiredAt: string;
}

export interface ThreadLockHandle {
  readonly owner: ThreadLockOwnerRecord;
  readonly threadDirectory: string;
  readonly directorySyncSupported: boolean;
  assertOwned(signal?: AbortSignal): Awaitable<void>;
  withMutation<T>(operation: () => Awaitable<T>, signal?: AbortSignal): Awaitable<T>;
  release(signal?: AbortSignal): Awaitable<void>;
}

export interface ThreadLockAcquireRequest {
  readonly threadId: ThreadId;
  readonly threadDirectory: string;
  readonly ownerLabel: string;
}

export type ThreadLockRepairEvidence =
  | {
      readonly kind: "recorded-owner-stopped";
      readonly confirmedStoppedPid: number;
    }
  | {
      // Retained as a rejected request kind: operator assertions alone cannot prove all writers stopped.
      readonly kind: "incomplete-acquisition";
      readonly confirmedNoWriterProcesses: true;
      readonly operatorReason: string;
    };

export interface ThreadLockRepairRequest {
  readonly threadDirectory: string;
  readonly evidence: ThreadLockRepairEvidence;
}

export interface ThreadLockRepairResult {
  readonly archivedLockPath: string;
}

export interface ThreadLockManager {
  acquire(request: ThreadLockAcquireRequest, signal?: AbortSignal): Awaitable<ThreadLockHandle>;
  repairAfterConfirmedStop?(
    request: ThreadLockRepairRequest,
    signal?: AbortSignal,
  ): Awaitable<ThreadLockRepairResult>;
}

export class ThreadLockHeldError extends Error {
  constructor(message = "Thread lock is already held", options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "ThreadLockHeldError";
  }
}

export class ThreadOwnershipLostError extends Error {
  constructor(message = "Thread lock ownership was lost", options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "ThreadOwnershipLostError";
  }
}
