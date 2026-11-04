import {
  contentFieldKeys,
  defaultLogBounds,
  reservedLogKeys,
  secretFieldPattern,
  secretValuePatterns,
  type LogBounds,
  type LogRecord,
} from "../../domain/log-record.js";

export interface RedactedRecord {
  /** Flat, JSON-safe record; the sink adds `time`. */
  readonly record: Readonly<Record<string, unknown>>;
  /** Fields removed because they were content, secret-shaped or unbounded. */
  readonly dropped: number;
  readonly truncated: boolean;
}

interface RedactionState {
  dropped: number;
  truncated: boolean;
}

const truncatedMarker = "[truncated]";

/** Scrubs credential shapes inside an otherwise ordinary string. */
export function scrubString(value: string): string {
  let result = value;
  for (const pattern of secretValuePatterns) {
    result = result.replace(pattern, "[redacted]");
  }
  return result;
}

function truncateString(value: string, bounds: LogBounds, state: RedactionState): string {
  if (Buffer.byteLength(value, "utf8") <= bounds.maxStringBytes) return value;
  state.truncated = true;
  // Cut on code points so a multi-byte character is never split.
  let result = "";
  let bytes = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > bounds.maxStringBytes) break;
    result += character;
    bytes += size;
  }
  return `${result}…`;
}

function errorSummary(error: unknown, state: RedactionState): Record<string, unknown> {
  if (error instanceof Error) {
    const code = (error as { readonly code?: unknown }).code;
    return {
      name: scrubString(error.name),
      ...(typeof code === "string" ? { code: scrubString(code) } : {}),
    };
  }
  state.dropped += 1;
  return {};
}

function sanitizeValue(
  value: unknown,
  depth: number,
  bounds: LogBounds,
  state: RedactionState,
  ancestors: ReadonlySet<object>,
): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case "string":
      return truncateString(scrubString(value), bounds, state);
    case "number":
      return Number.isFinite(value) ? value : `[number:${String(value)}]`;
    case "boolean":
      return value;
    case "bigint":
      return `${value.toString()}n`;
    case "undefined":
      state.dropped += 1;
      return undefined;
    case "function":
    case "symbol":
      state.dropped += 1;
      return "[unsupported]";
    default:
      break;
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return { bytes: value.byteLength };
  if (Array.isArray(value)) return sanitizeArray(value, depth, bounds, state, ancestors);
  if (typeof value === "object") return sanitizeObject(value as object, depth, bounds, state, ancestors);
  state.dropped += 1;
  return undefined;
}

function sanitizeArray(
  value: readonly unknown[],
  depth: number,
  bounds: LogBounds,
  state: RedactionState,
  ancestors: ReadonlySet<object>,
): unknown {
  if (depth >= bounds.maxDepth) {
    state.truncated = true;
    return "[depth]";
  }
  const nested = new Set(ancestors);
  nested.add(value);
  const items = value.slice(0, bounds.maxArrayItems).map((item) => sanitizeValue(item, depth + 1, bounds, state, nested));
  if (value.length > bounds.maxArrayItems) {
    state.truncated = true;
    items.push(`[+${value.length - bounds.maxArrayItems} more]`);
  }
  return items;
}

function sanitizeObject(
  value: object,
  depth: number,
  bounds: LogBounds,
  state: RedactionState,
  ancestors: ReadonlySet<object>,
): unknown {
  if (depth >= bounds.maxDepth) {
    state.truncated = true;
    return "[depth]";
  }
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    state.dropped += 1;
    return "[unreadable]";
  }
  const nested = new Set(ancestors);
  nested.add(value);
  const result: Record<string, unknown> = {};
  let entries = 0;
  for (const key of keys) {
    if (entries >= bounds.maxEntries) {
      state.truncated = true;
      break;
    }
    if (contentFieldKeys.has(key.toLowerCase()) || secretFieldPattern.test(key)) {
      state.dropped += 1;
      continue;
    }
    let item: unknown;
    try {
      item = (value as Record<string, unknown>)[key];
    } catch {
      state.dropped += 1;
      continue;
    }
    if (typeof item === "object" && item !== null && ancestors.has(item)) {
      state.truncated = true;
      result[key] = "[circular]";
      entries += 1;
      continue;
    }
    const sanitized = sanitizeValue(item, depth + 1, bounds, state, nested);
    if (sanitized === undefined) continue;
    result[key] = sanitized;
    entries += 1;
  }
  return result;
}

/**
 * Flattens bindings and fields into one bounded record.
 *
 * Bindings win over fields with the same key, and the logger-owned keys
 * (`time`, `level`, `event`, `error`, identifiers) cannot be overwritten by a
 * caller field. Content-shaped and secret-shaped values are removed rather than
 * hashed: a hash of a prompt still correlates prompts across threads.
 */
export function redactLogRecord(record: LogRecord, bounds: LogBounds = defaultLogBounds): RedactedRecord {
  const state: RedactionState = { dropped: 0, truncated: false };
  const ancestors: ReadonlySet<object> = new Set<object>();
  const output: Record<string, unknown> = { event: record.event, level: record.level };

  for (const [key, value] of Object.entries(record.bindings)) {
    if (contentFieldKeys.has(key.toLowerCase()) || secretFieldPattern.test(key)) {
      state.dropped += 1;
      continue;
    }
    const sanitized = sanitizeValue(value, 1, bounds, state, ancestors);
    if (sanitized === undefined) continue;
    output[key] = sanitized;
  }
  for (const [key, value] of Object.entries(record.fields)) {
    if (key in output) {
      // Bindings win: a caller field cannot rewrite an identifier.
      state.dropped += 1;
      continue;
    }
    if (reservedLogKeys.has(key)) {
      state.dropped += 1;
      continue;
    }
    if (contentFieldKeys.has(key.toLowerCase()) || secretFieldPattern.test(key)) {
      state.dropped += 1;
      continue;
    }
    const sanitized = sanitizeValue(value, 1, bounds, state, ancestors);
    if (sanitized === undefined) continue;
    output[key] = sanitized;
  }
  if (record.error !== undefined && record.error !== null) {
    const summary = errorSummary(record.error, state);
    if (Object.keys(summary).length > 0) output["error"] = summary;
  }

  if (Buffer.byteLength(JSON.stringify(output), "utf8") > bounds.maxRecordBytes) {
    return { record: shrink(output, bounds), dropped: state.dropped, truncated: true };
  }
  return { record: output, dropped: state.dropped, truncated: state.truncated };
}

/** Last resort: keep the envelope, drop the largest string fields. */
function shrink(output: Readonly<Record<string, unknown>>, bounds: LogBounds): Readonly<Record<string, unknown>> {
  const reduced: Record<string, unknown> = { event: output["event"], level: output["level"], truncated: true };
  for (const [key, value] of Object.entries(output)) {
    if (key === "event" || key === "level") continue;
    if (typeof value === "string") {
      reduced[key] = truncatedMarker;
      continue;
    }
    reduced[key] = value;
    if (Buffer.byteLength(JSON.stringify(reduced), "utf8") > bounds.maxRecordBytes) {
      delete reduced[key];
    }
  }
  return reduced;
}
