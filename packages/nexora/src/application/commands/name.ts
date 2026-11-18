import { commandLimits } from "./limits.js";

/**
 * A command name is the path of its file below the layer root with `/` turned
 * into `:` (`opsx/propose.md` is `opsx:propose`). Each segment is lower-case
 * ASCII: macOS file systems fold case, so two spellings would be one entry, and
 * look-alike or invisible characters would let one name impersonate another.
 * An invalid name is refused, never rewritten.
 */
const segmentPattern = /^[a-z0-9][a-z0-9_-]*$/u;

export type CommandNameResult =
  | { readonly ok: true; readonly name: string; readonly segments: readonly string[] }
  | { readonly ok: false };

export function validateCommandName(name: unknown): CommandNameResult {
  if (typeof name !== "string" || name.length === 0 || name.length > commandLimits.maxNameChars) return { ok: false };
  const segments = name.split(":");
  if (segments.length > commandLimits.maxNameSegments) return { ok: false };
  for (const segment of segments) {
    if (segment.length > commandLimits.maxSegmentChars || !segmentPattern.test(segment)) return { ok: false };
  }
  return { ok: true, name, segments };
}

const markdownSuffix = ".md";

/**
 * Name for a file path relative to its layer root, `/`-separated. Returns
 * `not_markdown` for anything that is not a lower-case `.md` file so the caller
 * can tell "not a command" from "a command with a bad name".
 */
export function commandNameFromRelativePath(
  relativePath: string,
): { readonly ok: true; readonly name: string } | { readonly ok: false; readonly code: "not_markdown" | "invalid_name" } {
  if (!relativePath.endsWith(markdownSuffix)) return { ok: false, code: "not_markdown" };
  const stem = relativePath.slice(0, -markdownSuffix.length);
  // A literal `:` in a file name would collide with the namespace separator.
  if (stem.includes(":")) return { ok: false, code: "invalid_name" };
  const candidate = stem.split("/").join(":");
  const checked = validateCommandName(candidate);
  return checked.ok ? { ok: true, name: checked.name } : { ok: false, code: "invalid_name" };
}
