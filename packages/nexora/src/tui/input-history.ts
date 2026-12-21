/**
 * Persistent TUI input history: a zero-dependency in-memory ring of submitted
 * composer text that mirrors itself to a private JSON file.
 *
 * File format (version 1):
 *   { "version": 1, "entries": ["oldest", "...", "newest"] }
 *
 * Durability and failure posture:
 * - Loading is synchronous and best-effort. A missing, unreadable, malformed,
 *   wrong-version, structurally invalid, or oversized file degrades to an empty
 *   history instead of throwing into the TUI.
 * - Saving uses an atomic replace: a 0600 temp file in the target directory,
 *   full write + fsync, then rename over the destination. Every filesystem
 *   error is swallowed so memory stays authoritative and the caller never
 *   crashes (e.g. read-only directory or a target path that is a directory).
 * - Reads are capped at `MAX_INPUT_HISTORY_FILE_BYTES` and checked with fstat
 *   before buffering, so a huge or non-regular file cannot exhaust memory.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

/** Default number of retained entries (oldest dropped first). */
export const DEFAULT_INPUT_HISTORY_MAX_ENTRIES = 100;

/**
 * Default maximum length of one stored entry, measured in UTF-16 code units
 * (`String.prototype.slice`). Longer input is truncated to this length.
 */
export const DEFAULT_INPUT_HISTORY_MAX_ENTRY_CHARS = 32_768;

/** Upper bound on bytes read from disk before parsing; larger files are ignored. */
export const MAX_INPUT_HISTORY_FILE_BYTES = 16 * 1024 * 1024;

/** On-disk schema version written and accepted by this module. */
export const INPUT_HISTORY_FILE_VERSION = 1;

export interface InputHistoryOptions {
  /** JSON file path; when omitted the store stays in memory only. */
  readonly filePath?: string;
  /** Maximum retained entries; positive integer, defaults to 100. */
  readonly maxEntries?: number;
  /** Maximum entry length in UTF-16 code units; positive integer, defaults to 32768. */
  readonly maxEntryChars?: number;
}

function assertPositiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

/**
 * Normalizes one entry: trims surrounding whitespace, then truncates to
 * `maxEntryChars` UTF-16 code units. Returns `undefined` when nothing remains.
 */
function normalizeEntry(text: string, maxEntryChars: number): string | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length > maxEntryChars ? trimmed.slice(0, maxEntryChars) : trimmed;
}

/** Applies trim/blank-drop/truncation, then consecutive dedupe and newest-N eviction. */
function normalizeEntries(
  raw: readonly string[],
  maxEntries: number,
  maxEntryChars: number,
): string[] {
  const result: string[] = [];
  for (const item of raw) {
    const normalized = normalizeEntry(item, maxEntryChars);
    if (normalized === undefined) continue;
    if (result.length > 0 && result[result.length - 1] === normalized) continue;
    result.push(normalized);
    if (result.length > maxEntries) result.shift();
  }
  return result;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readFileBounded(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_RDONLY);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_INPUT_HISTORY_FILE_BYTES) return undefined;
    if (stats.size === 0) return "";
    const buffer = Buffer.allocUnsafe(stats.size);
    let offset = 0;
    while (offset < stats.size) {
      const read = readSync(fd, buffer, offset, stats.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close failures */
      }
    }
  }
}

function parseHistory(
  text: string | undefined,
  maxEntries: number,
  maxEntryChars: number,
): string[] {
  if (text === undefined || text.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || parsed.version !== INPUT_HISTORY_FILE_VERSION) return [];
  const entries = parsed.entries;
  if (!Array.isArray(entries)) return [];
  if (!entries.every((entry): entry is string => typeof entry === "string")) return [];
  return normalizeEntries(entries, maxEntries, maxEntryChars);
}

/** Atomic write: 0600 temp file in the same directory, fsync, then rename. Never throws. */
function persistAtomically(filePath: string, entries: readonly string[]): void {
  const directory = path.dirname(filePath);
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let fd: number | undefined;
  try {
    const data = Buffer.from(
      `${JSON.stringify({ version: INPUT_HISTORY_FILE_VERSION, entries })}\n`,
      "utf8",
    );
    fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    let written = 0;
    while (written < data.length) {
      const count = writeSync(fd, data, written, data.length - written);
      if (count <= 0) throw new Error("short write");
      written += count;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, filePath);
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close failures */
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      /* the temp file may not have been created */
    }
  }
}

/**
 * In-memory input history with optional best-effort atomic JSON persistence.
 */
export class InputHistoryStore {
  readonly #filePath: string | undefined;
  readonly #maxEntries: number;
  readonly #maxEntryChars: number;
  #entries: string[];

  constructor(options: InputHistoryOptions = {}) {
    this.#filePath = options.filePath;
    this.#maxEntries = assertPositiveInteger(
      "maxEntries",
      options.maxEntries ?? DEFAULT_INPUT_HISTORY_MAX_ENTRIES,
    );
    this.#maxEntryChars = assertPositiveInteger(
      "maxEntryChars",
      options.maxEntryChars ?? DEFAULT_INPUT_HISTORY_MAX_ENTRY_CHARS,
    );
    this.#entries = [];
    if (this.#filePath !== undefined) {
      this.#entries = parseHistory(
        readFileBounded(this.#filePath),
        this.#maxEntries,
        this.#maxEntryChars,
      );
    }
  }

  /** History entries ordered oldest to newest as an immutable snapshot copy. */
  entries(): readonly string[] {
    return [...this.#entries];
  }

  /**
   * Records one submitted input after trimming (blank input is ignored).
   * Consecutive duplicates collapse to one entry; the oldest entries are
   * evicted past `maxEntries`; oversized entries are truncated to
   * `maxEntryChars` UTF-16 code units. Persistence failures never throw and
   * never roll back the in-memory update.
   */
  record(text: string): void {
    const normalized = normalizeEntry(text, this.#maxEntryChars);
    if (normalized === undefined) return;
    const last = this.#entries[this.#entries.length - 1];
    if (last === normalized) return;
    this.#entries.push(normalized);
    if (this.#entries.length > this.#maxEntries) {
      this.#entries = this.#entries.slice(this.#entries.length - this.#maxEntries);
    }
    if (this.#filePath !== undefined) {
      persistAtomically(this.#filePath, this.#entries);
    }
  }
}
