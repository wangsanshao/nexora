import { DatabaseSync } from "node:sqlite";

import {
  validateParams,
  validateRow,
  type SqlRow,
  type SqlValue,
  type SyncConnection,
} from "./driver-contract.js";

export function openNodeSqlite(databasePath: string): SyncConnection {
  const database = new DatabaseSync(databasePath);

  return {
    close: () => database.close(),
    exec: (sql) => database.exec(sql),
    prepare: (sql) => {
      const statement = database.prepare(sql);

      return {
        all: (...params: readonly SqlValue[]) => {
          validateParams(params);
          return statement.all(...params).map((row) => validateRow(row) as SqlRow);
        },
        get: (...params: readonly SqlValue[]) => {
          validateParams(params);
          return validateRow(statement.get(...params));
        },
        run: (...params: readonly SqlValue[]) => {
          validateParams(params);
          return statement.run(...params);
        },
      };
    },
  };
}
