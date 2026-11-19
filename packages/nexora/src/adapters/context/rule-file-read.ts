import { type Stats } from "node:fs";

import { sanitizeDisplayText } from "../../application/commands/text.js";
import { BoundedReadError, decodeStrictUtf8, readCheckedFile } from "../fs/bounded-file.js";

/**
 * Shared bounded-read primitives for the user-layer rule sources (ADR-0051):
 * the single project-instructions file `AGENTS.md` and the `rules/*.md`
 * directory. Both are trusted because they live in the user's private
 * `~/.nexora` directory and are owned by the current user. They share one byte
 * ceiling and one "skip whole, never truncate" failure model: a bad rule file
 * must never fail a Turn, it only means that rule fragment is not injected.
 *
 * The `rules/*.md` files may additionally carry an optional frontmatter block
 * (ADR-0051 §2b); `parseRuleMarkdown` below is the pure parser for that block.
 * `AGENTS.md` has no frontmatter and is never parsed.
 */

/**
 * Single-file byte ceiling (ADR-0051). Chosen to match the Codex project-file
 * default (`project_doc_max_bytes = 32768`) and the runtime `maxFragmentBytes`
 * (32 KiB), so a rule that fits the file limit also fits one snapshot fragment.
 * A file above this limit is skipped whole, never truncated.
 */
export const maximumUserRuleFileBytes = 32 * 1_024;

export type UserRuleReadFailure =
  | "missing"
  | "too_large"
  | "not_utf8"
  | "not_regular_file"
  | "unsafe_file"
  | "unreadable";

export type UserRuleReadResult =
  | { readonly ok: true; readonly content: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: UserRuleReadFailure };

class RuleFileError extends Error {
  constructor(readonly reason: UserRuleReadFailure) {
    super(reason);
    this.name = "RuleFileError";
  }
}

const isPosix = process.platform !== "win32";

function currentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/** Owned by this user and not writable by everyone; trivially true on Windows, where ACLs apply. */
function ownedAndNotWorldWritable(stat: Stats): boolean {
  if (!isPosix) return true;
  const uid = currentUid();
  if (uid === null || stat.uid !== uid) return false;
  return (stat.mode & 0o002) === 0;
}

/**
 * Reads a rule file whose resolved path (`target`) and `lstat` result are
 * already known. The caller resolves leaf symlinks (or rejects them) before
 * calling. Reading is bounded (size and bytes) and revalidated before opening,
 * on the descriptor and after reading (bounded-file.ts), and requires strict
 * UTF-8. Every failure is a reason code, never a throw to the caller.
 */
export function readRuleFileBytes(target: string, before: Stats): UserRuleReadResult {
  try {
    const bytes = readCheckedFile(target, before, (stat) => {
      if (!stat.isFile() || stat.isSymbolicLink()) throw new RuleFileError("not_regular_file");
      if (stat.size > maximumUserRuleFileBytes) throw new RuleFileError("too_large");
      if (!ownedAndNotWorldWritable(stat)) throw new RuleFileError("unsafe_file");
    });
    let content: string;
    try {
      content = decodeStrictUtf8(bytes);
    } catch {
      return { ok: false, reason: "not_utf8" };
    }
    return { ok: true, content, bytes: bytes.length };
  } catch (error) {
    if (error instanceof RuleFileError) return { ok: false, reason: error.reason };
    // Changed while being read, vanished, permission denied, or O_NOFOLLOW tripped on a swapped link.
    if (error instanceof BoundedReadError) return { ok: false, reason: "unreadable" };
    return { ok: false, reason: "unreadable" };
  }
}

/**
 * Bounds for the optional `rules/*.md` frontmatter (ADR-0051 §2b). The name
 * limit follows the skill-name limit (ADR-0052); the description limit follows
 * the skill-description limit. Unlike skills, both fields are optional and the
 * description is metadata only — it is not injected into the rule body.
 */
export const maximumRuleNameChars = 64;
export const maximumRuleDescriptionChars = 1024;

/** Why a rule's frontmatter could not be used; never a path or content. */
export type RuleFrontmatterFailure = "invalid_frontmatter" | "name_too_long";

export interface RuleFrontmatterValue {
  /** Resolved fragment name: the frontmatter `name` (no `.md`) when present, else the file name. */
  readonly name: string;
  /** Optional frontmatter `description`; metadata only, not injected this phase. */
  readonly description: string | undefined;
  /** Frontmatter `enabled`, defaulting to true when absent. */
  readonly enabled: boolean;
  /** The rule body: the frontmatter-stripped text, or the whole file when there is no frontmatter. */
  readonly body: string;
}

export type RuleFrontmatterResult =
  | { readonly ok: true; readonly value: RuleFrontmatterValue }
  | { readonly ok: false; readonly code: RuleFrontmatterFailure };

// eslint-disable-next-line no-control-regex
const invisiblePattern = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/gu;

/**
 * A rule name becomes the fragment key `rule:user:<name>`. It is collapsed to
 * one line with invisible characters removed (same hygiene as a skill name),
 * but is not padded with an ellipsis: the caller rejects an over-long name
 * rather than truncating, so two rules cannot silently collapse to one key.
 */
function cleanRuleName(raw: string): string {
  return raw
    .replace(invisiblePattern, "")
    .replace(/[\t\n\r\u2028\u2029]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0]!;
    if ((first === "\"" || first === "'") && value[value.length - 1] === first) return value.slice(1, -1);
  }
  return value;
}

/** `enabled` is a strict boolean; anything else (yes/no/1/0/empty) is invalid. */
function parseRuleBoolean(value: string): boolean | null {
  const normalized = value.toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return null;
}

/** Returns the frontmatter lines and the body, or null when there is no leading `---`. */
function splitRuleFrontmatter(text: string): { readonly lines: readonly string[]; readonly body: string } | "unclosed" | null {
  if (!text.startsWith("---\n")) return null;
  const lines = text.slice(4).split("\n");
  const close = lines.findIndex((line) => line.trimEnd() === "---");
  if (close < 0) return "unclosed";
  return { lines: lines.slice(0, close), body: lines.slice(close + 1).join("\n") };
}

/**
 * Parses an optional `rules/*.md` frontmatter block (ADR-0051 §2b).
 *
 * The frontmatter is optional: when the file does not start with a `---` line
 * the whole file is the rule body and `name` falls back to the file name, so
 * existing plain-body rules are unchanged. When the file does start with `---`,
 * it must also close with a `---` line; a structurally invalid block or an
 * over-long `name` fails the rule (it is skipped and logged, never a Turn
 * failure). Supported fields are `name` (optional), `description` (optional,
 * metadata only) and `enabled` (optional boolean, default true). Unknown fields
 * are ignored.
 */
export function parseRuleMarkdown(source: string, fallbackName: string): RuleFrontmatterResult {
  // Line endings are normalized only for structural detection; the no-frontmatter
  // body is returned verbatim so existing plain-body rules keep their bytes.
  const text = (source.startsWith("\ufeff") ? source.slice(1) : source).replace(/\r\n?/gu, "\n");
  const split = splitRuleFrontmatter(text);
  if (split === null) {
    return { ok: true, value: { name: fallbackName, description: undefined, enabled: true, body: source } };
  }
  if (split === "unclosed") return { ok: false, code: "invalid_frontmatter" };

  let name: string | undefined;
  let description: string | undefined;
  let enabled: boolean | undefined;
  for (const line of split.lines) {
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
    if (/^\s/u.test(line)) continue; // indented continuation: not part of this subset
    const colon = line.indexOf(":");
    if (colon <= 0) return { ok: false, code: "invalid_frontmatter" };
    const key = line.slice(0, colon).trim().toLowerCase().replace(/_/gu, "-");
    const rawValue = line.slice(colon + 1).trim();
    if (key === "name") {
      name = cleanRuleName(stripQuotes(rawValue));
      continue;
    }
    if (key === "description") {
      description = sanitizeDisplayText(stripQuotes(rawValue), maximumRuleDescriptionChars);
      continue;
    }
    if (key === "enabled") {
      const parsed = parseRuleBoolean(stripQuotes(rawValue));
      if (parsed === null) return { ok: false, code: "invalid_frontmatter" };
      enabled = parsed;
      continue;
    }
    // Unknown fields are ignored.
  }

  if (name !== undefined && Array.from(name).length > maximumRuleNameChars) {
    return { ok: false, code: "name_too_long" };
  }
  const resolvedName = name !== undefined && name.length > 0 ? name : fallbackName;
  return {
    ok: true,
    value: {
      name: resolvedName,
      description,
      enabled: enabled ?? true,
      body: split.body.replace(/^(?:[ \t]*\n)+/u, "").trimEnd(),
    },
  };
}
