import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

import type { ThreadId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import type {
  ListThreadsOptions,
  ProjectionStore,
  SearchThreadsOptions,
  ThreadProjectionSnapshot,
  ThreadProjectionSummary,
  ThreadSearchResponse,
} from "../../ports/projection-store.js";
import {
  projectionWorkerProtocolVersion,
  type ProjectionWorkerResponse,
  type ProjectionWorkerResult,
} from "./sqlite-projection-worker-protocol.js";

export interface ProjectionWorkerHandle {
  postMessage(message: unknown): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onError(listener: (error: Error) => void): () => void;
  onExit(listener: (code: number) => void): () => void;
  terminate(): Promise<void>;
}

export interface ProjectionWorkerFactoryOptions {
  readonly databasePath: string;
  readonly busyTimeoutMs: number;
  readonly workerUrl: URL;
}

export type ProjectionWorkerFactory = (options: ProjectionWorkerFactoryOptions) => ProjectionWorkerHandle;

export interface SqliteProjectionStoreOptions {
  readonly databasePath: string;
  readonly busyTimeoutMs?: number;
  readonly queueCapacity?: number;
  readonly startupTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly workerUrl?: URL;
  /** Test seam for deterministic worker-failure coverage; defaults to a real worker_threads Worker. */
  readonly workerFactory?: ProjectionWorkerFactory;
}

export class ProjectionStoreQueueFullError extends Error {
  constructor() {
    super("Projection store queue is full");
    this.name = "ProjectionStoreQueueFullError";
  }
}

export class ProjectionStoreTerminalFailureError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "ProjectionStoreTerminalFailureError";
  }
}

/**
 * Resolves the compiled worker next to this module, falling back to the package
 * dist build when the adapter runs from TypeScript source (tests, tsx, dev).
 */
export function resolveProjectionWorkerUrl(moduleUrl: string | URL = import.meta.url): URL {
  const sibling = new URL("./sqlite-projection-worker.js", moduleUrl);
  if (existsSync(sibling)) {
    return sibling;
  }
  return new URL("../../../dist/adapters/persistence/sqlite-projection-worker.js", moduleUrl);
}

const defaultBusyTimeoutMs = 5_000;
const defaultQueueCapacity = 64;
const defaultStartupTimeoutMs = 10_000;
const defaultShutdownTimeoutMs = 5_000;

interface PendingRequest {
  readonly resolve: (result: ProjectionWorkerResult) => void;
  readonly reject: (error: Error) => void;
}

interface ReadyWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

/**
 * Async ProjectionStore facade over a single persistence worker. The worker owns
 * the only SQLite connection; this adapter never opens one on the main thread.
 *
 * The journal barrier remains the durability source of truth: callers must only
 * pass barrier-confirmed records, and SQLite never grants durability by itself.
 */
export class SqliteProjectionStore implements ProjectionStore {
  readonly #databasePath: string;
  readonly #busyTimeoutMs: number;
  readonly #queueCapacity: number;
  readonly #startupTimeoutMs: number;
  readonly #shutdownTimeoutMs: number;
  readonly #workerUrl: URL;
  readonly #workerFactory: ProjectionWorkerFactory;
  readonly #pending = new Map<number, PendingRequest>();
  #handle: ProjectionWorkerHandle | null = null;
  #ready: ReadyWaiter | null = null;
  #terminalFailure: ProjectionStoreTerminalFailureError | null = null;
  #closing = false;
  #closed = false;
  #nextRequestId = 1;
  #pendingJobs = 0;
  #tail: Promise<unknown> = Promise.resolve();

  private constructor(options: SqliteProjectionStoreOptions) {
    this.#databasePath = options.databasePath;
    this.#busyTimeoutMs = options.busyTimeoutMs ?? defaultBusyTimeoutMs;
    this.#queueCapacity = options.queueCapacity ?? defaultQueueCapacity;
    this.#startupTimeoutMs = options.startupTimeoutMs ?? defaultStartupTimeoutMs;
    this.#shutdownTimeoutMs = options.shutdownTimeoutMs ?? defaultShutdownTimeoutMs;
    this.#workerUrl = options.workerUrl ?? resolveProjectionWorkerUrl();
    this.#workerFactory = options.workerFactory ?? createThreadWorker;
  }

  static async open(options: SqliteProjectionStoreOptions): Promise<SqliteProjectionStore> {
    if (!Number.isSafeInteger(options.busyTimeoutMs ?? defaultBusyTimeoutMs) || (options.busyTimeoutMs ?? defaultBusyTimeoutMs) <= 0) {
      throw new RangeError("busyTimeoutMs must be a positive safe integer");
    }
    if (!Number.isSafeInteger(options.queueCapacity ?? defaultQueueCapacity) || (options.queueCapacity ?? defaultQueueCapacity) <= 0) {
      throw new RangeError("queueCapacity must be a positive safe integer");
    }
    const store = new SqliteProjectionStore(options);
    await store.#start();
    return store;
  }

  getWatermark(threadId: ThreadId): Promise<number> {
    return this.#enqueue(async () => {
      const result = await this.#request({ type: "watermark", threadId });
      if (!("watermarkValue" in result)) {
        throw new ProjectionStoreTerminalFailureError("Projection worker returned an unexpected watermark result");
      }
      return result.watermarkValue;
    });
  }

  applyConfirmed(records: readonly ThreadRecord[], confirmedThrough: number): Promise<void> {
    return this.#enqueue(async () => {
      if (records.length === 0) {
        return;
      }
      await this.#request({ type: "apply", threadId: records[0]!.threadId, records, confirmedThrough });
    });
  }

  rebuild(threadId: ThreadId, records: readonly ThreadRecord[]): Promise<void> {
    return this.#enqueue(async () => {
      await this.#request({ type: "rebuild", threadId, records });
    });
  }

  searchThreads(options: SearchThreadsOptions): Promise<ThreadSearchResponse> {
    return this.#enqueue(async () => {
      const result = await this.#request({
        type: "search",
        query: options.query,
        limit: options.limit ?? 20,
        maxMatchesPerThread: options.maxMatchesPerThread ?? 5,
      });
      if (!("search" in result)) {
        throw new ProjectionStoreTerminalFailureError("Projection worker returned an unexpected search result");
      }
      return result.search;
    });
  }

  deleteThread(threadId: ThreadId): Promise<boolean> {
    return this.#enqueue(async () => {
      const result = await this.#request({ type: "delete", threadId });
      if (!("deleted" in result)) {
        throw new ProjectionStoreTerminalFailureError("Projection worker returned an unexpected delete result");
      }
      return result.deleted;
    });
  }

  readThread(threadId: ThreadId): Promise<ThreadProjectionSnapshot | null> {
    return this.#enqueue(async () => {
      const result = await this.#request({ type: "read", threadId });
      return "snapshot" in result ? result.snapshot : null;
    });
  }

  listThreads(options: ListThreadsOptions = {}): Promise<readonly ThreadProjectionSummary[]> {
    return this.#enqueue(async () => {
      const result = await this.#request({ type: "list", ...(options.limit === undefined ? {} : { limit: options.limit }) });
      if (!("summaries" in result)) {
        throw new ProjectionStoreTerminalFailureError("Projection worker returned an unexpected list result");
      }
      return result.summaries;
    });
  }

  async diagnostics(): Promise<{ readonly schemaVersion: number; readonly journalMode: string }> {
    const result = await this.#enqueue(async () => this.#request({ type: "diagnostics" }));
    if (!("diagnostics" in result)) {
      throw new ProjectionStoreTerminalFailureError("Projection worker returned an unexpected diagnostics result");
    }
    return { schemaVersion: result.diagnostics.schemaVersion, journalMode: result.diagnostics.journalMode };
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    if (this.#closing) {
      await this.#tail;
      return;
    }
    this.#closing = true;
    try {
      await this.#tail;
      if (this.#terminalFailure || !this.#handle) {
        return;
      }
      try {
        await Promise.race([
          this.#request({ type: "close" }),
          delay(this.#shutdownTimeoutMs).then(() => {
            throw new ProjectionStoreTerminalFailureError("Projection worker did not acknowledge shutdown");
          }),
        ]);
      } catch {
        // Shutdown is best-effort after a terminal failure; the handle is terminated below.
      }
    } finally {
      this.#closed = true;
      const handle = this.#handle;
      this.#handle = null;
      this.#rejectPending(new ProjectionStoreTerminalFailureError("Projection store is closed"));
      await handle?.terminate().catch(() => undefined);
    }
  }

  async #start(): Promise<void> {
    let handle: ProjectionWorkerHandle;
    try {
      handle = this.#workerFactory({
        databasePath: this.#databasePath,
        busyTimeoutMs: this.#busyTimeoutMs,
        workerUrl: this.#workerUrl,
      });
    } catch (error) {
      throw this.#failTerminal(new ProjectionStoreTerminalFailureError("Projection worker failed to start", { cause: error }));
    }
    this.#handle = handle;
    handle.onError((error) => {
      this.#failTerminal(new ProjectionStoreTerminalFailureError("Projection worker crashed", { cause: error }));
    });
    handle.onExit((code) => {
      if (!this.#closing) {
        this.#failTerminal(new ProjectionStoreTerminalFailureError(`Projection worker exited unexpectedly with code ${code}`));
      }
    });
    handle.onMessage((message) => this.#onMessage(message));
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.#ready = null;
          reject(new ProjectionStoreTerminalFailureError("Projection worker did not become ready"));
        }, this.#startupTimeoutMs);
        timer.unref?.();
        this.#ready = {
          resolve: () => { clearTimeout(timer); resolve(); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        };
      });
    } catch (error) {
      this.#failTerminal(error instanceof ProjectionStoreTerminalFailureError ? error : new ProjectionStoreTerminalFailureError("Projection worker failed to start", { cause: error }));
      await handle.terminate().catch(() => undefined);
      throw this.#terminalFailure!;
    }
  }

  #onMessage(message: unknown): void {
    if (typeof message !== "object" || message === null) {
      this.#failTerminal(new ProjectionStoreTerminalFailureError("Projection worker sent an invalid message"));
      return;
    }
    if ("type" in message) {
      const control = message as { type?: unknown; protocolVersion?: unknown; error?: { code?: unknown; message?: unknown } };
      if (control.type === "ready") {
        const waiter = this.#ready;
        this.#ready = null;
        if (control.protocolVersion !== projectionWorkerProtocolVersion) {
          const error = this.#failTerminal(new ProjectionStoreTerminalFailureError("Projection worker protocol version is unsupported"));
          waiter?.reject(error);
          return;
        }
        waiter?.resolve();
        return;
      }
      if (control.type === "fatal") {
        const failure = control.error;
        const code = typeof failure?.code === "string" ? failure.code : "projection_failure";
        const detail = typeof failure?.message === "string" ? failure.message : "Projection worker failed to start";
        this.#failTerminal(new ProjectionStoreTerminalFailureError(`${code}: ${detail}`));
        return;
      }
      // Diagnostics are intentionally not surfaced on the protocol stream.
      return;
    }
    const response = message as ProjectionWorkerResponse;
    if (typeof response.id !== "number" || typeof response.ok !== "boolean") {
      this.#failTerminal(new ProjectionStoreTerminalFailureError("Projection worker response is invalid"));
      return;
    }
    const pending = this.#pending.get(response.id);
    if (!pending) {
      return;
    }
    this.#pending.delete(response.id);
    if (response.ok) {
      pending.resolve(response.result);
      return;
    }
    pending.reject(new ProjectionStoreTerminalFailureError(`${response.error.code}: ${response.error.message}`));
  }

  #request(message: ProjectionRequestInput): Promise<ProjectionWorkerResult> {
    const terminal = this.#terminalFailure;
    if (terminal) {
      return Promise.reject(terminal);
    }
    const handle = this.#handle;
    if (!handle) {
      return Promise.reject(new ProjectionStoreTerminalFailureError("Projection store is closed"));
    }
    const id = this.#nextRequestId++;
    const request = { protocolVersion: projectionWorkerProtocolVersion, ...message, id };
    return new Promise<ProjectionWorkerResult>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try {
        handle.postMessage(request);
      } catch (error) {
        this.#pending.delete(id);
        reject(this.#failTerminal(new ProjectionStoreTerminalFailureError("Projection worker postMessage failed", { cause: error })));
      }
    });
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#terminalFailure) {
      return Promise.reject(this.#terminalFailure);
    }
    if (this.#closing || this.#closed) {
      return Promise.reject(new ProjectionStoreTerminalFailureError("Projection store is closed"));
    }
    if (this.#pendingJobs >= this.#queueCapacity) {
      return Promise.reject(new ProjectionStoreQueueFullError());
    }
    this.#pendingJobs += 1;
    const run = this.#tail.then(operation);
    this.#tail = run.then(() => undefined, () => undefined);
    return run.finally(() => {
      this.#pendingJobs -= 1;
    });
  }

  #failTerminal(error: ProjectionStoreTerminalFailureError): ProjectionStoreTerminalFailureError {
    if (!this.#terminalFailure) {
      this.#terminalFailure = error;
    }
    const waiter = this.#ready;
    this.#ready = null;
    waiter?.reject(this.#terminalFailure);
    this.#rejectPending(this.#terminalFailure);
    return this.#terminalFailure;
  }

  #rejectPending(error: Error): void {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const request of pending) {
      request.reject(error);
    }
  }
}

type ProjectionRequestInput =
  | { readonly type: "apply"; readonly threadId: ThreadId; readonly records: readonly ThreadRecord[]; readonly confirmedThrough: number }
  | { readonly type: "rebuild"; readonly threadId: ThreadId; readonly records: readonly ThreadRecord[] }
  | { readonly type: "watermark"; readonly threadId: ThreadId }
  | { readonly type: "read"; readonly threadId: ThreadId }
  | { readonly type: "list"; readonly limit?: number }
  | { readonly type: "delete"; readonly threadId: ThreadId }
  | { readonly type: "search"; readonly query: string; readonly limit: number; readonly maxMatchesPerThread: number }
  | { readonly type: "diagnostics" }
  | { readonly type: "close" };

function createThreadWorker(options: ProjectionWorkerFactoryOptions): ProjectionWorkerHandle {
  const worker = new Worker(options.workerUrl, {
    workerData: { databasePath: options.databasePath, busyTimeoutMs: options.busyTimeoutMs },
  });
  return {
    postMessage: (message) => worker.postMessage(message),
    onMessage(listener) {
      worker.on("message", listener);
      return () => worker.off("message", listener);
    },
    onError(listener) {
      worker.on("error", listener);
      return () => worker.off("error", listener);
    },
    onExit(listener) {
      worker.on("exit", listener);
      return () => worker.off("exit", listener);
    },
    async terminate() {
      await worker.terminate();
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
