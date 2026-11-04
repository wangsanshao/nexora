import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { defaultLogBounds, type LogBounds } from "../../domain/log-record.js";
import {
  isLogLevel,
  logLevelRank,
  nullLogger,
  type LogFields,
  type LogLevel,
  type Logger,
} from "../../ports/logger.js";
import { redactLogRecord } from "./redaction.js";

export type LogLevelSetting = LogLevel | "off";

export interface FileLogOptions {
  readonly directory: string;
  readonly invocationId: string;
  readonly level: LogLevelSetting;
  readonly now?: () => Date;
  /** Hard cap for one invocation's file; further records are dropped. */
  readonly maxFileBytes?: number;
  /** Files kept in the directory, including the one being written. */
  readonly maxFiles?: number;
  readonly bounds?: LogBounds;
}

export interface LogDiagnostics {
  readonly enabled: boolean;
  readonly code: string | null;
  readonly written: number;
  readonly droppedForCap: number;
  readonly file: string | null;
}

export interface FileLogger {
  readonly logger: Logger;
  diagnostics(): LogDiagnostics;
  close(): void;
}

export const defaultMaxLogFileBytes = 1_048_576;
export const defaultMaxLogFiles = 20;
const maximumInvocationIdChars = 64;
const logFilePattern = /^\d{8}T\d{9}Z-[A-Za-z0-9._-]{1,64}\.log$/;

/** `NEXORA_LOG_LEVEL` is a log concern only; project config cannot set it. */
export function parseLogLevel(value: string | undefined): LogLevelSetting {
  if (value === undefined || value === "") return "off";
  if (value === "off") return "off";
  return isLogLevel(value) ? value : "off";
}

export function defaultLogDirectory(homeDirectory: string = homedir()): string {
  return path.join(homeDirectory, ".nexora", "logs");
}

function safeInvocationId(invocationId: string): string {
  const cleaned = invocationId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, maximumInvocationIdChars);
  return cleaned.length > 0 ? cleaned : "invocation";
}

/** `2026-11-04T10:00:00.123Z` -> `20261104T100000123Z`; sortable and glob-safe. */
function stamp(now: Date): string {
  return now.toISOString().replace(/[-:.]/g, "");
}

function disabled(code: string | null, file: string | null): FileLogger {
  const diagnostics: LogDiagnostics = { enabled: false, code, written: 0, droppedForCap: 0, file };
  return { logger: nullLogger, diagnostics: () => diagnostics, close: () => undefined };
}

/**
 * Opens an invocation-scoped NDJSON log file.
 *
 * Failure is never fatal: an unsafe directory, an unwritable path or a full
 * disk disables the sink and records a fixed code for diagnostics. Writes stop
 * at the per-file cap instead of rotating, so one invocation cannot displace
 * another's evidence.
 */
export function createFileLogger(options: FileLogOptions): FileLogger {
  const maxFileBytes = options.maxFileBytes ?? defaultMaxLogFileBytes;
  const maxFiles = options.maxFiles ?? defaultMaxLogFiles;
  const bounds = options.bounds ?? defaultLogBounds;
  const now = options.now ?? (() => new Date());
  const minimum = options.level;
  if (minimum === "off") return disabled(null, null);

  let prepared: { readonly directory: string; readonly file: string } | null;
  try {
    prepared = prepareDirectory(options.directory, safeInvocationId(options.invocationId), maxFiles, now());
  } catch {
    return disabled("log_directory_unavailable", null);
  }
  if (prepared === null) return disabled("log_directory_unsafe", null);

  const { directory, file } = prepared;
  let fd: number | null = null;
  let size = 0;
  let written = 0;
  let droppedForCap = 0;
  let failure: string | null = null;

  const open = (): boolean => {
    if (fd !== null) return true;
    try {
      fd = openSync(file, "a", 0o600);
      size = fstatSync(fd).size;
      return true;
    } catch {
      failure = "log_file_unavailable";
      return false;
    }
  };

  const emit = (level: LogLevel, event: string, bindings: Readonly<Record<string, unknown>>, fields: LogFields, error: unknown): void => {
    if (failure !== null || logLevelRank(level) < logLevelRank(minimum)) return;
    if (typeof event !== "string" || event.length === 0 || event.length > 128) return;
    const at = now().toISOString();
    const redacted = redactLogRecord({ time: at, level, event, bindings, fields, error }, bounds);
    const line = `${JSON.stringify({ time: at, ...redacted.record })}\n`;
    const bytes = Buffer.byteLength(line, "utf8");
    if (size + bytes > maxFileBytes) {
      droppedForCap += 1;
      return;
    }
    if (!open()) return;
    try {
      writeSync(fd!, line);
      size += bytes;
      written += 1;
    } catch {
      failure = "log_write_failed";
    }
  };

  const base = (bindings: Readonly<Record<string, unknown>>): Logger => Object.freeze({
    child: (extra: LogFields) => base(Object.freeze({ ...bindings, ...extra })),
    debug: (event: string, fields?: LogFields) => emit("debug", event, bindings, fields ?? {}, undefined),
    info: (event: string, fields?: LogFields) => emit("info", event, bindings, fields ?? {}, undefined),
    warn: (event: string, fields?: LogFields) => emit("warn", event, bindings, fields ?? {}, undefined),
    error: (event: string, fields?: LogFields, error?: unknown) => emit("error", event, bindings, fields ?? {}, error),
  });

  return {
    logger: base(Object.freeze({ invocationId: options.invocationId })),
    diagnostics: () => ({
      enabled: failure === null,
      code: failure,
      written,
      droppedForCap,
      file,
    }),
    close: () => {
      if (fd === null) return;
      try { closeSync(fd); } catch { /* closing a failed descriptor cannot be recovered */ }
      fd = null;
    },
  };
}

/**
 * Verifies the directory is a real, private directory and applies retention.
 * Returns null for a directory we must not write into.
 */
function prepareDirectory(
  directory: string,
  invocationId: string,
  maxFiles: number,
  now: Date,
): { readonly directory: string; readonly file: string } | null {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    // A shared log directory would expose ids and codes to other accounts.
    return null;
  }
  applyRetention(directory, Math.max(1, maxFiles) - 1);
  return { directory, file: path.join(directory, `${stamp(now)}-${invocationId}.log`) };
}

function applyRetention(directory: string, keep: number): void {
  let entries: string[];
  try {
    entries = readdirSync(directory).filter((name) => logFilePattern.test(name));
  } catch {
    return;
  }
  entries.sort();
  for (const name of entries.slice(0, Math.max(0, entries.length - keep))) {
    try { rmSync(path.join(directory, name), { force: true }); } catch { /* retention is best effort */ }
  }
}
