import { ConfigError } from "../../application/config/schema.js";

/**
 * Strict TOML 1.0 reader for configuration files.
 *
 * Output is plain data of the same shape the JSONC parser produces (objects,
 * arrays, strings, finite-or-special numbers, booleans). Date-times have no
 * JSON equivalent and are returned as their validated source text. Limits match
 * the JSONC parser: 128 KiB, 32 levels, 4096 nodes and a bounded string size.
 * Every failure is a fixed `CONFIG_INVALID`; no message echoes document content.
 *
 * Deliberate deviations from "all of TOML":
 * - integers outside the JavaScript safe-integer range are rejected instead of
 *   silently losing precision;
 * - a leading byte-order mark is rejected, like in the JSONC parser;
 * - TOML 1.1 relaxations (newlines in inline tables, `\e`, optional seconds)
 *   are not accepted.
 */

const maxFileBytes = 131_072;
const maxStringLength = 65_536;
const maxDepth = 32;
const maxNodes = 4_096;

type Table = Record<string, unknown>;
/**
 * How a table or array came to exist; decides whether it can still be extended.
 * - explicit: defined by a `[header]` (or an `[[array]]` element)
 * - implicit: created only as the parent of a deeper header
 * - dotted: created by a dotted key inside a table body
 * - inline: `{ ... }`, sealed
 * - aot: array of tables created by `[[header]]`
 * - static: `[ ... ]` value array, sealed
 */
type Kind = "explicit" | "implicit" | "dotted" | "inline" | "aot" | "static";

export function parseToml(text: string): unknown {
  return new TomlParser(text).document();
}

/** Parses exactly one TOML value (surrounding blanks allowed), e.g. for `-c key=value`. */
export function parseTomlValue(text: string): unknown {
  return new TomlParser(text).singleValue();
}

function invalid(): never {
  throw new ConfigError();
}

function isDigit(character: string | undefined): boolean {
  return character !== undefined && character >= "0" && character <= "9";
}

function isBareKeyCharacter(character: string | undefined): boolean {
  return character !== undefined && (
    (character >= "a" && character <= "z") || (character >= "A" && character <= "Z") ||
    isDigit(character) || character === "_" || character === "-");
}

function isDangerousKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

/** TOML allows tab in strings and comments but no other control character. */
function isForbiddenControl(code: number): boolean {
  return (code < 0x20 && code !== 0x09) || code === 0x7f;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

const datePattern = /^(\d{4})-(\d{2})-(\d{2})$/u;
const timePattern = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/u;
const offsetPattern = /^(?:[Zz]|[+-](\d{2}):(\d{2}))$/u;

function validDate(value: string): boolean {
  const match = datePattern.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

function validTime(value: string): boolean {
  const match = timePattern.exec(value);
  // 60 is the RFC 3339 leap second.
  return match !== null && Number(match[1]) <= 23 && Number(match[2]) <= 59 && Number(match[3]) <= 60;
}

function validOffset(value: string): boolean {
  const match = offsetPattern.exec(value);
  return match !== null && (match[1] === undefined || (Number(match[1]) <= 23 && Number(match[2]) <= 59));
}

/** Returns true when `token` is a TOML offset/local date-time, local date or local time. */
function validDateTime(token: string): boolean {
  if (/^\d{2}:/u.test(token)) return validTime(token);
  const split = /^(\d{4}-\d{2}-\d{2})(?:[Tt ](.+))?$/u.exec(token);
  if (!split) return false;
  if (!validDate(split[1]!)) return false;
  const rest = split[2];
  if (rest === undefined) return true;
  const zone = /(?:[Zz]|[+-]\d{2}:\d{2})$/u.exec(rest);
  if (zone === null) return validTime(rest);
  return validTime(rest.slice(0, rest.length - zone[0].length)) && validOffset(zone[0]);
}

const decimalInteger = /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/u;
const prefixedInteger = /^0(?:x[0-9a-fA-F](?:_?[0-9a-fA-F])*|o[0-7](?:_?[0-7])*|b[01](?:_?[01])*)$/u;
const floatPattern = /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/u;

const int64Min = -(2n ** 63n);
const int64Max = 2n ** 63n - 1n;

function safeInteger(value: bigint): number {
  if (value < int64Min || value > int64Max) invalid();
  const output = Number(value);
  if (!Number.isSafeInteger(output)) invalid();
  return output === 0 ? 0 : output;
}

function classifyScalar(token: string): unknown {
  if (token === "true") return true;
  if (token === "false") return false;
  if (decimalInteger.test(token)) return safeInteger(BigInt(token.replaceAll("_", "")));
  if (prefixedInteger.test(token)) return safeInteger(BigInt(token.replaceAll("_", "")));
  if (floatPattern.test(token) && /[.eE]/u.test(token)) {
    const output = Number(token.replaceAll("_", ""));
    // Overflowing literals would become infinity; only the explicit `inf` is allowed.
    if (!Number.isFinite(output)) invalid();
    return output === 0 ? 0 : output;
  }
  if (token === "inf" || token === "+inf") return Infinity;
  if (token === "-inf") return -Infinity;
  if (token === "nan" || token === "+nan" || token === "-nan") return Number.NaN;
  if (validDateTime(token)) return token;
  return invalid();
}

class TomlParser {
  private offset = 0;
  private nodes = 0;
  private readonly kinds = new Map<object, Kind>();

  constructor(private readonly text: string) {
    if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > maxFileBytes) invalid();
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(index + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) invalid();
        index += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        invalid();
      }
    }
  }

  document(): Table {
    const root: Table = {};
    this.kinds.set(root, "explicit");
    let current = root;
    let currentDepth = 0;
    for (;;) {
      this.skipBlank();
      if (this.atEnd()) break;
      if (this.text[this.offset] === "[") {
        const header = this.header(root);
        current = header.table;
        currentDepth = header.depth;
      } else {
        this.keyValue(current, currentDepth);
      }
      this.endOfLine();
    }
    return root;
  }

  singleValue(): unknown {
    this.skipWhitespace();
    const output = this.value(0);
    this.skipWhitespace();
    if (!this.atEnd()) invalid();
    return output;
  }

  private atEnd(): boolean {
    return this.offset >= this.text.length;
  }

  private countNode(): void {
    this.nodes += 1;
    if (this.nodes > maxNodes) invalid();
  }

  private skipWhitespace(): void {
    while (this.text[this.offset] === " " || this.text[this.offset] === "\t") this.offset += 1;
  }

  private skipComment(): void {
    if (this.text[this.offset] !== "#") return;
    this.offset += 1;
    while (!this.atEnd()) {
      const code = this.text.charCodeAt(this.offset);
      if (code === 0x0a || code === 0x0d) return;
      if (isForbiddenControl(code)) invalid();
      this.offset += 1;
    }
  }

  /** Consumes one LF or CRLF; a bare CR is invalid. */
  private newline(): boolean {
    const character = this.text[this.offset];
    if (character === "\n") {
      this.offset += 1;
      return true;
    }
    if (character === "\r") {
      if (this.text[this.offset + 1] !== "\n") invalid();
      this.offset += 2;
      return true;
    }
    return false;
  }

  /** Skips whitespace, comments and blank lines. */
  private skipBlank(): void {
    for (;;) {
      this.skipWhitespace();
      this.skipComment();
      if (!this.newline()) return;
    }
  }

  private endOfLine(): void {
    this.skipWhitespace();
    this.skipComment();
    if (this.atEnd()) return;
    if (!this.newline()) invalid();
  }

  private expect(character: string): void {
    if (this.text[this.offset] !== character) invalid();
    this.offset += 1;
  }

  private header(root: Table): { table: Table; depth: number } {
    this.offset += 1;
    const isArray = this.text[this.offset] === "[";
    if (isArray) this.offset += 1;
    const keys = this.keyPath();
    this.skipWhitespace();
    this.expect("]");
    if (isArray) this.expect("]");
    if (keys.length > maxDepth) invalid();

    let table = root;
    for (let index = 0; index < keys.length - 1; index += 1) {
      const key = keys[index]!;
      if (!Object.hasOwn(table, key)) {
        const created: Table = {};
        this.kinds.set(created, "implicit");
        table[key] = created;
        table = created;
        continue;
      }
      table = this.descend(table[key]);
    }

    const last = keys[keys.length - 1]!;
    if (isArray) {
      if (!Object.hasOwn(table, last)) {
        const array: unknown[] = [];
        this.kinds.set(array, "aot");
        table[last] = array;
      }
      const array = table[last];
      if (!Array.isArray(array) || this.kinds.get(array) !== "aot") invalid();
      const element: Table = {};
      this.kinds.set(element, "explicit");
      array.push(element);
      return { table: element, depth: keys.length };
    }
    if (!Object.hasOwn(table, last)) {
      const created: Table = {};
      this.kinds.set(created, "explicit");
      table[last] = created;
      return { table: created, depth: keys.length };
    }
    const existing = table[last];
    // A table first seen only as a parent may be defined once, later.
    if (!isTable(existing) || this.kinds.get(existing) !== "implicit") invalid();
    this.kinds.set(existing, "explicit");
    return { table: existing, depth: keys.length };
  }

  /** Steps through an intermediate header segment; sealed values cannot be extended. */
  private descend(value: unknown): Table {
    if (Array.isArray(value)) {
      if (this.kinds.get(value) !== "aot" || value.length === 0) invalid();
      const last: unknown = value[value.length - 1];
      if (!isTable(last)) invalid();
      return last;
    }
    if (!isTable(value)) invalid();
    const kind = this.kinds.get(value);
    if (kind !== "explicit" && kind !== "implicit" && kind !== "dotted") invalid();
    return value;
  }

  private keyValue(table: Table, depth: number): void {
    const keys = this.keyPath();
    this.skipWhitespace();
    this.expect("=");
    this.skipWhitespace();
    this.assign(table, keys, depth);
  }

  /** Parses the value after `=` and stores it under a (possibly dotted) key. */
  private assign(table: Table, keys: readonly string[], depth: number): void {
    if (depth + keys.length > maxDepth) invalid();
    let target = table;
    for (let index = 0; index < keys.length - 1; index += 1) {
      const key = keys[index]!;
      if (!Object.hasOwn(target, key)) {
        const created: Table = {};
        this.kinds.set(created, "dotted");
        target[key] = created;
        target = created;
        continue;
      }
      const existing = target[key];
      if (!isTable(existing) || this.kinds.get(existing) !== "dotted") invalid();
      target = existing;
    }
    const last = keys[keys.length - 1]!;
    if (Object.hasOwn(target, last)) invalid();
    target[last] = this.value(depth + keys.length);
  }

  private keyPath(): string[] {
    const keys: string[] = [];
    for (;;) {
      this.skipWhitespace();
      this.countNode();
      keys.push(this.key());
      this.skipWhitespace();
      if (this.text[this.offset] !== ".") return keys;
      this.offset += 1;
      if (keys.length >= maxDepth) invalid();
    }
  }

  private key(): string {
    const character = this.text[this.offset];
    let output: string;
    if (character === '"') {
      this.offset += 1;
      output = this.basicString(false);
    } else if (character === "'") {
      this.offset += 1;
      output = this.literalString(false);
    } else {
      const start = this.offset;
      while (isBareKeyCharacter(this.text[this.offset])) this.offset += 1;
      if (this.offset === start) invalid();
      output = this.text.slice(start, this.offset);
    }
    if (isDangerousKey(output)) invalid();
    return output;
  }

  private value(depth: number): unknown {
    this.countNode();
    const character = this.text[this.offset];
    if (character === '"') {
      if (this.text.startsWith('"""', this.offset)) {
        this.offset += 3;
        return this.basicString(true);
      }
      this.offset += 1;
      return this.basicString(false);
    }
    if (character === "'") {
      if (this.text.startsWith("'''", this.offset)) {
        this.offset += 3;
        return this.literalString(true);
      }
      this.offset += 1;
      return this.literalString(false);
    }
    if (character === "[") return this.array(depth);
    if (character === "{") return this.inlineTable(depth);
    return this.scalar();
  }

  private array(depth: number): unknown[] {
    if (depth >= maxDepth) invalid();
    this.offset += 1;
    const output: unknown[] = [];
    this.kinds.set(output, "static");
    for (;;) {
      this.skipBlank();
      if (this.text[this.offset] === "]") {
        this.offset += 1;
        return output;
      }
      output.push(this.value(depth + 1));
      this.skipBlank();
      if (this.text[this.offset] === ",") {
        this.offset += 1;
      } else if (this.text[this.offset] === "]") {
        this.offset += 1;
        return output;
      } else {
        invalid();
      }
    }
  }

  private inlineTable(depth: number): Table {
    if (depth >= maxDepth) invalid();
    this.offset += 1;
    const output: Table = {};
    this.skipWhitespace();
    if (this.text[this.offset] === "}") {
      this.offset += 1;
      this.kinds.set(output, "inline");
      return output;
    }
    for (;;) {
      const keys = this.keyPath();
      this.skipWhitespace();
      this.expect("=");
      this.skipWhitespace();
      this.assign(output, keys, depth + 1);
      this.skipWhitespace();
      if (this.text[this.offset] === ",") {
        // No trailing comma in TOML 1.0: a key must follow.
        this.offset += 1;
      } else if (this.text[this.offset] === "}") {
        this.offset += 1;
        this.kinds.set(output, "inline");
        // Tables born from dotted keys inside it are sealed along with it.
        return output;
      } else {
        invalid();
      }
    }
  }

  private scalar(): unknown {
    const start = this.offset;
    const readToken = (): void => {
      for (;;) {
        const character = this.text[this.offset];
        if (character === undefined || character === " " || character === "\t" || character === "\n" ||
          character === "\r" || character === "," || character === "]" || character === "}" || character === "#") return;
        this.offset += 1;
      }
    };
    readToken();
    // A date and a time may be separated by one space instead of `T`.
    if (datePattern.test(this.text.slice(start, this.offset)) && this.text[this.offset] === " " &&
      isDigit(this.text[this.offset + 1])) {
      this.offset += 1;
      readToken();
    }
    const token = this.text.slice(start, this.offset);
    if (token.length === 0 || token.length > 64) invalid();
    return classifyScalar(token);
  }

  private append(output: string, addition: string): string {
    const next = output + addition;
    if (next.length > maxStringLength) invalid();
    return next;
  }

  /** The opening quote(s) are already consumed. */
  private basicString(multiline: boolean): string {
    let output = "";
    if (multiline) this.newline();
    while (!this.atEnd()) {
      const character = this.text[this.offset]!;
      if (character === '"') {
        if (!multiline) {
          this.offset += 1;
          return output;
        }
        const run = this.quoteRun('"');
        if (run >= 3) {
          if (run > 5) invalid();
          this.offset += run;
          return this.append(output, '"'.repeat(run - 3));
        }
        output = this.append(output, '"'.repeat(run));
        this.offset += run;
      } else if (character === "\\") {
        output = this.append(output, this.escape(multiline));
      } else if (multiline && (character === "\n" || character === "\r")) {
        this.newline();
        output = this.append(output, "\n");
      } else {
        if (isForbiddenControl(character.charCodeAt(0))) invalid();
        output = this.append(output, character);
        this.offset += 1;
      }
    }
    return invalid();
  }

  private literalString(multiline: boolean): string {
    let output = "";
    if (multiline) this.newline();
    while (!this.atEnd()) {
      const character = this.text[this.offset]!;
      if (character === "'") {
        if (!multiline) {
          this.offset += 1;
          return output;
        }
        const run = this.quoteRun("'");
        if (run >= 3) {
          if (run > 5) invalid();
          this.offset += run;
          return this.append(output, "'".repeat(run - 3));
        }
        output = this.append(output, "'".repeat(run));
        this.offset += run;
      } else if (multiline && (character === "\n" || character === "\r")) {
        this.newline();
        output = this.append(output, "\n");
      } else {
        if (isForbiddenControl(character.charCodeAt(0))) invalid();
        output = this.append(output, character);
        this.offset += 1;
      }
    }
    return invalid();
  }

  private quoteRun(quote: string): number {
    let run = 0;
    while (this.text[this.offset + run] === quote) run += 1;
    return run;
  }

  /** Reads a backslash escape; a multi-line line continuation yields the empty string. */
  private escape(multiline: boolean): string {
    this.offset += 1;
    const escaped = this.text[this.offset];
    if (escaped === undefined) return invalid();
    if (multiline && (escaped === " " || escaped === "\t" || escaped === "\n" || escaped === "\r")) {
      this.skipWhitespace();
      if (!this.newline()) invalid();
      for (;;) {
        this.skipWhitespace();
        if (!this.newline()) return "";
      }
    }
    this.offset += 1;
    switch (escaped) {
      case "b": return "\b";
      case "t": return "\t";
      case "n": return "\n";
      case "f": return "\f";
      case "r": return "\r";
      case '"': return '"';
      case "\\": return "\\";
      case "u": return this.unicode(4);
      case "U": return this.unicode(8);
      default: return invalid();
    }
  }

  private unicode(length: number): string {
    const digits = this.text.slice(this.offset, this.offset + length);
    if (digits.length !== length || !/^[0-9a-fA-F]+$/u.test(digits)) invalid();
    this.offset += length;
    const code = Number.parseInt(digits, 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) invalid();
    return String.fromCodePoint(code);
  }
}

function isTable(value: unknown): value is Table {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
