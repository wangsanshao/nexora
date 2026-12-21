export interface ToolCardLimits {
  readonly maxChanges?: number;
  readonly maxDiffLinesPerSide?: number;
  readonly maxLineChars?: number;
  readonly maxArgumentsChars?: number;
}

const defaultLimits: Required<ToolCardLimits> = {
  maxChanges: 3,
  maxDiffLinesPerSide: 4,
  maxLineChars: 120,
  maxArgumentsChars: 32_768,
};

export interface ToolArgumentSummary {
  /** One-line argument summary; empty means the surface shows only the tool name. */
  readonly summary: string;
  /** True when the tool is command-like, so the verb reads Ran/Running instead of Called/Calling. */
  readonly command: boolean;
}

const emptySummary: ToolArgumentSummary = Object.freeze({ summary: "", command: false });

/**
 * Builds the body lines of a tool card from committed tool arguments.
 *
 * Cards are local-surface only: they are derived from `ThreadState`, never
 * from protocol payloads, and never enter `jsonl/v1`. Output is bounded in
 * files, lines and characters so a large patch cannot grow a frame without
 * limit. Only `apply_patch` produces a body: `update` changes render as a
 * unified-style diff preview, `create`/`delete` changes render as added or
 * removed previews, and `move` changes render as a path transition, while
 * command text and other arguments surface as the one-line summary built by
 * `summarizeToolArguments`.
 */
export function buildToolCard(toolName: string, argumentsJson: string, limits: ToolCardLimits = {}): readonly string[] {
  const resolved = { ...defaultLimits, ...withoutUndefined(limits) };
  const args = parseArguments(argumentsJson, resolved.maxArgumentsChars);
  if (args === null) return [];
  const changes = Array.isArray(args["changes"]) ? args["changes"] : null;
  if (changes && changes.length > 0) {
    return patchCard(changes, resolved);
  }
  return [];
}

/**
 * Extracts the one-line argument summary rendered next to the tool name, plus
 * a command flag that selects the verb (Ran/Running vs Called/Calling).
 */
export function summarizeToolArguments(toolName: string, argumentsJson: string): ToolArgumentSummary {
  const args = parseArguments(argumentsJson, defaultLimits.maxArgumentsChars);
  if (args === null) return emptySummary;

  const command = typeof args["command"] === "string" ? args["command"]
    : typeof args["program"] === "string" ? args["program"] : null;
  if (command !== null) {
    return { summary: commandText(command, args), command: true };
  }

  if (toolName === "read_file" || toolName === "list_files") {
    return typeof args["path"] === "string"
      ? { summary: clip(sanitize(args["path"]), defaultLimits.maxLineChars), command: false }
      : emptySummary;
  }
  if (toolName === "search_text") {
    const query = args["query"];
    const pattern = args["pattern"];
    if (typeof query === "string" && query.length > 0) {
      return { summary: clip(sanitize(query), defaultLimits.maxLineChars), command: false };
    }
    if (typeof pattern === "string" && pattern.length > 0) {
      return { summary: clip(sanitize(pattern), defaultLimits.maxLineChars), command: false };
    }
    return emptySummary;
  }
  if (toolName === "apply_patch") {
    const changes = Array.isArray(args["changes"]) ? args["changes"] : [];
    let added = 0;
    let removed = 0;
    let moved = 0;
    for (const change of changes) {
      if (typeof change !== "object" || change === null || Array.isArray(change)) continue;
      const record = change as Record<string, unknown>;
      switch (patchOperation(record)) {
        case "create":
          added += countLines(record["content"]);
          break;
        case "delete":
          removed += 1;
          break;
        case "move":
          moved += 1;
          break;
        default:
          added += countLines(record["replace"]);
          removed += countLines(record["find"]);
          break;
      }
    }
    const fileLabel = changes.length === 1 ? "1 file" : `${changes.length} files`;
    const movedSuffix = moved > 0 ? `, ${moved} moved` : "";
    return { summary: `${fileLabel} (+${added} -${removed}${movedSuffix})`, command: false };
  }
  if (toolName.startsWith("mcp__")) {
    return { summary: mcpSummary(args), command: false };
  }
  return emptySummary;
}

function parseArguments(argumentsJson: string, maxChars: number): Record<string, unknown> | null {
  if (argumentsJson.length > maxChars) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

/**
 * Unified-style diff preview: a file header (`path (+N -M)`) followed by `-`/
 * `+` lines, with a `⋮` separator between files. The header carries its own
 * insertion/deletion counts so the line is self-describing even without colour.
 * `create` renders `+` content lines, `delete` renders a removal summary, and
 * `move` renders a `from → to` path transition. Unknown or malformed changes
 * degrade to a bounded generic entry rather than throwing.
 */
function patchCard(changes: readonly unknown[], limits: Required<ToolCardLimits>): readonly string[] {
  const lines: string[] = [];
  let fileIndex = 0;
  for (const change of changes.slice(0, limits.maxChanges)) {
    if (typeof change !== "object" || change === null || Array.isArray(change)) continue;
    const record = change as Record<string, unknown>;
    const relativePath = record["relativePath"] ?? record["path"];
    const block: string[] = [];
    switch (patchOperation(record)) {
      case "create": {
        const content = record["content"];
        if (typeof relativePath === "string") {
          block.push(`${clip(sanitize(relativePath), limits.maxLineChars)} (+${countLines(content)} -0)`);
        }
        appendDiffSide(block, content, "+", limits);
        break;
      }
      case "delete": {
        if (typeof relativePath === "string") {
          block.push(`${clip(sanitize(relativePath), limits.maxLineChars)} (deleted)`);
        }
        break;
      }
      case "move": {
        const destinationPath = record["destinationPath"];
        const from = typeof relativePath === "string" ? clip(sanitize(relativePath), limits.maxLineChars) : null;
        const to = typeof destinationPath === "string" ? clip(sanitize(destinationPath), limits.maxLineChars) : null;
        if (from !== null && to !== null) {
          block.push(clip(`${from} → ${to} (moved)`, limits.maxLineChars));
        } else if (from !== null) {
          block.push(clip(`${from} (moved)`, limits.maxLineChars));
        } else if (to !== null) {
          block.push(clip(`${to} (moved)`, limits.maxLineChars));
        }
        break;
      }
      default: {
        const removed = countLines(record["find"]);
        const added = countLines(record["replace"]);
        if (typeof relativePath === "string") {
          block.push(`${clip(sanitize(relativePath), limits.maxLineChars)} (+${added} -${removed})`);
        }
        appendDiffSide(block, record["find"], "-", limits);
        appendDiffSide(block, record["replace"], "+", limits);
        break;
      }
    }
    if (block.length === 0) continue;
    if (fileIndex > 0) lines.push("⋮");
    fileIndex += 1;
    lines.push(...block);
  }
  if (changes.length > limits.maxChanges) {
    lines.push(`… ${changes.length - limits.maxChanges} more file(s)`);
  }
  return lines;
}

type PatchOperation = "update" | "create" | "delete" | "move";

/**
 * Resolves the change operation. A missing `op` is the legacy find/replace
 * shape; unrecognised values also degrade to that safe default.
 */
function patchOperation(record: Record<string, unknown>): PatchOperation {
  const op = record["op"];
  if (op === undefined || op === null) return "update";
  if (op === "update" || op === "create" || op === "delete" || op === "move") return op;
  return "update";
}

function appendDiffSide(
  lines: string[],
  value: unknown,
  prefix: "-" | "+",
  limits: Required<ToolCardLimits>,
): void {
  if (typeof value !== "string" || value.length === 0) return;
  const all = splitLines(value);
  for (const line of all.slice(0, limits.maxDiffLinesPerSide)) {
    lines.push(`${prefix} ${clip(sanitize(line), limits.maxLineChars)}`);
  }
  if (all.length > limits.maxDiffLinesPerSide) {
    lines.push(`${prefix} … ${all.length - limits.maxDiffLinesPerSide} more line(s)`);
  }
}

function commandText(command: string, args: Record<string, unknown>): string {
  const parts = [command];
  const argArray = Array.isArray(args["args"]) ? args["args"] : Array.isArray(args["argv"]) ? args["argv"] : null;
  if (argArray !== null) {
    for (const value of argArray) {
      if (typeof value === "string") parts.push(value);
    }
  }
  return clip(sanitize(parts.join(" ")), defaultLimits.maxLineChars);
}

/** First string argument, else the first argument rendered as `key=value`. */
function mcpSummary(args: Record<string, unknown>): string {
  for (const value of Object.values(args)) {
    if (typeof value === "string" && value.length > 0) return clip(sanitize(value), defaultLimits.maxLineChars);
  }
  const first = Object.entries(args)[0];
  if (first === undefined) return "";
  const [key, value] = first;
  return clip(sanitize(`${key}=${scalarText(value)}`), defaultLimits.maxLineChars);
}

function scalarText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function countLines(value: unknown): number {
  return typeof value === "string" ? splitLines(value).length : 0;
}

function splitLines(text: string): readonly string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function sanitize(line: string): string {
  return line.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
}

function clip(line: string, maxChars: number): string {
  return line.length > maxChars ? `${line.slice(0, maxChars)}…` : line;
}

function withoutUndefined(limits: ToolCardLimits): Partial<Required<ToolCardLimits>> {
  return {
    ...(limits.maxChanges === undefined ? {} : { maxChanges: limits.maxChanges }),
    ...(limits.maxDiffLinesPerSide === undefined ? {} : { maxDiffLinesPerSide: limits.maxDiffLinesPerSide }),
    ...(limits.maxLineChars === undefined ? {} : { maxLineChars: limits.maxLineChars }),
    ...(limits.maxArgumentsChars === undefined ? {} : { maxArgumentsChars: limits.maxArgumentsChars }),
  };
}
