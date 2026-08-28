import Database from "better-sqlite3";

import {
  validateParams,
  validateRow,
  type SqlRow,
  type SqlValue,
  type SyncConnection,
} from "./driver-contract.js";

export function openBetterSqlite3(databasePath: string): SyncConnection {
  const database = new Database(databasePath);

  return {
    close: () => database.close(),
    exec: (sql) => database.exec(sql),
    prepare: (sql) => {
      const statement = database.prepare<SqlValue[]>(sql);

      return {
        all: (...params: readonly SqlValue[]) => {
          validateParams(params);
          return statement.all(...params).map((row) => validateRow(row as Record<string, unknown>) as SqlRow);
        },
        get: (...params: readonly SqlValue[]) => {
          validateParams(params);
          return validateRow(statement.get(...params) as Record<string, unknown> | undefined);
        },
        run: (...params: readonly SqlValue[]) => {
          validateParams(params);
          return statement.run(...params);
        },
      };
    },
  };
}
