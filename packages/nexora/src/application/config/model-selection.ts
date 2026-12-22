import type { ConfigModelSelection } from "./schema.js";

/**
 * Persisting a TUI model switch writes only the existing top-level `model`
 * field of the user configuration. Error codes are a closed vocabulary: no
 * path, document content or credential is ever part of a result.
 */
export const modelPersistErrorCodes = [
  "model_persist_invalid_selection",
  "model_persist_unreadable",
  "model_persist_invalid",
  "model_persist_unsupported",
  "model_persist_write_failed",
  "model_persist_failed",
] as const;

export type ModelPersistErrorCode = (typeof modelPersistErrorCodes)[number];

export type ModelPersistResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: ModelPersistErrorCode };

export class ModelPersistError extends Error {
  readonly code: ModelPersistErrorCode;

  constructor(code: ModelPersistErrorCode) {
    super(`Model selection persistence rejected: ${code}`);
    this.name = "ModelPersistError";
    this.code = code;
  }
}

const knownModelPersistErrorCodes: ReadonlySet<string> = new Set(modelPersistErrorCodes);

export function isModelPersistErrorCode(value: unknown): value is ModelPersistErrorCode {
  return typeof value === "string" && knownModelPersistErrorCodes.has(value);
}

/** Maps an unrecognized code onto the generic failure code so notices stay fixed. */
export function normalizeModelPersistCode(value: unknown): ModelPersistErrorCode {
  return isModelPersistErrorCode(value) ? value : "model_persist_failed";
}

function invalid(): never {
  throw new ModelPersistError("model_persist_invalid");
}

function unsupported(): never {
  throw new ModelPersistError("model_persist_unsupported");
}

function assertSelection(selection: { readonly provider: string; readonly id: string }): ConfigModelSelection {
  if (typeof selection.provider !== "string" || typeof selection.id !== "string") {
    throw new ModelPersistError("model_persist_invalid_selection");
  }
  return { provider: selection.provider, id: selection.id };
}

function serializeSelection(selection: ConfigModelSelection): string {
  return `{ "provider": ${JSON.stringify(selection.provider)}, "id": ${JSON.stringify(selection.id)} }`;
}

// ---------------------------------------------------------------------------
// JSONC splice: locate only the top-level `model` property (or the insertion
// point before the root's closing brace) and edit that span. Every other byte
// — fields, comments, formatting — is preserved.
// ---------------------------------------------------------------------------

const maxJsoncDepth = 32;

function skipJsoncTrivia(text: string, offset: number): number {
  while (offset < text.length) {
    const character = text[offset];
    if (character === " " || character === "\t" || character === "\n" || character === "\r") {
      offset += 1;
    } else if (character === "/" && text[offset + 1] === "/") {
      offset += 2;
      while (offset < text.length && text[offset] !== "\n" && text[offset] !== "\r") offset += 1;
    } else if (character === "/" && text[offset + 1] === "*") {
      offset += 2;
      while (offset < text.length && !(text[offset] === "*" && text[offset + 1] === "/")) offset += 1;
      if (offset >= text.length) invalid();
      offset += 2;
    } else {
      return offset;
    }
  }
  return offset;
}

function scanJsoncString(text: string, offset: number): { readonly end: number; readonly value: string } {
  let cursor = offset + 1;
  let output = "";
  while (cursor < text.length) {
    const character = text[cursor]!;
    cursor += 1;
    if (character === '"') return { end: cursor, value: output };
    if (character.charCodeAt(0) < 0x20) invalid();
    if (character !== "\\") {
      output += character;
      continue;
    }
    const escaped = text[cursor];
    cursor += 1;
    switch (escaped) {
      case '"': case "\\": case "/": output += escaped; break;
      case "b": output += "\b"; break;
      case "f": output += "\f"; break;
      case "n": output += "\n"; break;
      case "r": output += "\r"; break;
      case "t": output += "\t"; break;
      case "u": {
        let code = 0;
        for (let index = 0; index < 4; index += 1) {
          const digit = text[cursor]?.charCodeAt(0);
          if (digit === undefined) invalid();
          let value: number;
          if (digit >= 48 && digit <= 57) value = digit - 48;
          else if (digit >= 65 && digit <= 70) value = digit - 65 + 10;
          else if (digit >= 97 && digit <= 102) value = digit - 97 + 10;
          else invalid();
          code = code * 16 + value;
          cursor += 1;
        }
        output += String.fromCharCode(code);
        break;
      }
      default: invalid();
    }
  }
  return invalid();
}

function isJsoncDigit(character: string | undefined): boolean {
  return character !== undefined && character >= "0" && character <= "9";
}

function scanJsoncNumber(text: string, offset: number): number {
  const start = offset;
  if (text[offset] === "-") offset += 1;
  if (text[offset] === "0") {
    offset += 1;
  } else {
    if (!isJsoncDigit(text[offset]) || text[offset] === "0") invalid();
    while (isJsoncDigit(text[offset])) offset += 1;
  }
  if (text[offset] === ".") {
    offset += 1;
    if (!isJsoncDigit(text[offset])) invalid();
    while (isJsoncDigit(text[offset])) offset += 1;
  }
  if (text[offset] === "e" || text[offset] === "E") {
    offset += 1;
    if (text[offset] === "+" || text[offset] === "-") offset += 1;
    if (!isJsoncDigit(text[offset])) invalid();
    while (isJsoncDigit(text[offset])) offset += 1;
  }
  if (!Number.isFinite(Number(text.slice(start, offset)))) invalid();
  return offset;
}

function skipJsoncValue(text: string, offset: number, depth: number): number {
  offset = skipJsoncTrivia(text, offset);
  const character = text[offset];
  if (character === '"') return scanJsoncString(text, offset).end;
  if (character === "{" || character === "[") {
    if (depth >= maxJsoncDepth) invalid();
    const close = character === "{" ? "}" : "]";
    offset += 1;
    offset = skipJsoncTrivia(text, offset);
    if (text[offset] === close) return offset + 1;
    while (true) {
      if (character === "{") {
        offset = skipJsoncTrivia(text, offset);
        const key = scanJsoncString(text, offset);
        offset = skipJsoncTrivia(text, key.end);
        if (text[offset] !== ":") invalid();
        offset = skipJsoncValue(text, offset + 1, depth + 1);
      } else {
        offset = skipJsoncValue(text, offset, depth + 1);
      }
      offset = skipJsoncTrivia(text, offset);
      if (text[offset] === close) return offset + 1;
      if (text[offset] !== ",") invalid();
      offset = skipJsoncTrivia(text, offset + 1);
      if (text[offset] === close) return offset + 1;
    }
  }
  if (character === "-" || isJsoncDigit(character)) return scanJsoncNumber(text, offset);
  for (const keyword of ["true", "false", "null"] as const) {
    if (text.startsWith(keyword, offset)) return offset + keyword.length;
  }
  return invalid();
}

interface TopLevelProperty {
  readonly key: string;
  readonly keyStart: number;
  readonly valueStart: number;
  readonly valueEnd: number;
}

interface LocatedRootObject {
  readonly open: number;
  readonly close: number;
  readonly properties: readonly TopLevelProperty[];
  readonly trailingComma: boolean;
}

function locateRootObject(text: string): LocatedRootObject {
  let offset = skipJsoncTrivia(text, 0);
  if (text[offset] !== "{") invalid();
  const open = offset;
  offset = skipJsoncTrivia(text, offset + 1);
  if (text[offset] === "}") return { open, close: offset, properties: [], trailingComma: false };
  const properties: TopLevelProperty[] = [];
  while (true) {
    offset = skipJsoncTrivia(text, offset);
    const keyStart = offset;
    const key = scanJsoncString(text, offset);
    offset = skipJsoncTrivia(text, key.end);
    if (text[offset] !== ":") invalid();
    offset = skipJsoncTrivia(text, offset + 1);
    const valueStart = offset;
    const valueEnd = skipJsoncValue(text, valueStart, 0);
    properties.push({ key: key.value, keyStart, valueStart, valueEnd });
    offset = skipJsoncTrivia(text, valueEnd);
    if (text[offset] === "}") return { open, close: offset, properties, trailingComma: false };
    if (text[offset] !== ",") invalid();
    offset = skipJsoncTrivia(text, offset + 1);
    if (text[offset] === "}") return { open, close: offset, properties, trailingComma: true };
  }
}

function detectJsoncIndent(text: string, properties: readonly TopLevelProperty[]): string {
  for (const property of properties) {
    const lineStart = text.lastIndexOf("\n", property.keyStart - 1) + 1;
    const prefix = text.slice(lineStart, property.keyStart);
    if (prefix.length > 0 && /^[ \t]+$/u.test(prefix)) return prefix;
  }
  const match = /\n([ \t]+)\S/u.exec(text);
  return match?.[1] ?? "  ";
}

/**
 * Replaces the top-level `model` value or inserts a new top-level `model`
 * property while preserving all other fields, comments and indentation.
 */
export function spliceModelSelectionIntoJsonc(
  text: string,
  selection: { readonly provider: string; readonly id: string },
): string {
  const normalized = assertSelection(selection);
  const root = locateRootObject(text);
  const models = root.properties.filter((property) => property.key === "model");
  if (models.length > 1) invalid();
  const serialized = serializeSelection(normalized);
  if (models.length === 1) {
    const property = models[0]!;
    return text.slice(0, property.valueStart) + serialized + text.slice(property.valueEnd);
  }

  const entry = `"model": ${serialized}`;
  const inner = text.slice(root.open + 1, root.close);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  if (!/[\r\n]/u.test(inner)) {
    if (root.properties.length === 0) {
      if (inner.trim().length === 0) return text.slice(0, root.open + 1) + ` ${entry} ` + text.slice(root.close);
      return text.slice(0, root.close) + ` ${entry} ` + text.slice(root.close);
    }
    if (root.trailingComma) {
      const before = text.slice(0, root.close);
      const separator = /\s$/u.test(before) ? "" : " ";
      return text.slice(0, root.close) + separator + entry + text.slice(root.close);
    }
    const last = root.properties[root.properties.length - 1]!;
    return text.slice(0, last.valueEnd) + `, ${entry}` + text.slice(last.valueEnd);
  }

  const indent = detectJsoncIndent(text, root.properties);
  let output = text;
  let closeOffset = root.close;
  if (root.properties.length > 0 && !root.trailingComma) {
    const last = root.properties[root.properties.length - 1]!;
    output = output.slice(0, last.valueEnd) + "," + output.slice(last.valueEnd);
    closeOffset += 1;
  }
  const entryLine = `${indent}${entry}${root.trailingComma ? "," : ""}`;
  const lineStart = output.lastIndexOf("\n", closeOffset - 1) + 1;
  const beforeClose = output.slice(lineStart, closeOffset);
  if (beforeClose.trim() === "") {
    return output.slice(0, lineStart) + entryLine + eol + output.slice(lineStart);
  }
  return output.slice(0, closeOffset) + `${eol}${entryLine}${eol}` + output.slice(closeOffset);
}

// ---------------------------------------------------------------------------
// TOML splice: Codex-style `config.toml` has no schemaVersion. Only a simple
// top-level `model` assignment (or insertion before the first table header) is
// supported; anything ambiguous fails with `model_persist_unsupported` and the
// original file is left untouched.
// ---------------------------------------------------------------------------

function skipTomlString(text: string, start: number): number {
  const quote = text[start];
  if (quote === '"' && text.startsWith('"""', start)) {
    let cursor = start + 3;
    while (cursor < text.length) {
      if (text[cursor] === "\\") {
        cursor += 2;
        continue;
      }
      if (text.startsWith('"""', cursor)) return cursor + 3;
      cursor += 1;
    }
    return unsupported();
  }
  if (quote === "'" && text.startsWith("'''", start)) {
    const close = text.indexOf("'''", start + 3);
    if (close === -1) return unsupported();
    return close + 3;
  }
  if (quote === '"') {
    let cursor = start + 1;
    while (cursor < text.length) {
      const character = text[cursor]!;
      if (character === "\\") {
        cursor += 2;
        continue;
      }
      if (character === '"') return cursor + 1;
      if (character === "\n" || character === "\r") break;
      cursor += 1;
    }
    return unsupported();
  }
  if (quote === "'") {
    let cursor = start + 1;
    while (cursor < text.length) {
      const character = text[cursor]!;
      if (character === "'") return cursor + 1;
      if (character === "\n" || character === "\r") break;
      cursor += 1;
    }
    return unsupported();
  }
  return unsupported();
}

function scanTomlKeySegment(text: string, start: number): { readonly end: number; readonly key: string } {
  const character = text[start];
  if (character === '"') {
    if (text.startsWith('"""', start)) unsupported();
    const end = skipTomlString(text, start);
    try {
      const key: unknown = JSON.parse(text.slice(start, end));
      if (typeof key !== "string") return unsupported();
      return { end, key };
    } catch {
      return unsupported();
    }
  }
  if (character === "'") {
    if (text.startsWith("'''", start)) unsupported();
    const end = skipTomlString(text, start);
    return { end, key: text.slice(start + 1, end - 1) };
  }
  let cursor = start;
  while (cursor < text.length && /[A-Za-z0-9_-]/u.test(text[cursor]!)) cursor += 1;
  if (cursor === start) return unsupported();
  return { end: cursor, key: text.slice(start, cursor) };
}

function skipTomlValue(text: string, start: number): number {
  const character = text[start];
  if (character === undefined) return unsupported();
  if (character === '"' || character === "'") return skipTomlString(text, start);
  if (character === "[" || character === "{") {
    const stack: string[] = [];
    let cursor = start;
    while (cursor < text.length) {
      const current = text[cursor]!;
      if (current === '"' || current === "'") {
        cursor = skipTomlString(text, cursor);
        continue;
      }
      if (current === "#") {
        while (cursor < text.length && text[cursor] !== "\n" && text[cursor] !== "\r") cursor += 1;
        continue;
      }
      if (current === "[") {
        stack.push("]");
        cursor += 1;
        continue;
      }
      if (current === "{") {
        stack.push("}");
        cursor += 1;
        continue;
      }
      if (current === "]" || current === "}") {
        if (stack.pop() !== current) return unsupported();
        cursor += 1;
        if (stack.length === 0) return cursor;
        continue;
      }
      cursor += 1;
    }
    return unsupported();
  }
  let cursor = start;
  while (cursor < text.length && text[cursor] !== "\n" && text[cursor] !== "\r" && text[cursor] !== "#") cursor += 1;
  while (cursor > start && (text[cursor - 1] === " " || text[cursor - 1] === "\t")) cursor -= 1;
  return cursor === start ? unsupported() : cursor;
}

interface LocatedTomlTopLevel {
  readonly modelValue: { readonly start: number; readonly end: number } | null;
  readonly firstTableOffset: number | null;
}

function locateTomlTopLevel(text: string): LocatedTomlTopLevel {
  let offset = 0;
  let modelValue: { readonly start: number; readonly end: number } | null = null;
  let modelAssignments = 0;
  while (offset < text.length) {
    const lineStart = offset;
    let cursor = offset;
    while (text[cursor] === " " || text[cursor] === "\t") cursor += 1;
    if (cursor >= text.length) break;
    const first = text[cursor]!;
    if (first === "\r" || first === "\n") {
      if (first === "\r" && text[cursor + 1] === "\n") cursor += 1;
      offset = cursor + 1;
      continue;
    }
    if (first === "#") {
      while (cursor < text.length && text[cursor] !== "\n" && text[cursor] !== "\r") cursor += 1;
      if (text[cursor] === "\r" && text[cursor + 1] === "\n") cursor += 1;
      offset = Math.min(cursor + 1, text.length);
      continue;
    }
    if (first === "[") return { modelValue, firstTableOffset: lineStart };

    const keyPath: string[] = [];
    let keyCursor = cursor;
    while (true) {
      const segment = scanTomlKeySegment(text, keyCursor);
      keyPath.push(segment.key);
      keyCursor = segment.end;
      while (text[keyCursor] === " " || text[keyCursor] === "\t") keyCursor += 1;
      if (text[keyCursor] === ".") {
        keyCursor += 1;
        while (text[keyCursor] === " " || text[keyCursor] === "\t") keyCursor += 1;
        continue;
      }
      break;
    }
    if (text[keyCursor] !== "=") return unsupported();
    keyCursor += 1;
    while (text[keyCursor] === " " || text[keyCursor] === "\t") keyCursor += 1;
    const valueStart = keyCursor;
    const valueEnd = skipTomlValue(text, valueStart);
    let tail = valueEnd;
    while (text[tail] === " " || text[tail] === "\t") tail += 1;
    if (tail < text.length && text[tail] !== "#" && text[tail] !== "\n" && text[tail] !== "\r") return unsupported();
    if (keyPath[0] === "model") {
      if (keyPath.length !== 1) return unsupported();
      modelAssignments += 1;
      if (modelAssignments > 1) return unsupported();
      modelValue = { start: valueStart, end: valueEnd };
    }
    let next = tail;
    if (text[next] === "#") {
      while (next < text.length && text[next] !== "\n" && text[next] !== "\r") next += 1;
    }
    if (text[next] === "\r" && text[next + 1] === "\n") next += 1;
    if (text[next] === "\n" || text[next] === "\r") next += 1;
    offset = next;
  }
  return { modelValue, firstTableOffset: null };
}

function tomlString(value: string): string {
  const encoded = JSON.stringify(value);
  if (typeof encoded !== "string") return unsupported();
  return encoded;
}

/** Replaces or inserts top-level `model = { provider = "...", id = "..." }`. */
export function spliceModelSelectionIntoToml(
  text: string,
  selection: { readonly provider: string; readonly id: string },
): string {
  const normalized = assertSelection(selection);
  const located = locateTomlTopLevel(text);
  const serialized = `{ provider = ${tomlString(normalized.provider)}, id = ${tomlString(normalized.id)} }`;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  if (located.modelValue !== null) {
    const value = located.modelValue;
    return text.slice(0, value.start) + serialized + text.slice(value.end);
  }
  const line = `model = ${serialized}`;
  if (located.firstTableOffset !== null) {
    const at = located.firstTableOffset;
    return text.slice(0, at) + line + eol + text.slice(at);
  }
  if (text.length === 0) return line + eol;
  if (text.endsWith("\n")) return text + line + eol;
  return text + eol + line + eol;
}
