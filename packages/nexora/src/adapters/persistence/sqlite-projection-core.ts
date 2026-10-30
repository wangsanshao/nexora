import { chmodSync, existsSync, lstatSync } from "node:fs";

import type { ThreadId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import { cloneThreadState, ThreadRecordReducer } from "../../domain/reducer.js";
import type {
  ListThreadsOptions,
  SearchThreadsOptions,
  ThreadProjectionSnapshot,
  ThreadProjectionSummary,
  ThreadSearchResponse,
} from "../../ports/projection-store.js";
import { normalizeSearchOptions, searchThreadState } from "../../application/projection/thread-search.js";

export interface SqliteStatement {
  run(...parameters: readonly unknown[]): unknown;
  get(...parameters: readonly unknown[]): unknown;
  all(...parameters: readonly unknown[]): readonly unknown[];
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export interface SqliteProjectionCoreOptions {
  readonly databasePath: string;
  readonly busyTimeoutMs?: number;
  readonly now?: () => number;
}

export interface SqliteProjectionDiagnostics {
  readonly schemaVersion: number;
  readonly journalMode: string;
  readonly foreignKeys: number;
  readonly busyTimeoutMs: number;
}

const schemaVersion = 1;
const defaultListLimit = 100;
const maxListLimit = 500;
const defaultBusyTimeoutMs = 5_000;
const maxBatchRecords = 4_096;
const maxRecordBytes = 1024 * 1024;

export class ProjectionIntegrityError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "ProjectionIntegrityError";
    this.code = code;
  }
}

export class SqliteProjectionCore {
  readonly #database: SqliteDatabase;
  readonly #databasePath: string;
  readonly #now: () => number;
  readonly #reducers = new Map<ThreadId, { readonly watermark: number; readonly reducer: ThreadRecordReducer }>();
  #closed = false;

  private constructor(database: SqliteDatabase, databasePath: string, now: () => number) {
    this.#database = database;
    this.#databasePath = databasePath;
    this.#now = now;
  }

  static async open(options: SqliteProjectionCoreOptions): Promise<SqliteProjectionCore> {
    const busyTimeoutMs = options.busyTimeoutMs ?? defaultBusyTimeoutMs;
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs <= 0) {
      throw new RangeError("busyTimeoutMs must be a positive safe integer");
    }
    assertProjectionPathSafe(options.databasePath);
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(options.databasePath) as unknown as SqliteDatabase;
    const core = new SqliteProjectionCore(database, options.databasePath, options.now ?? Date.now);
    try {
      core.#configure(busyTimeoutMs);
      core.#migrate();
      core.#restrictFilePermissions();
      return core;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  getWatermark(threadId: ThreadId): number {
    this.#assertOpen();
    const row = this.#database.prepare("SELECT watermark FROM projection_thread WHERE thread_id = ?").get(threadId);
    if (row === undefined) {
      return 0;
    }
    return readSafeInteger(row, "watermark", "projection_watermark_invalid");
  }

  applyConfirmed(records: readonly ThreadRecord[], confirmedThrough: number): void {
    this.#assertOpen();
    assertSafeInteger(confirmedThrough, "confirmedThrough", "projection_confirmed_through_invalid");
    if (records.length === 0) {
      return;
    }
    if (records.length > maxBatchRecords) {
      throw new ProjectionIntegrityError("projection_batch_too_large", "Projection batch exceeds the configured record cap");
    }
    const threadId = records[0]!.threadId;
    for (const record of records) {
      if (record.threadId !== threadId) {
        throw new ProjectionIntegrityError("projection_thread_mismatch", "Projection batch must contain records from one Thread");
      }
      assertSafeInteger(record.recordSequence, "recordSequence", "projection_record_sequence_invalid");
      if (Buffer.byteLength(JSON.stringify(record), "utf8") > maxRecordBytes) {
        throw new ProjectionIntegrityError("projection_record_too_large", "Projection record exceeds the configured byte cap");
      }
    }
    const lastRecord = records.at(-1)!;
    if (lastRecord.recordSequence > confirmedThrough) {
      throw new ProjectionIntegrityError("projection_unconfirmed_record", "Projection cannot advance beyond confirmedThrough");
    }

    this.#transaction(() => {
      const watermark = this.getWatermark(threadId);
      const reducer = this.#reducerFor(threadId, watermark);
      records.forEach((record, index) => {
        const expected = watermark + index + 1;
        if (record.recordSequence !== expected) {
          throw new ProjectionIntegrityError(
            "projection_sequence_gap",
            `Projection expected recordSequence ${expected}; received ${record.recordSequence}`,
          );
        }
        reducer.apply(record);
      });
      // The parent row must exist before child rows satisfy the foreign key.
      this.#writeSnapshot(threadId, lastRecord.recordSequence, reducer);
      const insert = this.#database.prepare(
        "INSERT INTO projection_record (thread_id, record_sequence, record_json) VALUES (?, ?, ?)",
      );
      for (const record of records) {
        insert.run(threadId, record.recordSequence, JSON.stringify(record));
      }
      this.#reducers.set(threadId, { watermark: lastRecord.recordSequence, reducer });
    });
  }

  rebuild(threadId: ThreadId, records: readonly ThreadRecord[]): void {
    this.#assertOpen();
    for (const record of records) {
      if (record.threadId !== threadId) {
        throw new ProjectionIntegrityError("projection_thread_mismatch", "Rebuild records must belong to the requested Thread");
      }
      assertSafeInteger(record.recordSequence, "recordSequence", "projection_record_sequence_invalid");
    }
    this.#transaction(() => {
      this.#database.prepare("DELETE FROM projection_record WHERE thread_id = ?").run(threadId);
      this.#database.prepare("DELETE FROM projection_thread WHERE thread_id = ?").run(threadId);
      this.#reducers.delete(threadId);
    });
    if (records.length === 0) {
      return;
    }
    this.applyConfirmed(records, records.at(-1)!.recordSequence);
  }

  readThread(threadId: ThreadId): ThreadProjectionSnapshot | null {
    this.#assertOpen();
    const row = this.#database
      .prepare("SELECT watermark, state_json FROM projection_thread WHERE thread_id = ?")
      .get(threadId);
    if (row === undefined) {
      return null;
    }
    const watermark = readSafeInteger(row, "watermark", "projection_watermark_invalid");
    const stateJson = readString(row, "state_json", "projection_state_invalid");
    let state: unknown;
    try {
      state = JSON.parse(stateJson);
    } catch (error) {
      throw new ProjectionIntegrityError("projection_state_invalid", "Projection state is not valid JSON", { cause: error });
    }
    // Rehydrate validated StepSnapshot identity instead of trusting parsed JSON.
    return { threadId, watermark, state: cloneThreadState(state as ThreadProjectionSnapshot["state"]) };
  }

  deleteThread(threadId: ThreadId): boolean {
    this.#assertOpen();
    const removed = this.#transaction(() => {
      const result = this.#database.prepare("DELETE FROM projection_thread WHERE thread_id = ?").run(threadId);
      return readChangeCount(result);
    });
    this.#reducers.delete(threadId);
    // Keep WAL/SHM from retaining deleted rows after the transaction commits.
    this.#database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    return removed > 0;
  }

  searchThreads(options: SearchThreadsOptions): ThreadSearchResponse {
    this.#assertOpen();
    const { query, limit, maxMatchesPerThread } = normalizeSearchOptions(options);
    const scanLimit = 1_000;
    const rows = this.#database
      .prepare("SELECT thread_id, watermark, state_json FROM projection_thread ORDER BY updated_at_ms DESC, thread_id ASC LIMIT ?")
      .all(scanLimit);
    const results = [];
    for (const row of rows) {
      let state: ThreadProjectionSnapshot["state"];
      try {
        state = JSON.parse(readString(row, "state_json", "projection_state_invalid")) as ThreadProjectionSnapshot["state"];
      } catch (error) {
        if (error instanceof ProjectionIntegrityError) throw error;
        throw new ProjectionIntegrityError("projection_state_invalid", "Projection state is not valid JSON", { cause: error });
      }
      const matches = searchThreadState(state, query, maxMatchesPerThread);
      if (matches.length === 0) {
        continue;
      }
      results.push({
        threadId: readString(row, "thread_id", "projection_state_invalid") as ThreadId,
        watermark: readSafeInteger(row, "watermark", "projection_watermark_invalid"),
        matchCount: matches.length,
        matches,
      });
      if (results.length >= limit) {
        return { results, truncated: true };
      }
    }
    return { results, truncated: rows.length >= scanLimit };
  }

  listThreads(options: ListThreadsOptions = {}): readonly ThreadProjectionSummary[] {
    this.#assertOpen();
    const limit = options.limit ?? defaultListLimit;
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > maxListLimit) {
      throw new ProjectionIntegrityError("projection_list_limit_invalid", `limit must be a positive safe integer no greater than ${maxListLimit}`);
    }
    const rows = this.#database
      .prepare("SELECT thread_id, watermark, updated_at_ms, state_json FROM projection_thread ORDER BY updated_at_ms DESC, thread_id ASC LIMIT ?")
      .all(limit);
    return rows.map((row) => {
      const stateJson = readString(row, "state_json", "projection_state_invalid");
      let state: unknown;
      try {
        state = JSON.parse(stateJson);
      } catch (error) {
        throw new ProjectionIntegrityError("projection_state_invalid", "Projection state is not valid JSON", { cause: error });
      }
      const thread = (state as ThreadProjectionSnapshot["state"] | null)?.thread;
      if (!thread || typeof thread !== "object") {
        throw new ProjectionIntegrityError("projection_state_invalid", "Projection state has no Thread metadata");
      }
      return {
        threadId: readString(row, "thread_id", "projection_state_invalid") as ThreadId,
        watermark: readSafeInteger(row, "watermark", "projection_watermark_invalid"),
        updatedAtMs: readSafeInteger(row, "updated_at_ms", "projection_updated_at_invalid"),
        lifecycle: thread.lifecycle,
        activeTurnId: thread.activeTurnId,
        createdAt: thread.createdAt,
        archivedAt: thread.archivedAt,
      };
    });
  }

  diagnostics(): SqliteProjectionDiagnostics {
    this.#assertOpen();
    return {
      schemaVersion: readSafeInteger(this.#database.prepare("PRAGMA user_version").get(), "user_version", "projection_schema_invalid"),
      journalMode: String(readRowField(this.#database.prepare("PRAGMA journal_mode").get(), "journal_mode", "projection_pragma_invalid")),
      foreignKeys: readSafeInteger(this.#database.prepare("PRAGMA foreign_keys").get(), "foreign_keys", "projection_pragma_invalid"),
      busyTimeoutMs: readSafeInteger(this.#database.prepare("PRAGMA busy_timeout").get(), "timeout", "projection_pragma_invalid"),
    };
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#reducers.clear();
    this.#database.close();
  }

  #configure(busyTimeoutMs: number): void {
    this.#database.exec("PRAGMA journal_mode = WAL");
    this.#database.exec("PRAGMA foreign_keys = ON");
    this.#database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    const journalMode = String(readRowField(this.#database.prepare("PRAGMA journal_mode").get(), "journal_mode", "projection_pragma_invalid"));
    if (journalMode.toLowerCase() !== "wal") {
      throw new ProjectionIntegrityError("projection_wal_unavailable", "SQLite projection requires WAL journal mode");
    }
    if (readSafeInteger(this.#database.prepare("PRAGMA foreign_keys").get(), "foreign_keys", "projection_pragma_invalid") !== 1) {
      throw new ProjectionIntegrityError("projection_foreign_keys_unavailable", "SQLite projection requires foreign keys");
    }
    if (readSafeInteger(this.#database.prepare("PRAGMA busy_timeout").get(), "timeout", "projection_pragma_invalid") !== busyTimeoutMs) {
      throw new ProjectionIntegrityError("projection_busy_timeout_unavailable", "SQLite projection requires the configured busy timeout");
    }
  }

  #migrate(): void {
    const current = readSafeInteger(this.#database.prepare("PRAGMA user_version").get(), "user_version", "projection_schema_invalid");
    if (current > schemaVersion) {
      throw new ProjectionIntegrityError("projection_schema_newer", "SQLite projection schema is newer than this runtime");
    }
    if (current === schemaVersion) {
      return;
    }
    this.#transaction(() => {
      if (current === 0) {
        this.#database.exec(`
          CREATE TABLE projection_thread (
            thread_id TEXT PRIMARY KEY,
            watermark INTEGER NOT NULL CHECK (watermark >= 0),
            state_json TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL
          );
          CREATE TABLE projection_record (
            thread_id TEXT NOT NULL,
            record_sequence INTEGER NOT NULL CHECK (record_sequence > 0),
            record_json TEXT NOT NULL,
            PRIMARY KEY (thread_id, record_sequence),
            FOREIGN KEY (thread_id) REFERENCES projection_thread(thread_id) ON DELETE CASCADE
          );
        `);
      }
      this.#database.exec(`PRAGMA user_version = ${schemaVersion}`);
    });
  }

  #restrictFilePermissions(): void {
    for (const suffix of ["", "-wal", "-shm"]) {
      const filePath = `${this.#databasePath}${suffix}`;
      if (existsSync(filePath)) {
        chmodSync(filePath, 0o600);
      }
    }
  }

  #reducerFor(threadId: ThreadId, watermark: number): ThreadRecordReducer {
    const cached = this.#reducers.get(threadId);
    if (cached && cached.watermark === watermark) {
      return cached.reducer;
    }
    const reducer = new ThreadRecordReducer();
    if (watermark > 0) {
      const rows = this.#database
        .prepare("SELECT record_json FROM projection_record WHERE thread_id = ? ORDER BY record_sequence")
        .all(threadId);
      for (const row of rows) {
        let record: ThreadRecord;
        try {
          record = JSON.parse(readString(row, "record_json", "projection_record_invalid")) as ThreadRecord;
        } catch (error) {
          throw new ProjectionIntegrityError("projection_record_invalid", "Projection record is not valid JSON", { cause: error });
        }
        reducer.apply(record);
      }
    }
    this.#reducers.set(threadId, { watermark, reducer });
    return reducer;
  }

  #writeSnapshot(threadId: ThreadId, watermark: number, reducer: ThreadRecordReducer): void {
    this.#database
      .prepare(
        `INSERT INTO projection_thread (thread_id, watermark, state_json, updated_at_ms) VALUES (?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET watermark = excluded.watermark,
           state_json = excluded.state_json, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(threadId, watermark, JSON.stringify(cloneThreadState(reducer.state())), this.#now());
  }

  #transaction<T>(operation: () => T): T {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new ProjectionIntegrityError("projection_closed", "SQLite projection is closed");
    }
  }
}

/** Refuses a database path that is a symlink or a non-regular existing file. */
export function assertProjectionPathSafe(databasePath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    const filePath = `${databasePath}${suffix}`;
    if (!existsSync(filePath)) {
      continue;
    }
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new ProjectionIntegrityError("projection_symlink_not_allowed", "Projection database path must not be a symlink");
    }
    if (!stat.isFile()) {
      throw new ProjectionIntegrityError("projection_path_invalid", "Projection database path must be a regular file");
    }
  }
}

function assertSafeInteger(value: unknown, label: string, code: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ProjectionIntegrityError(code, `${label} must be a non-negative safe integer`);
  }
}

function readChangeCount(result: unknown): number {
  if (typeof result !== "object" || result === null || !("changes" in result)) {
    return 0;
  }
  const changes = (result as { changes?: unknown }).changes;
  return typeof changes === "number" && Number.isSafeInteger(changes) && changes >= 0 ? changes : 0;
}

function readRowField(row: unknown, field: string, code: string): unknown {
  if (typeof row !== "object" || row === null || !(field in row)) {
    throw new ProjectionIntegrityError(code, `SQLite row is missing ${field}`);
  }
  return (row as Record<string, unknown>)[field];
}

function readSafeInteger(row: unknown, field: string, code: string): number {
  const value = readRowField(row, field, code);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ProjectionIntegrityError(code, `SQLite ${field} must be a non-negative safe integer`);
  }
  return value;
}

function readString(row: unknown, field: string, code: string): string {
  const value = readRowField(row, field, code);
  if (typeof value !== "string") {
    throw new ProjectionIntegrityError(code, `SQLite ${field} must be a string`);
  }
  return value;
}
