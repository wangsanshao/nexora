import { sanitizeDisplayText } from "../commands/text.js";

/**
 * Skills (Phase 1, ADR-0052): the pure model of a user-layer skill — name,
 * description and body — plus the catalog and `$name` mention logic that turns
 * a discovered skill set into context fragments. File-system discovery lives in
 * `adapters/context/skill-directory.ts`; this module has no I/O.
 *
 * Phase 1 reads only the user layer (`~/.nexora/skills/<name>/SKILL.md`). The
 * user layer is trusted by default because it lives in the user's private
 * `~/.nexora` directory (ADR-0051). The project layer is deliberately out of
 * scope: like project rules it is cross-trust-boundary text and must be bound
 * to project trust (ADR-0016) before it is injected.
 */

export interface DiscoveredSkill {
  /** Single-line, ≤ maximumSkillNameChars code points, used as `skill:<name>` and `$name`. */
  readonly name: string;
  /** Single-line, ≤ maximumSkillDescriptionChars code points, shown in the catalog. */
  readonly description: string;
  /** SKILL.md body (frontmatter removed). Injected verbatim (bounded) on an explicit mention. */
  readonly body: string;
  /** Whether the skill is active. `enabled: false` excludes it from the catalog and `$name` mentions. */
  readonly enabled: boolean;
}

/**
 * Bounds (ADR-0052). Values follow Codex (ctx-codex-study §2) and the existing
 * command/rule limits (ADR-0049/0051): the name/description bounds are Codex's
 * `parser.rs` limits; the body and catalog budgets are Codex's
 * `MAX_SKILL_PROMPT_BYTES` and the unknown-window catalog default (8000
 * characters); the file cap matches the rule-file and command-file 32 KiB cap.
 */
export const maximumSkillNameChars = 64;
export const maximumSkillDescriptionChars = 1024;
export const maximumSkillBodyBytes = 8000;
export const maximumSkillCatalogChars = 8000;
export const maximumSkillFileBytes = 32 * 1024;
export const maximumSkills = 256;

/** Catalog fragment: after rules (100), before explicit skill bodies (300) and the summary (1000). */
export const SKILL_CATALOG_FRAGMENT_KEY = "skill:catalog";
export const SKILL_CATALOG_FRAGMENT_PRIORITY = 200;
export const SKILL_EXPLICIT_FRAGMENT_PRIORITY = 300;

export function skillExplicitFragmentKey(name: string): string {
  return `skill:${name}`;
}

/** Why a skill was skipped during discovery or parsing; never a path or content. */
export type SkillSkipReason =
  | "unreadable"
  | "not_regular_file"
  | "symlink_directory"
  | "too_large"
  | "not_utf8"
  | "missing_frontmatter"
  | "invalid_frontmatter"
  | "missing_description"
  | "name_too_long"
  | "scan_limit_reached"
  | "skill_limit_reached";

export type SkillFrontmatterFailure = Extract<
  SkillSkipReason,
  "missing_frontmatter" | "invalid_frontmatter" | "missing_description" | "name_too_long"
>;

export type SkillFrontmatterResult =
  | { readonly ok: true; readonly value: DiscoveredSkill }
  | { readonly ok: false; readonly code: SkillFrontmatterFailure };

// eslint-disable-next-line no-control-regex
const invisiblePattern = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/gu;

/**
 * A skill name is an identifier, not display text: it becomes the fragment key
 * `skill:<name>` and the `$name` sigil. It is collapsed to one line with
 * invisible characters removed, but is not padded with an ellipsis (two skills
 * that differ only past 64 code points must not collapse to the same key). The
 * caller rejects a name over the limit rather than truncating.
 */
export function cleanSkillName(raw: string): string {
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

const blockScalarMarker = /^[|>][+-]?[0-9]?$/u;

/** Returns the frontmatter lines and the body, or null when there is no leading `---`. */
function splitFrontmatter(text: string): { readonly lines: readonly string[]; readonly body: string } | "unclosed" | null {
  if (!text.startsWith("---\n")) return null;
  const lines = text.slice(4).split("\n");
  const close = lines.findIndex((line) => line.trimEnd() === "---");
  if (close < 0) return "unclosed";
  return { lines: lines.slice(0, close), body: lines.slice(close + 1).join("\n") };
}

/**
 * Parses a SKILL.md document (ADR-0052). The frontmatter is required: it must
 * start with a `---` line and end with a closing `---` line. Fields are a small
 * `key: value` subset — `name` (optional, falls back to the directory name),
 * `description` (required) and `enabled` (optional, defaults to `true`; only
 * the literals `true`/`false` are valid, anything else is an invalid
 * frontmatter). Unknown fields are ignored, never mapped to config or policy.
 * A structurally invalid frontmatter, an over-long name, or a missing
 * description fails the skill (it is skipped and logged, never a Turn failure).
 */
export function parseSkillMarkdown(source: string, fallbackName: string): SkillFrontmatterResult {
  if (source.includes("\0")) return { ok: false, code: "invalid_frontmatter" };
  const text = (source.startsWith("\ufeff") ? source.slice(1) : source).replace(/\r\n?/gu, "\n");
  const split = splitFrontmatter(text);
  if (split === null || split === "unclosed") return { ok: false, code: "missing_frontmatter" };

  let name: string | undefined;
  let description: string | undefined;
  let enabled = true;
  let skippingBlock = false;
  for (const line of split.lines) {
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
    if (/^\s/u.test(line)) {
      // Continuation of a previous block scalar or list: not part of this subset.
      skippingBlock = false;
      continue;
    }
    skippingBlock = false;
    const colon = line.indexOf(":");
    if (colon <= 0) return { ok: false, code: "invalid_frontmatter" };
    const key = line.slice(0, colon).trim().toLowerCase().replace(/_/gu, "-");
    const rawValue = line.slice(colon + 1).trim();
    if (rawValue === "" || blockScalarMarker.test(rawValue)) skippingBlock = true;
    if (key === "name") {
      name = cleanSkillName(stripQuotes(rawValue));
      continue;
    }
    if (key === "description") {
      description = sanitizeDisplayText(stripQuotes(rawValue), maximumSkillDescriptionChars);
      continue;
    }
    if (key === "enabled") {
      const value = stripQuotes(rawValue);
      if (value === "true") enabled = true;
      else if (value === "false") enabled = false;
      else return { ok: false, code: "invalid_frontmatter" };
      continue;
    }
    // Unknown fields are ignored.
  }

  const resolvedName = name !== undefined && name.length > 0 ? name : cleanSkillName(fallbackName);
  if (resolvedName.length === 0 || Array.from(resolvedName).length > maximumSkillNameChars) {
    return { ok: false, code: "name_too_long" };
  }
  if (description === undefined || description.length === 0) {
    return { ok: false, code: "missing_description" };
  }
  return {
    ok: true,
    value: {
      name: resolvedName,
      description,
      body: split.body.replace(/^(?:[ \t]*\n)+/u, "").trimEnd(),
      enabled,
    },
  };
}

export interface SkillCatalog {
  /** The catalog text, or "" when no skill line fits (no catalog fragment is injected then). */
  readonly content: string;
  /** Skills whose description was dropped to keep only the name. */
  readonly truncatedDescriptions: number;
  /** Skills omitted entirely because even the name-only line did not fit. */
  readonly omittedSkills: number;
}

const catalogHeader = "## Skills\n";

/**
 * `~`-abbreviated path to a skill's `SKILL.md` (ADR-0052). Skills always live
 * at `<home>/.nexora/skills/<name>/SKILL.md`, so the user-facing path is the
 * fixed `~/.nexora/skills/<name>/SKILL.md` — the tilde stands for the home
 * directory and keeps the machine-specific absolute path out of the prompt.
 * Derived from name (home + name), never read from disk.
 */
export function skillCatalogPath(name: string): string {
  return `~/.nexora/skills/${name}/SKILL.md`;
}

/**
 * Composes the catalog fragment content: one line per skill, bounded to
 * `maxChars` (defaults to `maximumSkillCatalogChars`; injectable so tests can
 * exercise the trim boundary precisely). Each line carries the `~`-abbreviated
 * `SKILL.md` path so the model can locate a skill to read on demand. When the
 * budget is exhausted the remaining skills are first reduced to a name-and-path
 * line (the description is sacrificed, the name and path are kept) and finally
 * omitted entirely, so the trim is observable and never silently loses a name
 * or path. Skill order is the discovery order (deterministic: directory names
 * sorted).
 */
export function buildSkillCatalog(
  skills: readonly DiscoveredSkill[],
  maxChars: number = maximumSkillCatalogChars,
): SkillCatalog {
  if (skills.length === 0) return { content: "", truncatedDescriptions: 0, omittedSkills: 0 };
  let content = catalogHeader;
  let truncatedDescriptions = 0;
  let omittedSkills = 0;
  for (const skill of skills) {
    // A disabled skill is excluded before any budget trimming: it is never in
    // the catalog, and never counted as a trimmed/omitted entry.
    if (!skill.enabled) continue;
    const path = skillCatalogPath(skill.name);
    const full = `- ${skill.name}: ${skill.description} (file: ${path})\n`;
    if (content.length + full.length <= maxChars) {
      content += full;
      continue;
    }
    const nameAndPath = `- ${skill.name} (file: ${path})\n`;
    if (content.length + nameAndPath.length <= maxChars) {
      content += nameAndPath;
      truncatedDescriptions += 1;
      continue;
    }
    omittedSkills += 1;
  }
  return { content: content === catalogHeader ? "" : content, truncatedDescriptions, omittedSkills };
}

/** Common environment variable names that a `$name` sigil must never resolve to a skill. */
const commonEnvironmentVariableNames: ReadonlySet<string> = new Set([
  "HOME", "PATH", "USER", "SHELL", "PWD", "OLDPWD", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE",
  "TMPDIR", "TEMP", "TMP", "TERM", "EDITOR", "VISUAL", "PAGER", "HOSTNAME", "LOGNAME",
  "DISPLAY", "WAYLAND_DISPLAY", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "SSH_AUTH_SOCK", "SSH_AGENT_PID", "DBUS_SESSION_BUS_ADDRESS", "MANPATH", "INFOPATH",
  "MAIL", "NODE_ENV", "NVM_DIR", "GOPATH", "GOROOT", "JAVA_HOME", "PYTHONPATH", "VIRTUAL_ENV",
  "CONDA_PREFIX", "CARGO_HOME", "RUSTUP_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT",
]);

function isCommonEnvironmentVariable(name: string): boolean {
  return commonEnvironmentVariableNames.has(name);
}

/** The `$name` sigil: `$` followed by a bare token. Names with other characters use the link form. */
const sigilPattern = /\$([A-Za-z0-9][A-Za-z0-9._-]*)/gu;
/** The markdown link form `[name](path)` (optionally `[$name](path)`), Codex mentions style. */
const linkPattern = /\[(\$?[^\]\n]+)\]\([^)\n]*\)/gu;

/**
 * Detects skills mentioned in this Turn's user text. Two forms are recognised
 * (Codex `mentions.rs`): the `$name` sigil and the `[$name](path)` link. The
 * sigil is only resolved when the token is a discovered skill name and is not a
 * common environment variable; the link form is an explicit reference and is
 * matched without the environment-variable exclusion. Names are case-sensitive
 * and returned in a stable order.
 */
export function detectSkillMentions(text: string, skills: readonly DiscoveredSkill[]): readonly string[] {
  if (skills.length === 0) return [];
  // Disabled skills never resolve: they are not injected on a `$name` mention.
  const byName = new Map(skills.filter((skill) => skill.enabled).map((skill) => [skill.name, skill]));
  const mentioned = new Set<string>();
  for (const match of text.matchAll(sigilPattern)) {
    const token = match[1]!;
    if (isCommonEnvironmentVariable(token)) continue;
    if (byName.has(token)) mentioned.add(token);
  }
  for (const match of text.matchAll(linkPattern)) {
    const label = match[1]!.replace(/^\$/u, "").trim();
    if (byName.has(label)) mentioned.add(label);
  }
  return [...mentioned].sort();
}

/**
 * Truncates `text` to at most `maxBytes` UTF-8 bytes on a code-point boundary,
 * so a multi-byte character is never split. Returns whether anything was cut.
 */
export function truncateUtf8(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const total = Buffer.byteLength(text, "utf8");
  if (total <= maxBytes) return { text, truncated: false };
  let out = "";
  let size = 0;
  for (const character of text) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (size + characterBytes > maxBytes) break;
    out += character;
    size += characterBytes;
  }
  return { text: out, truncated: true };
}
