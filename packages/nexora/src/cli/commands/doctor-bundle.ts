import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { defaultLogDirectory } from "../../adapters/logging/ndjson-file-logger.js";
import { projectLogRecord } from "../../application/observability/log-policy.js";
import { isLogLevel } from "../../ports/logger.js";

export const doctorBundleSchemaVersion = 1;
const maxBundleRecords = 200;
const maxBundleBytes = 262_144;
const maxLogFiles = 3;
const maxTailBytes = 131_072;
const maxLineChars = 8_192;

export interface DoctorBundleSource {
  readonly version: string;
  readonly checks: readonly unknown[];
  readonly configuration: Readonly<Record<string, unknown>> | null;
  readonly environment: Readonly<Record<string, unknown>>;
  readonly now: Date;
}

export interface CollectedBundleLogs {
  readonly records: readonly unknown[];
  readonly truncated: boolean;
}

/**
 * Reads the newest local log files and re-projects every record for the
 * `doctor-bundle` audience. The on-disk record is already redacted for
 * `local-log`; this second hop drops identifiers and non-allowlisted fields so
 * a shared bundle cannot carry Thread or Turn identity.
 */
export function collectBundleLogs(homeDirectory: string): CollectedBundleLogs {
  const directory = defaultLogDirectory(homeDirectory);
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".log")).sort().reverse().slice(0, maxLogFiles);
  } catch {
    return { records: [], truncated: false };
  }
  const records: unknown[] = [];
  let truncated = false;
  let bytes = 0;
  for (const name of names) {
    for (const line of tailLines(path.join(directory, name))) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        truncated = true;
        continue;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const record = parsed as Record<string, unknown>;
      const level = record["level"];
      const event = record["event"];
      if (!isLogLevel(level) || typeof event !== "string") continue;
      const projected = projectLogRecord(record, "doctor-bundle", level);
      if (projected === null) continue;
      const size = Buffer.byteLength(JSON.stringify(projected), "utf8") + 1;
      if (records.length >= maxBundleRecords || bytes + size > maxBundleBytes) {
        truncated = true;
        break;
      }
      records.push(projected);
      bytes += size;
    }
    if (truncated) break;
  }
  records.reverse();
  return { records, truncated };
}

/** Last complete `maxTailBytes` of a file, oldest line first. */
function tailLines(file: string): string[] {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxTailBytes);
    const buffer = Buffer.allocUnsafe(length);
    readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString("utf8");
    const lines = text.split("\n");
    // The first line may be cut by the tail window; a cut JSON line fails to
    // parse and is skipped, which is safer than repairing it.
    if (length < size) lines.shift();
    return lines.filter((line) => line.length > 0 && line.length <= maxLineChars);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* the read failure is already reported as no logs */ }
    }
  }
}

export function buildDoctorBundle(source: DoctorBundleSource, logs: CollectedBundleLogs): Readonly<Record<string, unknown>> {
  return {
    protocol: "nexora.doctor.bundle",
    schemaVersion: doctorBundleSchemaVersion,
    createdAt: source.now.toISOString(),
    version: source.version,
    environment: source.environment,
    configuration: source.configuration,
    checks: source.checks,
    logs: logs.records,
    logsTruncated: logs.truncated,
  };
}

export interface WrittenBundle {
  readonly bytes: number;
}

/** Writes the bundle with private permissions; the caller reports the failure code. */
export function writeDoctorBundle(filePath: string, bundle: Readonly<Record<string, unknown>>): WrittenBundle {
  const text = `${JSON.stringify(bundle, null, 2)}\n`;
  writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600, flag: "w" });
  return { bytes: Buffer.byteLength(text, "utf8") };
}

/** Reads a small JSON file with a byte cap; returns null when it is too large. */
export function readBoundedJson(filePath: string, maxBytes: number): unknown | null {
  let text: string;
  try {
    if (!statSync(filePath).isFile() || statSync(filePath).size > maxBytes) return null;
    text = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
