import type { JsonValue } from "../domain/json-value.js";

/**
 * Textifies a tool output into complete lines for the TUI surface.
 *
 * The transcript must never lose content to display-layer truncation: every
 * line is returned in full, including long single lines. Strings are taken
 * directly; MCP content blocks are flattened to their text with binary media
 * rendered as placeholders; any other object/array falls back to JSON. An
 * empty or unparsable output yields no lines, so the caller shows only the
 * status. Folding and viewport slicing are presentation concerns handled by the
 * renderer, not content boundaries applied here.
 */
export function previewToolOutput(output: JsonValue, _toolName: string, _command: boolean): readonly string[] {
  return outputToLines(output);
}

/** Complete tool output lines; alias kept explicit for full-history callers. */
export function toolOutputLines(output: JsonValue): readonly string[] {
  return outputToLines(output);
}

function outputToLines(output: JsonValue): string[] {
  if (output === null) return ["null"];
  if (typeof output === "string") return splitLines(output);
  if (typeof output !== "object") return [String(output)];
  if (Array.isArray(output)) return [jsonText(output)];
  const record = output as Record<string, unknown>;
  const content = record["content"];
  if (typeof content === "string") return splitLines(content);
  if (Array.isArray(content)) return contentLines(content);
  return [jsonText(output)];
}

function contentLines(blocks: readonly unknown[]): string[] {
  const lines: string[] = [];
  for (const block of blocks) {
    if (typeof block !== "object" || block === null) {
      lines.push(jsonText(block));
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
      lines.push(jsonText(block));
    }
  }
  return lines;
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return "";
  }
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}
