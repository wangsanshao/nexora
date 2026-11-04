import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { assertRegularFileIfExists, assertStateDirectory, projectionDatabasePath } from "../../adapters/persistence/state-directory.js";
import { SafeCredentialProvider } from "../../adapters/credentials/safe-credential-provider.js";
import { nodeVersionSatisfies, parseStateDirArgs, writeReport, type CommandIo } from "./shared.js";

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  readonly id: string;
  readonly status: DoctorStatus;
  readonly detail: string;
}

/**
 * Read-only diagnostics. Every check is deterministic, reports only paths and
 * local metadata, and never resolves credentials or opens/migrates a database.
 */
export async function runDoctorCommand(args: readonly string[], io: CommandIo, environment: Readonly<Record<string, string | undefined>> = process.env): Promise<number> {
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
    } catch {
      checks.push({ id: "state-dir", status: "fail", detail: describe() });
    }
  }

  if (existsSync(stateRoot)) {
    const threadsRoot = path.join(stateRoot, "threads");
    if (!existsSync(threadsRoot)) {
      checks.push({ id: "storage", status: "warn", detail: "no Thread journal yet" });
    } else {
      try {
        checks.push({ id: "storage", status: "ok", detail: `${readdirSync(threadsRoot).length} thread(s)` });
      } catch {
        checks.push({ id: "storage", status: "fail", detail: describe() });
      }
    }
  }

  if (existsSync(stateRoot)) {
    try {
      const database = projectionDatabasePath(stateRoot);
      assertRegularFileIfExists(database, "Projection database");
      checks.push({ id: "projection", status: "warn", detail: existsSync(database)
        ? "present; not opened by read-only diagnostics" : "missing; rebuilt on first use" });
    } catch {
      checks.push({ id: "projection", status: "warn", detail: `unavailable: ${describe()}` });
    }
  }

  const tuiRuntime = new URL("../../tui/app.js", import.meta.url);
  checks.push({
    id: "tui-runtime",
    status: existsSync(tuiRuntime) ? "ok" : "warn",
    detail: existsSync(tuiRuntime) ? "bundled" : "missing; 'nexora tui' will fail closed",
  });

  const credential = new SafeCredentialProvider({ env: environment }).status("openai");
  checks.push({ id: "credential", status: credential.status === "available" ? "ok" : "warn", detail: credential.status });
  checks.push({ id: "keychain", status: "warn", detail: credential.keychain });
  const ok = checks.every((check) => check.status !== "fail");
  writeReport(io, { type: "doctor", ok, checks });
  return ok ? 0 : 1;
}

function describe(): string {
  return "diagnostic_check_unavailable";
}
