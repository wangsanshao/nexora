export type DriverId = "better-sqlite3" | "node:sqlite";

export type SqlValue = number | string | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

export function validateParams(params: readonly SqlValue[]): void {
  for (const value of params) {
    validateValue(value);
  }
}

export function validateRow(row: Record<string, unknown> | undefined): SqlRow | undefined {
  if (row === undefined) {
    return undefined;
  }

  for (const value of Object.values(row)) {
    validateValue(value);
  }
  return row as SqlRow;
}

function validateValue(value: unknown): asserts value is SqlValue {
  if (value === null || typeof value === "string" || value instanceof Uint8Array) {
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new RangeError(`SQLite integer exceeds the safe JavaScript range: ${value}`);
    }
    return;
  }
  throw new TypeError(`Unsupported SQLite value: ${String(value)}`);
}

export interface SyncStatement {
  all(...params: readonly SqlValue[]): readonly SqlRow[];
  get(...params: readonly SqlValue[]): SqlRow | undefined;
  run(...params: readonly SqlValue[]): unknown;
}

export interface SyncConnection {
  close(): void;
  exec(sql: string): void;
  prepare(sql: string): SyncStatement;
}

export interface DriverValidationResult {
  busyTimeout: number;
  candidate: DriverId;
  foreignKeys: number;
  journalMode: string;
  migrationRolledBack: boolean;
  projectionRolledBack: boolean;
  schemaVersion: number;
  sqliteVersion: string;
  threadCount: number;
  watermark: number;
  workerClosed: boolean;
}
