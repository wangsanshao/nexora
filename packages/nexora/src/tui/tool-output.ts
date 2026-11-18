import type { JsonValue } from "../domain/json-value.js";

/** Byte budget for a single preview line; longer lines are clipped with `…`. */
const MAX_PREVIEW_LINE_BYTES = 16 * 1024;
/** Line budget for command/apply_patch outputs. */
const COMMAND_MAX_LINES = 5;
/** Line budget for MCP and other tool outputs. */
const DEFAULT_MAX_LINES = 3;

/**
 * Textifies a tool output into bounded preview lines for the TUI surface.
 *
 * Strings are taken directly; MCP content blocks are flattened to their text
 * with binary media rendered as placeholders; any other object/array falls
 * back to a bounded JSON summary. An empty or unparsable output yields no
 * lines, so the caller shows only the status.
 */
export function previewToolOutput(output: JsonValue, toolName: string, command: boolean): readonly string[] {
  const raw = outputToLines(output);
  if (raw.length === 0) return [];
  const maxLines = command || toolName === "apply_patch" ? COMMAND_MAX_LINES : DEFAULT_MAX_LINES;
  const lines: string[] = [];
  for (let index = 0; index < raw.length && index < maxLines; index += 1) {
    lines.push(clipBytes(raw[index]!, MAX_PREVIEW_LINE_BYTES));
  }
  if (raw.length > maxLines) lines.push(`+${raw.length - maxLines} lines`);
  return lines;
}

function outputToLines(output: JsonValue): string[] {
  if (output === null) return ["null"];
  if (typeof output === "string") return splitLines(output);
  if (typeof output !== "object") return [String(output)];
  if (Array.isArray(output)) return [boundedJson(output)];
  const record = output as Record<string, unknown>;
  const content = record["content"];
  if (typeof content === "string") return splitLines(content);
  if (Array.isArray(content)) return contentLines(content);
  return [boundedJson(output)];
}

function contentLines(blocks: readonly unknown[]): string[] {
  const lines: string[] = [];
  for (const block of blocks) {
    if (typeof block !== "object" || block === null) {
      lines.push(boundedJson(block));
      continue;
    }
    const record = block as Record<string, unknown>;
    if (record["type"] === "text" && typeof record["text"] === "string") {
      lines.push(...splitLines(record["text"]));
    } else if (record["type"] === "image") {
      lines.push("Returned image");
    } else if (record["type"] === "audio") {
      lines.push("<audio content>");
    } else {
      lines.push(boundedJson(block));
    }
  }
  return lines;
}

function boundedJson(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? "null";
  } catch {
    return "";
  }
  return clipBytes(text, MAX_PREVIEW_LINE_BYTES);
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Clips to a byte budget while preserving whole code points. */
function clipBytes(line: string, maxBytes: number): string {
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  let out = "";
  let bytes = 0;
  for (const character of line) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += character;
  }
  return `${out}…`;
}
