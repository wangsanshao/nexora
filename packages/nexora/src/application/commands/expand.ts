import { commandLimits } from "./limits.js";

/**
 * Command expansion: template text plus the text typed after the command name
 * become one user message. Pure and total: the result is either the message or
 * a stable error code, and nothing here can read a file, start a process or
 * touch configuration (docs/adr/ADR-0049-custom-commands.md, invariant 4).
 *
 * Template syntax, in full:
 * - `$ARGUMENTS`        the argument text exactly as typed (trimmed at both ends)
 * - `$1` ... `$9`       the Nth argument after quote processing, counted from 1;
 *                       a missing argument is the empty string
 * - `$$`                stays `$$`, and the text after it is not a placeholder
 * - `\$1`, `\$ARGUMENTS`  the placeholder as literal text (the backslash goes)
 * Everything else, including `$HOME`, `$(...)`, `${x}`, `` !`cmd` `` and `@path`,
 * is ordinary text. A `$` followed by two digits (`$100`) is not a placeholder.
 *
 * Expansion is a single left-to-right pass over the template: argument text is
 * appended to the output and never scanned again, so an argument that spells
 * `$1` or `/other` stays text.
 *
 * A template without any placeholder receives the arguments at its end as
 * `ARGUMENTS: <text>`, so the arguments of a command written for a tool that
 * appends them (the common case for prompts that name no placeholder) are not
 * dropped.
 */

export type ExpandErrorCode =
  | "command_args_too_large"
  | "command_args_invalid"
  | "command_args_unterminated_quote"
  | "command_expansion_too_large";

export interface ExpandedCommand {
  readonly text: string;
  /** UTF-8 size of `text`. */
  readonly expandedBytes: number;
  /** Placeholders that resolved to the empty string for lack of an argument. */
  readonly emptyPlaceholders: number;
  /** Arguments that no placeholder consumed (only when the template has placeholders). */
  readonly unusedArguments: number;
  /** True when the arguments were appended because the template names no placeholder. */
  readonly appendedArguments: boolean;
}

export type ExpandResult =
  | ({ readonly ok: true } & ExpandedCommand)
  | { readonly ok: false; readonly code: ExpandErrorCode };

export type SplitArgumentsResult =
  | { readonly ok: true; readonly arguments: readonly string[] }
  | { readonly ok: false; readonly code: ExpandErrorCode };

/**
 * Shell-like word splitting, deliberately small:
 * - whitespace separates words;
 * - `'...'` is literal;
 * - `"..."` is literal except `\"` and `\\`;
 * - outside quotes a backslash makes the next character literal, and a
 *   trailing backslash is a literal backslash;
 * - adjacent quoted and unquoted parts form one word, and `""` is an empty word;
 * - a quote that is never closed is an error, not a guess.
 */
export function splitCommandArguments(text: string): SplitArgumentsResult {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let index = 0;
  while (index < text.length) {
    const character = text[index]!;
    if (character === "'" || character === "\"") {
      inWord = true;
      const close = character;
      index += 1;
      let closed = false;
      while (index < text.length) {
        const inner = text[index]!;
        if (inner === close) {
          closed = true;
          index += 1;
          break;
        }
        const next = text[index + 1];
        if (close === "\"" && inner === "\\" && (next === "\"" || next === "\\")) {
          current += next;
          index += 2;
          continue;
        }
        current += inner;
        index += 1;
      }
      if (!closed) return { ok: false, code: "command_args_unterminated_quote" };
      continue;
    }
    if (character === "\\") {
      inWord = true;
      const next = text[index + 1];
      if (next === undefined) {
        current += "\\";
        index += 1;
      } else {
        // Keep surrogate pairs whole: the escaped character is one code point.
        const escaped = String.fromCodePoint(text.codePointAt(index + 1)!);
        current += escaped;
        index += 1 + escaped.length;
      }
      continue;
    }
    if (/\s/u.test(character)) {
      if (inWord) {
        words.push(current);
        current = "";
        inWord = false;
      }
      index += 1;
      continue;
    }
    inWord = true;
    current += character;
    index += 1;
  }
  if (inWord) words.push(current);
  return { ok: true, arguments: words };
}

type Piece =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "arguments" }
  | { readonly kind: "positional"; readonly index: number };

function isIdentifierCharacter(character: string | undefined): boolean {
  return character !== undefined && /[A-Za-z0-9_]/u.test(character);
}

function isDigit(character: string | undefined): boolean {
  return character !== undefined && character >= "0" && character <= "9";
}

/** The placeholder starting at the `$` at `at`, if there is one. */
function placeholderAt(body: string, at: number): { readonly piece: Piece; readonly length: number } | null {
  if (body.startsWith("ARGUMENTS", at + 1) && !isIdentifierCharacter(body[at + 1 + "ARGUMENTS".length])) {
    return { piece: { kind: "arguments" }, length: 1 + "ARGUMENTS".length };
  }
  const digit = body[at + 1];
  if (digit !== undefined && digit >= "1" && digit <= "9" && !isDigit(body[at + 2])) {
    return { piece: { kind: "positional", index: Number(digit) }, length: 2 };
  }
  return null;
}

function scanTemplate(body: string): readonly Piece[] {
  const pieces: Piece[] = [];
  let text = "";
  const flush = (): void => {
    if (text.length > 0) pieces.push({ kind: "text", text });
    text = "";
  };
  let index = 0;
  while (index < body.length) {
    const character = body[index]!;
    if (character === "\\" && body[index + 1] === "$") {
      const escaped = placeholderAt(body, index + 1);
      if (escaped !== null) {
        text += body.slice(index + 1, index + 1 + escaped.length);
        index += 1 + escaped.length;
        continue;
      }
    }
    if (character === "$") {
      if (body[index + 1] === "$") {
        text += "$$";
        index += 2;
        continue;
      }
      const found = placeholderAt(body, index);
      if (found !== null) {
        flush();
        pieces.push(found.piece);
        index += found.length;
        continue;
      }
    }
    text += character;
    index += 1;
  }
  flush();
  return pieces;
}

/** True when the template names `$ARGUMENTS` or `$1`..`$9` (escaped ones do not count). */
export function templateUsesPlaceholders(body: string): boolean {
  return scanTemplate(body).some((piece) => piece.kind !== "text");
}

export interface ExpandOptions {
  readonly maxArgumentBytes?: number;
  readonly maxExpandedBytes?: number;
}

export function expandCommand(body: string, argumentText: string, options: ExpandOptions = {}): ExpandResult {
  const maxArgumentBytes = options.maxArgumentBytes ?? commandLimits.maxArgumentBytes;
  const maxExpandedBytes = options.maxExpandedBytes ?? commandLimits.maxExpandedBytes;
  if (Buffer.byteLength(argumentText, "utf8") > maxArgumentBytes) return { ok: false, code: "command_args_too_large" };
  if (argumentText.includes("\0")) return { ok: false, code: "command_args_invalid" };
  const raw = argumentText.trim();
  const split = splitCommandArguments(raw);
  if (!split.ok) return split;
  const words = split.arguments;

  const pieces = scanTemplate(body);
  let output = "";
  let usesPlaceholders = false;
  let consumesAll = false;
  let emptyPlaceholders = 0;
  const referenced = new Set<number>();
  for (const piece of pieces) {
    if (piece.kind === "text") {
      output += piece.text;
      continue;
    }
    usesPlaceholders = true;
    if (piece.kind === "arguments") {
      consumesAll = true;
      if (raw.length === 0) emptyPlaceholders += 1;
      output += raw;
      continue;
    }
    const word = words[piece.index - 1];
    referenced.add(piece.index);
    if (word === undefined) emptyPlaceholders += 1;
    else output += word;
  }

  let appendedArguments = false;
  if (!usesPlaceholders && raw.length > 0) {
    output = `${output.trimEnd()}\n\nARGUMENTS: ${raw}`;
    appendedArguments = true;
  }
  const unusedArguments = !usesPlaceholders || consumesAll
    ? 0
    : words.filter((_word, position) => !referenced.has(position + 1)).length;
  const expandedBytes = Buffer.byteLength(output, "utf8");
  if (expandedBytes > maxExpandedBytes) return { ok: false, code: "command_expansion_too_large" };
  return { ok: true, text: output, expandedBytes, emptyPlaceholders, unusedArguments, appendedArguments };
}
