/**
 * Composer `@` file mentions: trigger parsing, bounded project scan, filtering
 * and picker row formatting.
 *
 * Everything the TUI needs to draw and resolve the mention picker lives here as
 * pure functions (apart from the read-only directory scan). The scanner never
 * reads file contents, never follows symlinks and stops at fixed file-count and
 * depth bounds so a huge repository cannot stall the composer.
 */
import { readdirSync, type Dirent } from "node:fs";
import path from "node:path";

import type { ComposerState } from "./composer.js";
import { displayWidth, truncateToColumns } from "./status.js";

/** Maximum rows shown in the mention popup at once; the rest scroll. */
export const maxMentionRows = 8;

/** Default cap on files returned by `scanMentionFiles`. */
export const defaultMentionMaxFiles = 200;

/** Default directory recursion depth (root entries are depth 0). */
export const defaultMentionMaxDepth = 4;

/**
 * Directory names skipped by the project scan. Hidden directories (leading
 * `.`, which covers `.git`, `.cache`, `.next`, ...) are skipped as well.
 */
export const mentionIgnoredDirectories: readonly string[] = Object.freeze([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  "venv",
  "__pycache__",
]);

const imageExtensions = /\.(?:png|jpe?g|webp)$/iu;

/** True when `filePath` names a supported image by extension (PNG/JPEG/WebP). */
export function isSupportedImagePath(filePath: string): boolean {
  return imageExtensions.test(filePath);
}

/** The active `@query` mention token containing the composer cursor. */
export interface MentionTrigger {
  /** UTF-16 offset of the `@` that starts the token. */
  readonly start: number;
  /** UTF-16 offset just past the whole token (next whitespace or text end). */
  readonly end: number;
  /** Text typed after `@` up to the cursor; filters the candidate list. */
  readonly query: string;
}

function isWhitespace(character: string | undefined): boolean {
  return character === undefined || /\s/u.test(character);
}

/**
 * Finds the `@query` token at the composer cursor.
 *
 * A trigger only counts when the `@` starts a token: it must be at the start of
 * the composer/a line or immediately after whitespace, so `user@example.com`
 * and `(@handle` never open the picker. Composer text whose first non-space
 * character is `/` is owned by the slash-command candidates, so it never
 * triggers a mention.
 */
export function mentionTrigger(text: string, cursorInput: number): MentionTrigger | null {
  if (text.trimStart().startsWith("/")) return null;
  const cursor = Math.max(0, Math.min(text.length, Number.isFinite(cursorInput) ? Math.trunc(cursorInput) : text.length));
  let start = cursor;
  while (start > 0 && !isWhitespace(text[start - 1])) start -= 1;
  if (text[start] !== "@") return null;
  let end = cursor;
  while (end < text.length && !isWhitespace(text[end])) end += 1;
  return { start, end, query: text.slice(start + 1, cursor) };
}

export interface MentionScanOptions {
  /** Hard cap on returned files; defaults to `defaultMentionMaxFiles`. */
  readonly maxFiles?: number;
  /** Maximum directory depth below `root`; defaults to `defaultMentionMaxDepth`. */
  readonly maxDepth?: number;
  /** Extra directory names to skip on top of the built-in ignore list. */
  readonly ignoreDirectories?: readonly string[];
}

export interface MentionFile {
  /** POSIX-style path relative to the scanned project root. */
  readonly path: string;
  /** Absolute path on disk, used when attaching an image. */
  readonly absolutePath: string;
  /** True when the extension is PNG/JPEG/WebP; validation stays in `/attach`. */
  readonly isImage: boolean;
}

function shouldSkipDirectory(name: string, ignored: ReadonlySet<string>): boolean {
  return name.startsWith(".") || ignored.has(name);
}

function comparePaths(left: MentionFile, right: MentionFile): number {
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

/**
 * Bounded, read-only project scan for the mention picker. Only directory
 * entries and file names are read; file contents are never opened, symlinks are
 * not followed and hidden/nested build directories are skipped.
 */
export function scanMentionFiles(root: string, options: MentionScanOptions = {}): readonly MentionFile[] {
  const maxFiles = Math.max(0, Math.floor(options.maxFiles ?? defaultMentionMaxFiles));
  const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? defaultMentionMaxDepth));
  if (maxFiles === 0) return [];
  const ignored = new Set<string>([...mentionIgnoredDirectories, ...(options.ignoreDirectories ?? [])]);
  const resolvedRoot = path.resolve(root);
  const files: MentionFile[] = [];

  const walk = (directory: string, relativeDirectory: string, depth: number): void => {
    if (files.length >= maxFiles) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      // Dirent symlinks report neither isFile nor isDirectory, so they are
      // skipped and cannot escape the project root or form cycles.
      if (entry.isFile()) {
        const relativePath = relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`;
        files.push({
          path: relativePath,
          absolutePath: path.join(directory, entry.name),
          isImage: isSupportedImagePath(entry.name),
        });
      } else if (entry.isDirectory() && depth < maxDepth && !shouldSkipDirectory(entry.name, ignored)) {
        const relativePath = relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`;
        walk(path.join(directory, entry.name), relativePath, depth + 1);
      }
    }
  };

  walk(resolvedRoot, "", 0);
  return files.sort(comparePaths);
}

/**
 * Filters scanned files by a case-insensitive path substring. An empty query
 * returns every candidate in scan order.
 */
export function filterMentionFiles(
  files: readonly MentionFile[],
  query: string,
): readonly MentionFile[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return files;
  return files.filter((file) => file.path.toLowerCase().includes(needle));
}

/** Moves the mention highlight by `delta`, wrapping at both ends. */
export function moveMentionIndex(index: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return (((index + delta) % count) + count) % count;
}

/** Rows `[start, end)` visible in the mention popup viewport. */
export function mentionViewport(
  count: number,
  selected: number,
  max: number = maxMentionRows,
): { readonly start: number; readonly end: number } {
  if (count <= max) return { start: 0, end: count };
  const start = Math.min(Math.max(0, selected - Math.floor(max / 2)), count - max);
  return { start, end: start + max };
}

function padToWidth(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

/** One display row per visible mention candidate, truncated to `columns`. */
export function formatMentionRows(
  items: readonly MentionFile[],
  selected: number,
  columns: number,
): readonly string[] {
  const { start, end } = mentionViewport(items.length, selected);
  const visible = items.slice(start, end);
  const labels = visible.map((item) => `@${item.path}`);
  const labelWidth = Math.max(0, ...labels.map(displayWidth));
  return visible.map((item, offset) => {
    const tag = item.isImage ? "image" : "file";
    return truncateToColumns(
      `${start + offset === selected ? ">" : " "} ${padToWidth(labels[offset]!, labelWidth)}  ${tag}`,
      columns,
    );
  });
}

/** Single footer/hint line under the mention popup. */
export function formatMentionFooter(count: number, selected: number, columns: number): string {
  const hint = "Enter attach/insert · Tab insert · Esc cancel · ↑/↓ move";
  if (count <= maxMentionRows) return truncateToColumns(`  ${hint}`, columns);
  const { start, end } = mentionViewport(count, selected);
  return truncateToColumns(`  ${start + 1}-${end} of ${count} · ${hint}`, columns);
}

/**
 * Replaces the active mention token with the chosen completion: images are
 * removed from the composer (attached instead) and other files become an
 * `@path` reference followed by a space so the picker closes.
 */
export function applyMentionChoice(
  composer: ComposerState,
  trigger: MentionTrigger,
  item: MentionFile,
): ComposerState {
  const replacement = item.isImage ? "" : `@${item.path} `;
  const text = composer.text.slice(0, trigger.start) + replacement + composer.text.slice(trigger.end);
  return { text, cursor: trigger.start + replacement.length };
}
