import { parseTomlValue } from "../adapters/config/toml.js";
import { ConfigError, mapPolicyAliases, parseConfigPatch, type ConfigPatch } from "../application/config/schema.js";

/**
 * `-c key=value` / `--config key=value`, spelled and parsed like Codex:
 *
 * - the first `=` splits key from value; both are trimmed;
 * - the key is a dotted path (`mcp_servers.x.command`), written into a nested
 *   document, so `-c a.b=1` and `[a]\nb = 1` are the same input;
 * - the value is one TOML value (the config.toml grammar). When it does not parse,
 *   it is the string itself with surrounding quote characters trimmed, so
 *   `-c model=gpt-5` needs no quoting;
 * - repeating a key keeps the last value.
 *
 * The assembled document goes through `parseConfigPatch`, the same schema entry
 * point the configuration files use: aliases fold, unknown keys fail, and
 * recognised-but-unsupported Codex keys (`profile` included) raise
 * CONFIG_UNSUPPORTED_KEY. Nothing here validates a value by itself.
 */

/** Invocation consent has dedicated flags; `-c` must not be a second way to set it. */
const consentKeys: ReadonlySet<string> = new Set(["allowModelNetwork", "allowMcpNetwork", "network_access"]);
const dangerousSegments: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const segmentPattern = /^[A-Za-z0-9_-]+$/u;
const maxPathDepth = 8;

type Document = Record<string, unknown>;

function isPlainRecord(value: unknown): value is Document {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Error raised when two CLI sources disagree about one setting; carries no key or value. */
export function cliOverrideConflict(): Error {
  return new Error("cli_override_conflict");
}

function parseOverrideKey(raw: string): string[] {
  const segments = raw.trim().split(".");
  if (segments.length > maxPathDepth) throw new ConfigError();
  for (const segment of segments) {
    if (!segmentPattern.test(segment) || dangerousSegments.has(segment)) throw new ConfigError();
  }
  return segments;
}

function parseOverrideValue(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return parseTomlValue(trimmed);
  } catch {
    return trimmed.replace(/^["']+|["']+$/gu, "");
  }
}

function assign(document: Document, path: readonly string[], value: unknown): void {
  let current = document;
  for (const segment of path.slice(0, -1)) {
    const next = Object.hasOwn(current, segment) ? current[segment] : undefined;
    if (isPlainRecord(next)) {
      current = next;
    } else {
      // A scalar (or nothing) on the way is replaced by a table, like a later
      // `-c` for a deeper key would do in Codex.
      const created: Document = {};
      current[segment] = created;
      current = created;
    }
  }
  current[path[path.length - 1]!] = value;
}

/** Applies the `-c` arguments in order into one nested document (not yet validated). */
export function configOverridesToDocument(overrides: readonly string[]): Document {
  const document: Document = {};
  for (const override of overrides) {
    const separator = override.indexOf("=");
    if (separator < 1) throw new ConfigError();
    const path = parseOverrideKey(override.slice(0, separator));
    if (consentKeys.has(path[0]!)) throw new ConfigError("CONFIG_POLICY_VIOLATION");
    assign(document, path, parseOverrideValue(override.slice(separator + 1)));
  }
  return document;
}

/** Validates the `-c` arguments as one configuration layer patch. */
export function buildConfigOverridePatch(overrides: readonly string[]): ConfigPatch {
  return parseConfigPatch(configOverridesToDocument(overrides));
}

function mergeRecords(base: Document, flags: Document): Document {
  const merged: Document = { ...base };
  for (const key of Object.keys(flags)) {
    const incoming = flags[key];
    const existing = Object.hasOwn(base, key) ? base[key] : undefined;
    if (isPlainRecord(existing) && isPlainRecord(incoming)) {
      merged[key] = mergeRecords(existing, incoming);
    } else if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(incoming)) {
      throw cliOverrideConflict();
    } else {
      merged[key] = incoming;
    }
  }
  return merged;
}

/**
 * Combines the `-c` patch with the dedicated flags (`--model`, `--sandbox`, ...).
 * Both are the CLI layer, so a setting they disagree about is an error rather
 * than a silent winner. Policy aliases are folded first so that `--sandbox`
 * and `-c permissionProfile=...` are compared as the same setting.
 */
export function mergeCliPatches(overrides: ConfigPatch, flags: ConfigPatch): ConfigPatch {
  const base = mapPolicyAliases(overrides);
  const dedicated = mapPolicyAliases(flags);
  // `model` (object) and `model_provider` supersede the legacy pair in the
  // resolver; combined with `--model`/`--provider` one of them would vanish.
  if ((dedicated.provider !== undefined && (base.model !== undefined || base.model_provider !== undefined))
    || (dedicated.modelName !== undefined && base.model !== undefined)) {
    throw cliOverrideConflict();
  }
  return parseConfigPatch(mergeRecords(base as Document, dedicated as Document));
}
