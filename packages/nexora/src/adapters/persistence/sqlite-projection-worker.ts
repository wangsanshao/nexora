import { parentPort, workerData } from "node:worker_threads";

import { SqliteProjectionCore } from "./sqlite-projection-core.js";
import {
  handleProjectionWorkerRequest,
  parseProjectionWorkerRequest,
  projectionWorkerProtocolVersion,
  toProjectionWorkerFailure,
  type ProjectionWorkerResponse,
} from "./sqlite-projection-worker-protocol.js";

interface ProjectionWorkerData {
  readonly databasePath: string;
  readonly busyTimeoutMs?: number;
}

const data = workerData as ProjectionWorkerData;

installSqliteWarningFilter();

try {
  const core = await SqliteProjectionCore.open({
    databasePath: data.databasePath,
    ...(data.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: data.busyTimeoutMs }),
  });
  parentPort?.postMessage({ type: "ready", protocolVersion: projectionWorkerProtocolVersion, diagnostics: core.diagnostics() });
  parentPort?.on("message", (message: unknown) => {
    let response: ProjectionWorkerResponse;
    try {
      const request = parseProjectionWorkerRequest(message);
      response = { id: request.id, ok: true, result: handleProjectionWorkerRequest(core, request) };
    } catch (error) {
      const id = readMessageId(message);
      const failure = toProjectionWorkerFailure(error);
      if (id === null) {
        parentPort?.postMessage({ type: "fatal", error: failure });
        return;
      }
      response = { id, ok: false, error: failure };
    }
    parentPort?.postMessage(response);
    if (response.ok && "closed" in response.result) {
      core.close();
      parentPort?.close();
    }
  });
} catch (error) {
  parentPort?.postMessage({ type: "fatal", error: toProjectionWorkerFailure(error) });
  process.exitCode = 1;
}

function readMessageId(message: unknown): number | null {
  if (typeof message !== "object" || message === null) {
    return null;
  }
  const id = (message as { id?: unknown }).id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
}

// ADR-0018: keep the Node 22 node:sqlite ExperimentalWarning out of protocol
// output without silencing unrelated warnings.
function installSqliteWarningFilter(): void {
  const previous = process.listeners("warning");
  process.removeAllListeners("warning");
  process.on("warning", (warning: Error) => {
    if (warning.name === "ExperimentalWarning" && /sqlite/i.test(warning.message)) {
      parentPort?.postMessage({
        type: "diagnostic",
        level: "warn",
        code: "sqlite_experimental",
        message: "node:sqlite is experimental on this Node version",
      });
      return;
    }
    if (previous.length === 0) {
      process.stderr.write(`${warning.name ?? "Warning"}: ${warning.message}\n`);
      return;
    }
    for (const listener of previous) {
      listener(warning);
    }
  });
}
