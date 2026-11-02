import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { assertStateDirectory } from "../../adapters/persistence/state-directory.js";
import { openProductionThreadProjection } from "../../adapters/persistence/production-thread-storage.js";
import { nodeVersionSatisfies, parseStateDirArgs, writeReport, type CommandIo } from "./shared.js";

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  readonly id: string;
  readonly status: DoctorStatus;
  readonly detail: string;
}

/**
 * Read-only diagnostics. Every check is deterministic, reports only paths and
 * booleans, and never reads credential values.
 */
export async function runDoctorCommand(args: readonly string[], io: CommandIo): Promise<number> {
  const parsed = parseStateDirArgs(args);
  if (!parsed.ok) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const stateRoot = parsed.stateRoot;
  const checks: DoctorCheck[] = [];

  checks.push({
    id: "node",
    status: nodeVersionSatisfies(process.versions.node) ? "ok" : "fail",
    detail: `${process.version} (requires >=22.13.1)`,
  });

  checks.push({ id: "platform", status: "ok", detail: `${process.platform}/${process.arch}` });

  if (!existsSync(stateRoot)) {
    checks.push({ id: "state-dir", status: "warn", detail: "missing; created on first use" });
  } else {
    try {
      const result = assertStateDirectory(stateRoot);
      const permissive = result.mode !== null && (result.mode & 0o077) !== 0;
      checks.push({
        id: "state-dir",
        status: permissive ? "warn" : "ok",
        detail: permissive ? `mode ${result.mode?.toString(8) ?? "unknown"} allows group/other access` : "private",
      });
    } catch (error) {
      checks.push({ id: "state-dir", status: "fail", detail: describe(error) });
    }
  }

  if (existsSync(stateRoot)) {
    const threadsRoot = path.join(stateRoot, "threads");
    if (!existsSync(threadsRoot)) {
      checks.push({ id: "storage", status: "warn", detail: "no Thread journal yet" });
    } else {
      try {
        checks.push({ id: "storage", status: "ok", detail: `${readdirSync(threadsRoot).length} thread(s)` });
      } catch (error) {
        checks.push({ id: "storage", status: "fail", detail: describe(error) });
      }
    }
  }

  if (existsSync(stateRoot)) {
    try {
      const projection = await openProductionThreadProjection({ stateRoot });
      await projection.close();
      checks.push({ id: "projection", status: "ok", detail: "opened and closed" });
    } catch (error) {
      checks.push({ id: "projection", status: "warn", detail: `unavailable: ${describe(error)}` });
    }
  }

  const tuiRuntime = new URL("../../tui/app.js", import.meta.url);
  checks.push({
    id: "tui-runtime",
    status: existsSync(tuiRuntime) ? "ok" : "warn",
    detail: existsSync(tuiRuntime) ? "bundled" : "missing; 'nexora tui' will fail closed",
  });

  const ok = checks.every((check) => check.status !== "fail");
  writeReport(io, { type: "doctor", ok, checks });
  return ok ? 0 : 1;
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200);
  return String(error).slice(0, 200);
}
