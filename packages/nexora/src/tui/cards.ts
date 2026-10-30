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

/**
 * Builds the body lines of a tool card from committed tool arguments.
 *
 * Cards are local-surface only: they are derived from `ThreadState`, never
 * from protocol payloads, and never enter `jsonl/v1`. Output is bounded in
 * files, lines and characters so a large patch cannot grow a frame without
 * limit.
 */
export function buildToolCard(toolName: string, argumentsJson: string, limits: ToolCardLimits = {}): readonly string[] {
  const resolved = { ...defaultLimits, ...withoutUndefined(limits) };
  if (argumentsJson.length > resolved.maxArgumentsChars) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const args = parsed as Record<string, unknown>;

  const changes = Array.isArray(args["changes"]) ? args["changes"] : null;
  if (changes && (toolName === "apply_patch" || changes.length > 0)) {
    return patchCard(changes, resolved);
  }
  if (typeof args["command"] === "string") {
    return commandCard(args["command"], args["args"], resolved);
  }
  if (typeof args["program"] === "string") {
    return commandCard(args["program"], args["args"], resolved);
  }
  return [];
}

function patchCard(changes: readonly unknown[], limits: Required<ToolCardLimits>): readonly string[] {
  const lines: string[] = [];
  for (const change of changes.slice(0, limits.maxChanges)) {
    if (typeof change !== "object" || change === null || Array.isArray(change)) continue;
    const record = change as Record<string, unknown>;
    const relativePath = record["relativePath"] ?? record["path"];
    if (typeof relativePath === "string") lines.push(clip(sanitize(relativePath), limits.maxLineChars));
    appendDiffSide(lines, record["find"], "-", limits);
    appendDiffSide(lines, record["replace"], "+", limits);
  }
  if (changes.length > limits.maxChanges) {
    lines.push(`… ${changes.length - limits.maxChanges} more file(s)`);
  }
  return lines;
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

function commandCard(command: string, args: unknown, limits: Required<ToolCardLimits>): readonly string[] {
  const parts = [command];
  if (Array.isArray(args)) {
    for (const value of args) {
      if (typeof value === "string") parts.push(value);
    }
  }
  return [`$ ${clip(sanitize(parts.join(" ")), limits.maxLineChars)}`];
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
