import { lstatSync, opendirSync } from "node:fs";
import path from "node:path";

import { configurationHome } from "../config/config-files.js";
import { optionalStat } from "../fs/bounded-file.js";
import { parseRuleMarkdown, readRuleFileBytes, type UserRuleReadFailure } from "./rule-file-read.js";

/**
 * Scans the user-layer rules directory `<home>/.nexora/rules/*.md` (ADR-0051).
 *
 * Each `.md` file is one rule. Unlike the single `AGENTS.md` project-instructions
 * file (which follows a leaf symlink once), the directory is scanned strictly:
 * symlinks, non-regular files (devices, FIFOs, sockets, directories), non-UTF-8
 * files and hidden (dot-prefixed) files are skipped. The scan is bounded and
 * deterministic:
 *
 * - at most `maximumUserRuleFiles` files are read, names sorted so the result
 *   does not depend on readdir order; anything beyond the cap is ignored and
 *   reported as `too_many_files`;
 * - each file is bounded to `maximumUserRuleFileBytes` (32 KiB) and skipped
 *   whole, never truncated, when over the limit.
 *
 * Nothing in this module throws to its caller. A missing, empty or unreadable
 * directory simply yields no entries, and a bad file yields a skip reason.
 */

export const userRuleDirectoryName = "rules";

/** At most this many `.md` files are read from the rules directory (ADR-0051). */
export const maximumUserRuleFiles = 8;

export interface UserRuleDirectoryEntry {
  /**
   * Resolved fragment name: the frontmatter `name` (no `.md`) when present,
   * otherwise the file name including the `.md` extension (e.g. `code-style.md`).
   */
  readonly name: string;
  /** Optional frontmatter `description`; metadata only, not injected this phase. */
  readonly description?: string;
  /** Rule body: the frontmatter-stripped text when present, otherwise the whole file. */
  readonly content: string;
  readonly bytes: number;
}

/** Reasons a rule file was skipped whole; "missing" never appears here because it is directory-level. */
export type UserRuleSkipReason =
  | "too_large"
  | "not_utf8"
  | "unsafe_file"
  | "unreadable"
  | "too_many_files"
  | "disabled"
  | "name_too_long"
  | "invalid_frontmatter";

export interface UserRuleDirectoryResult {
  readonly entries: readonly UserRuleDirectoryEntry[];
  readonly skipped: readonly UserRuleSkipReason[];
}

/**
 * Resolves the rules directory path, or null when the home directory cannot be
 * resolved (missing, unsafe, or not a user-owned directory).
 */
export function userRuleDirectoryPath(homeDirectory: string): string | null {
  try {
    const home = configurationHome(homeDirectory);
    return path.join(home, ".nexora", userRuleDirectoryName);
  } catch {
    return null;
  }
}

const EMPTY_RESULT: UserRuleDirectoryResult = { entries: [], skipped: [] };

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Hidden files only (dot-prefixed); the `.md` suffix filter already drops editor backups like `x.md~`. */
function isHidden(name: string): boolean {
  return name.startsWith(".");
}

function listDirectoryNames(directory: string): string[] | null {
  let handle: ReturnType<typeof opendirSync>;
  try {
    handle = opendirSync(directory);
  } catch {
    return null;
  }
  const names: string[] = [];
  try {
    for (;;) {
      const entry = handle.readSync();
      if (entry === null) break;
      names.push(entry.name);
    }
  } finally {
    handle.closeSync();
  }
  return names.sort(compareNames);
}

export function readUserRuleDirectory(homeDirectory: string): UserRuleDirectoryResult {
  const dirPath = userRuleDirectoryPath(homeDirectory);
  if (dirPath === null) return EMPTY_RESULT;

  let stat;
  try {
    stat = optionalStat(dirPath);
  } catch {
    return { entries: [], skipped: ["unreadable"] };
  }
  if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
    // No rules directory, or a link/file at its place: nothing to inject.
    return EMPTY_RESULT;
  }

  const names = listDirectoryNames(dirPath);
  if (names === null) return { entries: [], skipped: ["unreadable"] };

  const entries: UserRuleDirectoryEntry[] = [];
  const skipped: UserRuleSkipReason[] = [];
  let considered = 0;
  let overflowReported = false;

  for (const name of names) {
    if (isHidden(name) || !name.endsWith(".md")) continue;
    // A `.md` candidate beyond the cap is ignored, in sorted order, and reported once.
    if (considered >= maximumUserRuleFiles) {
      if (!overflowReported) {
        skipped.push("too_many_files");
        overflowReported = true;
      }
      continue;
    }
    considered += 1;

    const filePath = path.join(dirPath, name);
    let before;
    try {
      before = lstatSync(filePath);
    } catch {
      skipped.push("unreadable");
      continue;
    }
    // Symlinks and non-regular files are skipped silently, never followed or opened.
    if (before.isSymbolicLink() || !before.isFile()) continue;

    const read = readRuleFileBytes(filePath, before);
    if (!read.ok) {
      // A non-regular file is a silent skip (it cannot become a rule, and it is
      // already filtered above); the other reasons are recorded. "missing" is a
      // directory-level result and cannot occur for a listed entry.
      if (read.reason === "too_large" || read.reason === "not_utf8" ||
        read.reason === "unsafe_file" || read.reason === "unreadable") {
        skipped.push(read.reason);
      }
      continue;
    }
    // An optional frontmatter block can rename the rule, disable it, or add
    // metadata; a structurally invalid block or over-long name skips the rule.
    const parsed = parseRuleMarkdown(read.content, name);
    if (!parsed.ok) {
      skipped.push(parsed.code);
      continue;
    }
    if (!parsed.value.enabled) {
      skipped.push("disabled");
      continue;
    }
    entries.push({
      name: parsed.value.name,
      ...(parsed.value.description === undefined ? {} : { description: parsed.value.description }),
      content: parsed.value.body,
      bytes: read.bytes,
    });
  }

  return { entries, skipped };
}
