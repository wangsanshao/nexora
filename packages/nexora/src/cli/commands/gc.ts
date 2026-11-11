import { existsSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

import { assertStateDirectory } from "../../adapters/persistence/state-directory.js";
import type { SqliteProjectionStore } from "../../adapters/persistence/sqlite-projection-store.js";
import { runThreadGc } from "../../application/maintenance/thread-gc.js";
import { formatCliError } from "../output.js";
import { openCliProjection } from "../surface.js";
import type { CliIo, CliRunOptions } from "../types.js";

export async function runGcCommand(args: readonly string[], io: CliIo, options: CliRunOptions): Promise<number> {
  let stateRoot = process.env.NEXORA_STATE_DIR ?? path.join(tmpdir(), "nexora-stage2-state");
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--state-dir") {
      const value = args[++index];
      if (!value || value.includes("\0")) {
        io.stderr.write("--state-dir requires a valid path\n");
        return 2;
      }
      stateRoot = path.resolve(value);
    } else {
      io.stderr.write("Unknown gc option\n");
      return 2;
    }
  }
  if (!existsSync(stateRoot)) {
    io.stdout.write(`${gcReport({ dryRun, truncated: false, threadsScanned: 0, threadsDeleted: [], projectionRowsReconciled: 0, skippedLocked: [], artifactsDeleted: 0, artifactBytesReclaimed: 0, lockEvidenceRemoved: 0 })}\n`);
    return 0;
  }
  try {
    assertStateDirectory(stateRoot);
  } catch (error) {
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  let projection: SqliteProjectionStore | null = null;
  try {
    projection = await openCliProjection(stateRoot, io, options);
  } catch {
    io.stderr.write("Projection: unavailable (sqlite_projection_unavailable)\n");
    return 1;
  }
  try {
    const report = await runThreadGc({ stateRoot, projectionStore: projection, dryRun });
    io.stdout.write(`${gcReport(report)}\n`);
    return 0;
  } catch (error) {
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  } finally {
    await projection.close().catch(() => undefined);
  }
}

function gcReport(report: {
  readonly dryRun: boolean;
  readonly truncated: boolean;
  readonly threadsScanned: number;
  readonly threadsDeleted: readonly string[];
  readonly projectionRowsReconciled: number;
  readonly skippedLocked: readonly string[];
  readonly artifactsDeleted: number;
  readonly artifactBytesReclaimed: number;
  readonly lockEvidenceRemoved: number;
}): string {
  return JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "gc",
    ...report,
  });
}
