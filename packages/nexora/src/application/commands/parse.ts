import { templateUsesPlaceholders } from "./expand.js";
import { commandLimits } from "./limits.js";
import { sanitizeDisplayText } from "./text.js";

/**
 * Command file format: optional frontmatter, then the template body.
 *
 * The frontmatter is a deliberately small `key: value` subset (no YAML
 * library). Only `description` and `argument-hint` mean anything. Every other
 * key is ignored, never mapped to configuration or policy, and reported by name
 * from a closed vocabulary so a file written for another tool (`allowed-tools`,
 * `model`, ...) is visibly inert instead of silently so.
 */

/** Literal that `openspec`-style generators write when they have no real hint. */
const placeholderArgumentHint = "command arguments";

/**
 * Keys of other tools' command formats. They are the only names a diagnostic
 * may carry; any other key is reported as `unknown_key`, so an error can not
 * echo author-chosen text.
 */
export const ignoredFrontmatterKeys: readonly string[] = Object.freeze([
  "allowed-tools", "model", "hooks", "permission-mode", "permissions", "approval-mode", "sandbox",
  "disable-model-invocation", "arguments", "aliases", "agent", "context", "tools", "name", "version",
  "user-invocable", "mode",
]);

export type CommandParseWarning = "frontmatter_unclosed" | "frontmatter_syntax";

export interface ParsedCommandFile {
  readonly description: string;
  /**
   * True when `description` came from the frontmatter `description` field
   * (rather than being derived from the first body line). A catalog that wants
   * to show only author-written descriptions can omit the derived ones.
   */
  readonly descriptionFromFrontmatter: boolean;
  /** Undefined when absent or when it is the generator placeholder. */
  readonly argumentHint: string | undefined;
  /** Template text: frontmatter removed, line endings normalised, edges trimmed. */
  readonly body: string;
  /** Closed-vocabulary names of ignored keys, plus `unknown_key`; sorted, no duplicates. */
  readonly ignoredKeys: readonly string[];
  readonly warnings: readonly CommandParseWarning[];
  /** True when the body names `$ARGUMENTS` or `$1`..`$9`. */
  readonly usesPlaceholders: boolean;
}

export type CommandParseError = "contains_nul" | "frontmatter_too_large" | "empty_body";

export type CommandParseResult =
  | { readonly ok: true; readonly value: ParsedCommandFile }
  | { readonly ok: false; readonly code: CommandParseError };

const blockScalarMarker = /^[|>][+-]?[0-9]?$/u;

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0]!;
    if ((first === "\"" || first === "'") && value[value.length - 1] === first) return value.slice(1, -1);
  }
  return value;
}

function splitFrontmatter(text: string): { readonly lines: readonly string[]; readonly body: string } | "unclosed" | null {
  if (!text.startsWith("---\n")) return null;
  const lines = text.slice(4).split("\n");
  const close = lines.findIndex((line) => line.trimEnd() === "---");
  if (close < 0) return "unclosed";
  return { lines: lines.slice(0, close), body: lines.slice(close + 1).join("\n") };
}

function deriveDescription(body: string): string {
  for (const line of body.split("\n")) {
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    return sanitizeDisplayText(line.replace(/^\s*#+\s*/u, ""), commandLimits.maxDerivedDescriptionChars);
  }
  return "";
}

export function parseCommandFile(source: string): CommandParseResult {
  if (source.includes("\0")) return { ok: false, code: "contains_nul" };
  const text = (source.startsWith("\ufeff") ? source.slice(1) : source).replace(/\r\n?/gu, "\n");
  const warnings = new Set<CommandParseWarning>();
  const ignored = new Set<string>();
  let description: string | undefined;
  let argumentHint: string | undefined;
  let body = text;

  const split = splitFrontmatter(text);
  if (split === "unclosed") {
    warnings.add("frontmatter_unclosed");
  } else if (split !== null) {
    if (Buffer.byteLength(split.lines.join("\n"), "utf8") > commandLimits.maxFrontmatterBytes) {
      return { ok: false, code: "frontmatter_too_large" };
    }
    body = split.body;
    let skippingBlock = false;
    const seen = new Set<string>();
    for (const line of split.lines) {
      if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
      if (/^\s/u.test(line)) {
        // Continuation of a block scalar or list: not part of this subset.
        if (!skippingBlock) warnings.add("frontmatter_syntax");
        continue;
      }
      skippingBlock = false;
      const colon = line.indexOf(":");
      if (colon <= 0) {
        warnings.add("frontmatter_syntax");
        continue;
      }
      const key = line.slice(0, colon).trim().toLowerCase().replace(/_/gu, "-");
      const rawValue = line.slice(colon + 1).trim();
      if (rawValue === "" || blockScalarMarker.test(rawValue)) skippingBlock = true;
      if (key === "description" || key === "argument-hint") {
        if (seen.has(key)) continue;
        seen.add(key);
        if (blockScalarMarker.test(rawValue)) {
          warnings.add("frontmatter_syntax");
          continue;
        }
        const value = sanitizeDisplayText(
          stripQuotes(rawValue),
          key === "description" ? commandLimits.maxDescriptionChars : commandLimits.maxArgumentHintChars,
        );
        if (key === "description") description = value;
        else argumentHint = value;
        continue;
      }
      ignored.add(ignoredFrontmatterKeys.includes(key) ? key : "unknown_key");
    }
  }

  body = body.replace(/^(?:[ \t]*\n)+/u, "").trimEnd();
  if (body.length === 0) return { ok: false, code: "empty_body" };

  const hint = argumentHint === undefined || argumentHint.length === 0
    || argumentHint.toLowerCase() === placeholderArgumentHint
    ? undefined
    : argumentHint;
  let resolvedDescription: string;
  let descriptionFromFrontmatter: boolean;
  if (description !== undefined && description.length > 0) {
    resolvedDescription = description;
    descriptionFromFrontmatter = true;
  } else {
    resolvedDescription = deriveDescription(body);
    descriptionFromFrontmatter = false;
  }
  return {
    ok: true,
    value: {
      description: resolvedDescription,
      descriptionFromFrontmatter,
      argumentHint: hint,
      body,
      ignoredKeys: [...ignored].sort(),
      warnings: [...warnings].sort(),
      usesPlaceholders: templateUsesPlaceholders(body),
    },
  };
}
