import { parentPort, workerData } from "node:worker_threads";

import type { DriverId, DriverValidationResult, SyncConnection } from "./driver-contract.js";
import { validateConnection } from "./validation.js";

interface WorkerInput {
  candidate: DriverId;
  databasePath: string;
}

const input = workerData as WorkerInput;
let connection: SyncConnection | undefined;

try {
  if (input.candidate === "node:sqlite") {
    const { openNodeSqlite } = await import("./node-sqlite-driver.js");
    connection = openNodeSqlite(input.databasePath);
  } else {
    const { openBetterSqlite3 } = await import("./better-sqlite3-driver.js");
    connection = openBetterSqlite3(input.databasePath);
  }
  const validation = validateConnection(input.candidate, connection);
  connection.close();
  connection = undefined;

  const result: DriverValidationResult = {
    ...validation,
    workerClosed: true,
  };
  parentPort?.postMessage({ ok: true, result });
} catch (error) {
  connection?.close();
  parentPort?.postMessage({
    ok: false,
    error: error instanceof Error ? { message: error.message, stack: error.stack } : { message: String(error) },
  });
  process.exitCode = 1;
}
