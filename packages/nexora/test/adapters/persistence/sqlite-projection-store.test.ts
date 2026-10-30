import { describe, expect, it } from "vitest";

import {
  ProjectionStoreQueueFullError,
  ProjectionStoreTerminalFailureError,
  SqliteProjectionStore,
  type ProjectionWorkerHandle,
  type ProjectionWorkerFactoryOptions,
} from "../../../src/adapters/persistence/sqlite-projection-store.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../../domain/record-fixture.js";

interface RecordedMessage {
  readonly id: number;
  readonly type: string;
  readonly threadId?: string;
  readonly records?: readonly unknown[];
  readonly confirmedThrough?: number;
  readonly limit?: number;
}

class FakeProjectionWorker implements ProjectionWorkerHandle {
  readonly messages: RecordedMessage[] = [];
  terminated = false;
  onPost: (message: RecordedMessage) => void = () => undefined;
  readonly #messageListeners = new Set<(message: unknown) => void>();
  readonly #errorListeners = new Set<(error: Error) => void>();
  readonly #exitListeners = new Set<(code: number) => void>();

  postMessage(message: unknown): void {
    const recorded = message as RecordedMessage;
    this.messages.push(recorded);
    if (recorded.type === "close") {
      this.emit({ id: recorded.id, ok: true, result: { closed: true } });
      return;
    }
    this.onPost(recorded);
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.#messageListeners.add(listener);
    return () => this.#messageListeners.delete(listener);
  }

  onError(listener: (error: Error) => void): () => void {
    this.#errorListeners.add(listener);
    return () => this.#errorListeners.delete(listener);
  }

  onExit(listener: (code: number) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  async terminate(): Promise<void> {
    this.terminated = true;
  }

  emit(message: unknown): void {
    for (const listener of this.#messageListeners) listener(message);
  }

  fail(error: Error): void {
    for (const listener of this.#errorListeners) listener(error);
  }

  exit(code: number): void {
    for (const listener of this.#exitListeners) listener(code);
  }
}

async function openWith(worker: FakeProjectionWorker, options: { readonly queueCapacity?: number } = {}): Promise<SqliteProjectionStore> {
  let created: FakeProjectionWorker | null = null;
  const opening = SqliteProjectionStore.open({
    databasePath: "/tmp/nexora-projection-test.sqlite",
    ...(options.queueCapacity === undefined ? {} : { queueCapacity: options.queueCapacity }),
    workerFactory: (factoryOptions: ProjectionWorkerFactoryOptions) => {
      expect(factoryOptions.databasePath).toBe("/tmp/nexora-projection-test.sqlite");
      created = worker;
      return worker;
    },
  });
  await Promise.resolve();
  if (!created) throw new Error("worker factory was not invoked");
  worker.emit({ type: "ready", protocolVersion: 1, diagnostics: { schemaVersion: 1, journalMode: "wal", foreignKeys: 1, busyTimeoutMs: 5_000 } });
  return await opening;
}

describe("SqliteProjectionStore", () => {
  it("waits for worker readiness and maps requests by id", async () => {
    const worker = new FakeProjectionWorker();
    worker.onPost = (message) => {
      if (message.type === "watermark") {
        worker.emit({ id: message.id, ok: true, result: { watermarkValue: 7 } });
      }
    };
    const store = await openWith(worker);

    await expect(store.getWatermark(FIXTURE_THREAD_ID)).resolves.toBe(7);
    expect(worker.messages[0]).toMatchObject({ type: "watermark", threadId: FIXTURE_THREAD_ID });
    await store.close();
    expect(worker.terminated).toBe(true);
  });

  it("rejects startup when the worker speaks another protocol version", async () => {
    const worker = new FakeProjectionWorker();
    const opening = SqliteProjectionStore.open({
      databasePath: "/tmp/nexora-projection-test.sqlite",
      workerFactory: () => worker,
    });
    await Promise.resolve();
    worker.emit({ type: "ready", protocolVersion: 2, diagnostics: { schemaVersion: 1, journalMode: "wal", foreignKeys: 1, busyTimeoutMs: 5_000 } });

    await expect(opening).rejects.toThrow("protocol version is unsupported");
  });

  it("rejects startup when the worker reports a fatal error", async () => {
    const worker = new FakeProjectionWorker();
    let created: FakeProjectionWorker | null = null;
    const opening = SqliteProjectionStore.open({
      databasePath: "/tmp/nexora-projection-test.sqlite",
      workerFactory: () => {
        created = worker;
        return worker;
      },
    });
    await Promise.resolve();
    expect(created).not.toBeNull();
    worker.emit({ type: "fatal", error: { code: "projection_schema_newer", message: "schema is newer" } });

    await expect(opening).rejects.toThrow("projection_schema_newer: schema is newer");
  });

  it("rejects startup when the worker crashes before ready", async () => {
    const worker = new FakeProjectionWorker();
    const opening = SqliteProjectionStore.open({
      databasePath: "/tmp/nexora-projection-test.sqlite",
      workerFactory: () => worker,
    });
    await Promise.resolve();
    worker.fail(new Error("worker boom"));

    await expect(opening).rejects.toThrow("Projection worker crashed");
  });

  it("bounds the queued job count", async () => {
    const worker = new FakeProjectionWorker();
    const store = await openWith(worker, { queueCapacity: 1 });
    const pending = store.getWatermark(FIXTURE_THREAD_ID);

    await expect(store.getWatermark(FIXTURE_THREAD_ID)).rejects.toBeInstanceOf(ProjectionStoreQueueFullError);
    const request = worker.messages.at(-1)!;
    worker.emit({ id: request.id, ok: true, result: { watermarkValue: 0 } });
    await pending;
    await store.close();
  });

  it("turns a worker crash into a sticky terminal failure", async () => {
    const worker = new FakeProjectionWorker();
    const store = await openWith(worker);
    const pending = store.readThread(FIXTURE_THREAD_ID);

    worker.fail(new Error("worker boom"));

    await expect(pending).rejects.toBeInstanceOf(ProjectionStoreTerminalFailureError);
    await expect(store.getWatermark(FIXTURE_THREAD_ID)).rejects.toThrow("Projection worker crashed");
    await store.close();
    expect(worker.terminated).toBe(true);
  });

  it("turns an unexpected worker exit into a sticky terminal failure", async () => {
    const worker = new FakeProjectionWorker();
    const store = await openWith(worker);
    const pending = store.getWatermark(FIXTURE_THREAD_ID);

    worker.exit(1);

    await expect(pending).rejects.toThrow("exited unexpectedly with code 1");
    await expect(store.applyConfirmed([], 0)).rejects.toThrow("exited unexpectedly with code 1");
  });

  it("sends an empty apply batch without touching the worker", async () => {
    const worker = new FakeProjectionWorker();
    const store = await openWith(worker);

    await store.applyConfirmed([], 0);
    expect(worker.messages).toHaveLength(0);
    await store.close();
  });

  it("forwards search options and returns worker results", async () => {
    const worker = new FakeProjectionWorker();
    const response = { results: [], truncated: false };
    worker.onPost = (message) => {
      if (message.type === "search") {
        worker.emit({ id: message.id, ok: true, result: { search: response } });
      }
    };
    const store = await openWith(worker);

    await expect(store.searchThreads({ query: "hello", limit: 3, maxMatchesPerThread: 2 })).resolves.toEqual(response);
    expect(worker.messages[0]).toMatchObject({ type: "search", query: "hello", limit: 3, maxMatchesPerThread: 2 });
    await store.close();
  });

  it("forwards Thread deletion and returns the worker result", async () => {
    const worker = new FakeProjectionWorker();
    worker.onPost = (message) => {
      if (message.type === "delete") {
        worker.emit({ id: message.id, ok: true, result: { deleted: true } });
      }
    };
    const store = await openWith(worker);

    await expect(store.deleteThread(FIXTURE_THREAD_ID)).resolves.toBe(true);
    expect(worker.messages[0]).toMatchObject({ type: "delete", threadId: FIXTURE_THREAD_ID });
    await store.close();
  });

  it("forwards the list limit and returns worker summaries", async () => {
    const worker = new FakeProjectionWorker();
    const summary = {
      threadId: "thread-1",
      watermark: 3,
      updatedAtMs: 5,
      lifecycle: "active",
      activeTurnId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    worker.onPost = (message) => {
      if (message.type === "list") {
        worker.emit({ id: message.id, ok: true, result: { summaries: [summary] } });
      }
    };
    const store = await openWith(worker);

    await expect(store.listThreads({ limit: 5 })).resolves.toEqual([summary]);
    expect(worker.messages[0]).toMatchObject({ type: "list", limit: 5 });
    await store.close();
  });

  it("forwards confirmed batches and reports worker failures", async () => {
    const worker = new FakeProjectionWorker();
    worker.onPost = (message) => {
      if (message.type === "apply") {
        worker.emit({ id: message.id, ok: false, error: { code: "projection_sequence_gap", message: "gap" } });
      }
    };
    const store = await openWith(worker);
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });

    await expect(store.applyConfirmed([record], 1)).rejects.toThrow("projection_sequence_gap: gap");
    await store.close();
  });

  it("rejects calls after close", async () => {
    const worker = new FakeProjectionWorker();
    const store = await openWith(worker);

    await store.close();

    await expect(store.getWatermark(FIXTURE_THREAD_ID)).rejects.toThrow("closed");
    await expect(store.rebuild(FIXTURE_THREAD_ID, [])).rejects.toThrow("closed");
  });
});
