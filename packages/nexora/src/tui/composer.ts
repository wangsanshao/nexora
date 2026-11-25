/**
 * Composer text editing: grapheme-aligned cursor movement and edit primitives.
 *
 * The composer keeps its text plus a cursor. The cursor is a UTF-16 code-unit
 * index (so `text.slice` composes directly), but it is always snapped to a
 * grapheme-cluster boundary and movement steps by one grapheme, so a wide CJK
 * glyph, a combining mark sequence or an emoji ZWJ sequence never gets split in
 * half. This is the same model Codex's self-hosted TextArea uses (byte index +
 * grapheme movement); here the index unit is a JS string index because Ink has
 * no multi-line text widget and the surface renders the text itself.
 *
 * Multi-line movement only understands hard newlines (`\n`); soft wrapping is
 * left to the terminal and is deliberately not tracked (matching the current
 * "Shift+Enter inserts `\n`" model). See the up/down note in `moveVertical`.
 */
import { displayWidth } from "./status.js";

/** The cursor block glyph drawn at the cursor position. */
export const CURSOR_BLOCK = "▌";

export interface ComposerState {
  readonly text: string;
  /** UTF-16 code-unit index, always on a grapheme-cluster boundary. */
  readonly cursor: number;
}

let segmenter: Intl.Segmenter | undefined;

function graphemeSegmenter(): Intl.Segmenter {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return segmenter;
}

/** A composer state for `text` with the cursor placed at the end. */
export function fromText(text: string): ComposerState {
  return { text, cursor: text.length };
}

/**
 * The largest grapheme boundary strictly before `cursor`; the cursor moves left
 * by one grapheme cluster. Returns 0 at the start of the text.
 */
export function prevBoundary(text: string, cursor: number): number {
  let prev = 0;
  for (const { index } of graphemeSegmenter().segment(text)) {
    if (index >= cursor) return prev;
    prev = index;
  }
  return prev;
}

/**
 * The smallest grapheme boundary strictly after `cursor`; the cursor moves right
 * by one grapheme cluster. Returns `text.length` at the end of the text.
 */
export function nextBoundary(text: string, cursor: number): number {
  for (const { index } of graphemeSegmenter().segment(text)) {
    if (index > cursor) return index;
  }
  return text.length;
}

/** Every grapheme cluster as its own string, in order. */
export function graphemes(text: string): readonly string[] {
  const out: string[] = [];
  for (const { segment } of graphemeSegmenter().segment(text)) out.push(segment);
  return out;
}

/** Inserts `input` at the cursor and places the cursor after it. */
export function insertText(state: ComposerState, input: string): ComposerState {
  return {
    text: state.text.slice(0, state.cursor) + input + state.text.slice(state.cursor),
    cursor: state.cursor + input.length,
  };
}

/** Deletes the grapheme immediately before the cursor (Backspace). */
export function deleteBefore(state: ComposerState): ComposerState {
  if (state.cursor <= 0) return state;
  const start = prevBoundary(state.text, state.cursor);
  return { text: state.text.slice(0, start) + state.text.slice(state.cursor), cursor: start };
}

/** Deletes the grapheme immediately after the cursor (Delete). */
export function deleteAfter(state: ComposerState): ComposerState {
  if (state.cursor >= state.text.length) return state;
  const end = nextBoundary(state.text, state.cursor);
  return { text: state.text.slice(0, state.cursor) + state.text.slice(end), cursor: state.cursor };
}

/** Moves the cursor one grapheme left. */
export function moveLeft(state: ComposerState): ComposerState {
  return { text: state.text, cursor: prevBoundary(state.text, state.cursor) };
}

/** Moves the cursor one grapheme right. */
export function moveRight(state: ComposerState): ComposerState {
  return { text: state.text, cursor: nextBoundary(state.text, state.cursor) };
}

/** Line index (by hard `\n`) the cursor sits on. */
export function cursorLineIndex(text: string, cursor: number): number {
  return text.slice(0, cursor).split("\n").length - 1;
}

/** Display-width column of the cursor within its line. */
export function cursorColumn(text: string, cursor: number): number {
  return displayWidth(text.slice(0, cursor).split("\n").at(-1) ?? "");
}

/** Code-unit offset of the first character of `lineIndex`. */
function lineStartOffset(text: string, lineIndex: number): number {
  if (lineIndex <= 0) return 0;
  let offset = 0;
  for (let index = 0; index < lineIndex; index += 1) {
    const newline = text.indexOf("\n", offset);
    if (newline === -1) return text.length;
    offset = newline + 1;
  }
  return offset;
}

/**
 * The code-unit offset within `lineText` whose display width is the closest one
 * not exceeding `column`; falls to the end of the line when `column` is past it.
 */
function columnToCursor(lineText: string, column: number): number {
  if (column <= 0) return 0;
  let width = 0;
  let offset = 0;
  for (const grapheme of graphemes(lineText)) {
    const next = width + displayWidth(grapheme);
    if (next > column) break;
    width = next;
    offset += grapheme.length;
  }
  return offset;
}

/** Moves the cursor to the start of the current line (Home / Ctrl+A). */
export function moveLineStart(state: ComposerState): ComposerState {
  const newline = state.text.lastIndexOf("\n", state.cursor - 1);
  return { text: state.text, cursor: newline + 1 };
}

/** Moves the cursor to the end of the current line (End / Ctrl+E). */
export function moveLineEnd(state: ComposerState): ComposerState {
  const newline = state.text.indexOf("\n", state.cursor);
  return { text: state.text, cursor: newline === -1 ? state.text.length : newline };
}

/**
 * Moves the cursor one hard line up (`delta = -1`) or down (`delta = 1`),
 * keeping the display column as close as possible. Soft wrapping is not
 * tracked: only explicit `\n` boundaries count, so a soft-wrapped visual line
 * is treated as a single line (documented limitation for now).
 */
export function moveVertical(state: ComposerState, delta: number): ComposerState {
  const { text } = state;
  const lines = text.split("\n");
  if (lines.length <= 1) return state;
  const lineIndex = cursorLineIndex(text, state.cursor);
  const column = cursorColumn(text, state.cursor);
  const targetIndex = Math.min(Math.max(lineIndex + delta, 0), lines.length - 1);
  if (targetIndex === lineIndex) return state;
  const targetLine = lines[targetIndex]!;
  return { text, cursor: lineStartOffset(text, targetIndex) + columnToCursor(targetLine, column) };
}

function isWordCharacter(character: string): boolean {
  return !/\s/u.test(character);
}

/** Moves the cursor to the start of the previous word (Alt+B). */
export function moveWordLeft(state: ComposerState): ComposerState {
  const { text } = state;
  let cursor = state.cursor;
  while (cursor > 0 && !isWordCharacter(text[cursor - 1]!)) cursor = prevBoundary(text, cursor);
  while (cursor > 0 && isWordCharacter(text[cursor - 1]!)) cursor = prevBoundary(text, cursor);
  return { text, cursor };
}

/** Moves the cursor to the end of the next word (Alt+F). */
export function moveWordRight(state: ComposerState): ComposerState {
  const { text } = state;
  let cursor = state.cursor;
  while (cursor < text.length && !isWordCharacter(text[cursor]!)) cursor = nextBoundary(text, cursor);
  while (cursor < text.length && isWordCharacter(text[cursor]!)) cursor = nextBoundary(text, cursor);
  return { text, cursor };
}

/** Deletes from the cursor back to the start of the previous word (Ctrl+W). */
export function deleteWordBefore(state: ComposerState): ComposerState {
  const start = moveWordLeft(state).cursor;
  if (start === state.cursor) return state;
  return { text: state.text.slice(0, start) + state.text.slice(state.cursor), cursor: start };
}

/** Deletes from the cursor to the end of the current line, keeping the newline (Ctrl+K). */
export function deleteToLineEnd(state: ComposerState): ComposerState {
  const end = moveLineEnd(state).cursor;
  if (end === state.cursor) return state;
  return { text: state.text.slice(0, state.cursor) + state.text.slice(end), cursor: state.cursor };
}

/** Deletes from the start of the current line to the cursor (Ctrl+U). */
export function deleteToLineStart(state: ComposerState): ComposerState {
  const start = moveLineStart(state).cursor;
  if (start === state.cursor) return state;
  return { text: state.text.slice(0, start) + state.text.slice(state.cursor), cursor: start };
}

/**
 * The composer text split into display lines, with the cursor glyph inserted at
 * the cursor's line/column. The caller adds the `> ` prompt on the first line.
 */
export function composerLines(state: ComposerState, cursorGlyph: string): readonly string[] {
  const { text, cursor } = state;
  const before = text.slice(0, cursor);
  const after = text.slice(cursor);
  const lineIndex = before.split("\n").length - 1;
  const lineBefore = before.split("\n").at(-1) ?? "";
  const lineAfter = after.split("\n")[0] ?? "";
  return text.split("\n").map((line, index) =>
    index === lineIndex ? `${lineBefore}${cursorGlyph}${lineAfter}` : line,
  );
}

/** How long each blink phase lasts: the block shows for 530ms, then blanks for 530ms. */
export const CURSOR_BLINK_HALF_PERIOD_MS = 530;

/**
 * The cursor glyph at time `nowMs`. Blinking is time-driven, not frame-driven,
 * so the glyph toggles on a steady cadence independent of how often the surface
 * repaints: a keypress no longer flips it, and an idle composer keeps blinking
 * as long as the app repaints on a clock. Colour off degrades to a steady block.
 */
export function cursorGlyph(nowMs: number, colorEnabled: boolean): string {
  if (!colorEnabled) return CURSOR_BLOCK;
  return Math.floor(nowMs / CURSOR_BLINK_HALF_PERIOD_MS) % 2 === 0 ? CURSOR_BLOCK : " ";
}

/** Why the composer border takes a given tone, as a testable state. */
export type ComposerBorderState = "focused" | "unfocused" | "approval";

export function composerBorderState(approval: boolean, modalOpen: boolean): ComposerBorderState {
  if (approval) return "approval";
  if (modalOpen) return "unfocused";
  return "focused";
}
