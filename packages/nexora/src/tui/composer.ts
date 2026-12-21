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
import { MOUSE_BUTTON_LEFT, MOUSE_MOTION, type TuiMouseEvent } from "./mouse.js";
import { displayWidth } from "./status.js";

/** The cursor block glyph drawn at the cursor position. */
export const CURSOR_BLOCK = "▌";

/** A text selection inside the composer, as UTF-16 code-unit offsets. */
export interface ComposerSelection {
  /** Fixed end of the selection (where Shift-drag / Shift+arrow started). */
  readonly anchor: number;
  /** Moving end of the selection (usually equal to the cursor). */
  readonly focus: number;
}

export interface ComposerState {
  readonly text: string;
  /** UTF-16 code-unit index, always on a grapheme-cluster boundary. */
  readonly cursor: number;
  /** Active selection, omitted when nothing is selected. */
  readonly selection?: ComposerSelection;
}

let segmenter: Intl.Segmenter | undefined;

function graphemeSegmenter(): Intl.Segmenter {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return segmenter;
}

/** Clamps a raw UTF-16 offset into `[0, text.length]`. */
function clampOffset(text: string, offset: number): number {
  if (!Number.isFinite(offset)) return offset > 0 ? text.length : 0;
  return Math.max(0, Math.min(text.length, Math.trunc(offset)));
}

/** Snaps `offset` to the largest grapheme boundary not past it. */
function snapOffset(text: string, offset: number): number {
  const clamped = clampOffset(text, offset);
  if (clamped === 0 || clamped === text.length) return clamped;
  let previous = 0;
  for (const { index } of graphemeSegmenter().segment(text)) {
    if (index === clamped) return clamped;
    if (index > clamped) return previous;
    previous = index;
  }
  return previous;
}

/**
 * The normalized active selection range `[start, end)` with grapheme-aligned
 * endpoints, or null when no text is selected (including collapsed selections).
 */
export function composerSelectionRange(
  state: ComposerState,
): { readonly start: number; readonly end: number } | null {
  const selection = state.selection;
  if (selection === undefined) return null;
  const anchor = snapOffset(state.text, selection.anchor);
  const focus = snapOffset(state.text, selection.focus);
  if (anchor === focus) return null;
  return { start: Math.min(anchor, focus), end: Math.max(anchor, focus) };
}

/** The selected composer text in reading order, or "" when nothing is selected. */
export function selectedComposerText(state: ComposerState): string {
  const range = composerSelectionRange(state);
  if (range === null) return "";
  return state.text.slice(range.start, range.end);
}

function withSelection(
  text: string,
  cursor: number,
  selection: ComposerSelection | null,
): ComposerState {
  return selection === null ? { text, cursor } : { text, cursor, selection };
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

/**
 * Inserts `input` at the cursor and places the cursor after it. An active
 * selection is replaced by the input (selection cleared).
 */
export function insertText(state: ComposerState, input: string): ComposerState {
  const range = composerSelectionRange(state);
  if (range !== null) {
    return {
      text: state.text.slice(0, range.start) + input + state.text.slice(range.end),
      cursor: range.start + input.length,
    };
  }
  return {
    text: state.text.slice(0, state.cursor) + input + state.text.slice(state.cursor),
    cursor: state.cursor + input.length,
  };
}

/** Deletes the grapheme immediately before the cursor (Backspace); deletes the selection when active. */
export function deleteBefore(state: ComposerState): ComposerState {
  const range = composerSelectionRange(state);
  if (range !== null) {
    return {
      text: state.text.slice(0, range.start) + state.text.slice(range.end),
      cursor: range.start,
    };
  }
  if (state.cursor <= 0) return { text: state.text, cursor: state.cursor };
  const start = prevBoundary(state.text, state.cursor);
  return { text: state.text.slice(0, start) + state.text.slice(state.cursor), cursor: start };
}

/** Deletes the grapheme immediately after the cursor (Delete); deletes the selection when active. */
export function deleteAfter(state: ComposerState): ComposerState {
  const range = composerSelectionRange(state);
  if (range !== null) {
    return {
      text: state.text.slice(0, range.start) + state.text.slice(range.end),
      cursor: range.start,
    };
  }
  if (state.cursor >= state.text.length) return { text: state.text, cursor: state.cursor };
  const end = nextBoundary(state.text, state.cursor);
  return { text: state.text.slice(0, state.cursor) + state.text.slice(end), cursor: state.cursor };
}

/** Moves the cursor one grapheme left (clears any selection). */
export function moveLeft(state: ComposerState): ComposerState {
  return { text: state.text, cursor: prevBoundary(state.text, state.cursor) };
}

/** Moves the cursor one grapheme right (clears any selection). */
export function moveRight(state: ComposerState): ComposerState {
  return { text: state.text, cursor: nextBoundary(state.text, state.cursor) };
}

/** Extends or shrinks the selection one grapheme left (Shift+Left). */
export function extendSelectionLeft(state: ComposerState): ComposerState {
  const { text } = state;
  const cursor = prevBoundary(text, state.cursor);
  const anchor = state.selection === undefined
    ? state.cursor
    : snapOffset(text, state.selection.anchor);
  if (anchor === cursor) return withSelection(text, cursor, null);
  return withSelection(text, cursor, { anchor, focus: cursor });
}

/** Extends or shrinks the selection one grapheme right (Shift+Right). */
export function extendSelectionRight(state: ComposerState): ComposerState {
  const { text } = state;
  const cursor = nextBoundary(text, state.cursor);
  const anchor = state.selection === undefined
    ? state.cursor
    : snapOffset(text, state.selection.anchor);
  if (anchor === cursor) return withSelection(text, cursor, null);
  return withSelection(text, cursor, { anchor, focus: cursor });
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
  if (lines.length <= 1) return { text, cursor: state.cursor };
  const lineIndex = cursorLineIndex(text, state.cursor);
  const column = cursorColumn(text, state.cursor);
  const targetIndex = Math.min(Math.max(lineIndex + delta, 0), lines.length - 1);
  if (targetIndex === lineIndex) return { text, cursor: state.cursor };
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
  if (start === state.cursor) return { text: state.text, cursor: state.cursor };
  return { text: state.text.slice(0, start) + state.text.slice(state.cursor), cursor: start };
}

/** Deletes from the cursor to the end of the current line, keeping the newline (Ctrl+K). */
export function deleteToLineEnd(state: ComposerState): ComposerState {
  const end = moveLineEnd(state).cursor;
  if (end === state.cursor) return { text: state.text, cursor: state.cursor };
  return { text: state.text.slice(0, state.cursor) + state.text.slice(end), cursor: state.cursor };
}

/** Deletes from the start of the current line to the cursor (Ctrl+U). */
export function deleteToLineStart(state: ComposerState): ComposerState {
  const start = moveLineStart(state).cursor;
  if (start === state.cursor) return { text: state.text, cursor: state.cursor };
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

// ---------------------------------------------------------------------------
// Selection rendering
// ---------------------------------------------------------------------------

/** One contiguous run of rendered text, marked for inverse highlighting. */
export interface ComposerLineSegment {
  readonly text: string;
  readonly selected: boolean;
}

/** One rendered composer line (same text as `composerLines`) with selection segments. */
export interface ComposerRenderLine {
  readonly text: string;
  readonly segments: readonly ComposerLineSegment[];
}

function appendSegment(
  segments: ComposerLineSegment[],
  text: string,
  selected: boolean,
): void {
  if (text.length === 0) return;
  const last = segments[segments.length - 1];
  if (last !== undefined && last.selected === selected) {
    segments[segments.length - 1] = { text: last.text + text, selected };
  } else {
    segments.push({ text, selected });
  }
}

function appendSourceChunk(
  segments: ComposerLineSegment[],
  chunk: string,
  chunkStart: number,
  range: { readonly start: number; readonly end: number } | null,
): void {
  let position = 0;
  while (position < chunk.length) {
    const absolute = chunkStart + position;
    const selected =
      range !== null && absolute >= range.start && absolute < range.end;
    let end = chunk.length;
    if (range !== null && !selected) {
      if (absolute < range.start) {
        end = Math.min(end, range.start - chunkStart);
      }
    } else if (range !== null) {
      end = Math.min(end, range.end - chunkStart);
    }
    if (end <= position) end = position + 1;
    appendSegment(segments, chunk.slice(position, end), selected);
    position = end;
  }
}

/**
 * Renders the composer with the same text as `composerLines(state, cursorGlyph)`
 * (cursor glyph inserted at the cursor, explicit `\n` line breaks) and splits
 * each line into selected / unselected segments for Ink inverse highlighting.
 * The cursor glyph itself is never marked selected.
 */
export function composerSelectionLines(
  state: ComposerState,
  cursorGlyph: string,
): readonly ComposerRenderLine[] {
  const range = composerSelectionRange(state);
  const text = state.text;
  const cursor = clampOffset(text, state.cursor);
  const rawLines = text.split("\n");
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of rawLines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  const cursorLine = text.slice(0, cursor).split("\n").length - 1;
  const cursorInLine = cursor - (lineStarts[cursorLine] ?? 0);

  return rawLines.map((line, lineIndex) => {
    const base = lineStarts[lineIndex] ?? 0;
    const segments: ComposerLineSegment[] = [];
    if (lineIndex === cursorLine) {
      appendSourceChunk(segments, line.slice(0, cursorInLine), base, range);
      appendSegment(segments, cursorGlyph, false);
      appendSourceChunk(segments, line.slice(cursorInLine), base + cursorInLine, range);
    } else {
      appendSourceChunk(segments, line, base, range);
    }
    return {
      text: segments.map((segment) => segment.text).join(""),
      segments,
    };
  });
}

// ---------------------------------------------------------------------------
// Mouse coordinate mapping and drag selection
// ---------------------------------------------------------------------------

/** 1-based coordinate inside the composer's content area (excluding border/padding). */
export interface ComposerPoint {
  /** 1-based visual row (first content row = 1). */
  readonly row: number;
  /** 1-based visual column (first content column = 1, including first-row prefix). */
  readonly col: number;
}

export interface ComposerMouseOptions {
  /** Available content columns (inner width after border and padding). */
  readonly columns: number;
  /** Width of the cursor block glyph inserted at the cursor. Defaults to 1. */
  readonly cursorGlyphWidth?: number;
  /** Columns occupied by the `> ` prompt on the first visual row. Defaults to 2. */
  readonly prefixWidth?: number;
}

interface RawComposerGlyph {
  readonly char: string;
  readonly width: number;
  readonly sourceStart: number | null;
  readonly sourceEnd: number | null;
  readonly isCursor: boolean;
}

interface PlacedComposerGlyph extends RawComposerGlyph {
  /** 0-based starting column on its visual row. */
  readonly colStart: number;
}

interface ComposerMouseRow {
  readonly glyphs: readonly PlacedComposerGlyph[];
  readonly fallbackOffset: number;
}

interface ComposerMouseLayout {
  readonly columns: number;
  readonly prefixWidth: number;
  readonly rows: readonly ComposerMouseRow[];
}

function finiteInteger(value: number | undefined, fallback: number, minimum: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.floor(value));
}

function wrapComposerGlyphs(
  glyphs: readonly RawComposerGlyph[],
  columns: number,
  initialRowLength: number,
): PlacedComposerGlyph[][] {
  const rows: PlacedComposerGlyph[][] = [[]];
  let rowLength = initialRowLength;
  const words: RawComposerGlyph[][] = [[]];
  const separators: RawComposerGlyph[] = [];
  for (const glyph of glyphs) {
    if (glyph.char === " ") {
      separators.push(glyph);
      words.push([]);
    } else {
      words[words.length - 1]!.push(glyph);
    }
  }
  const place = (glyph: RawComposerGlyph, col: number): void => {
    rows[rows.length - 1]!.push({ ...glyph, colStart: col });
  };
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    let wordWidth = 0;
    for (const glyph of word) wordWidth += glyph.width;
    if (index > 0) {
      const separator = separators[index - 1];
      if (separator !== undefined) {
        if (rowLength >= columns) {
          rows.push([]);
          rowLength = 0;
        }
        place(separator, rowLength);
        rowLength += separator.width;
      }
    }
    if (wordWidth > columns) {
      for (const glyph of word) {
        if (glyph.width <= 0) continue;
        if (rowLength > 0 && rowLength + glyph.width > columns) {
          rows.push([]);
          rowLength = 0;
        }
        place(glyph, rowLength);
        rowLength += glyph.width;
      }
    } else if (wordWidth > 0 && rowLength > 0 && rowLength + wordWidth > columns) {
      rows.push([]);
      rowLength = wordWidth;
      let col = 0;
      for (const glyph of word) {
        place(glyph, col);
        col += glyph.width;
      }
    } else {
      let col = rowLength;
      for (const glyph of word) {
        place(glyph, col);
        col += glyph.width;
      }
      rowLength += wordWidth;
    }
  }
  return rows;
}

function rawGlyphsForLine(
  line: string,
  baseOffset: number,
  hasCursor: boolean,
  cursor: number,
  cursorGlyphWidth: number,
): RawComposerGlyph[] {
  const glyphs: RawComposerGlyph[] = [];
  let cursorInserted = false;
  const cursorOffsetInLine = cursor - baseOffset;
  const insertCursor = (): void => {
    cursorInserted = true;
    if (cursorGlyphWidth <= 0) return;
    glyphs.push({
      char: CURSOR_BLOCK,
      width: cursorGlyphWidth,
      sourceStart: cursor,
      sourceEnd: cursor,
      isCursor: true,
    });
  };
  if (hasCursor && cursorOffsetInLine === 0) insertCursor();
  let local = 0;
  for (const grapheme of graphemes(line)) {
    if (hasCursor && !cursorInserted && local + grapheme.length > cursorOffsetInLine) {
      insertCursor();
    }
    glyphs.push({
      char: grapheme,
      width: displayWidth(grapheme),
      sourceStart: baseOffset + local,
      sourceEnd: baseOffset + local + grapheme.length,
      isCursor: false,
    });
    local += grapheme.length;
    if (hasCursor && !cursorInserted && local === cursorOffsetInLine) insertCursor();
  }
  if (hasCursor && !cursorInserted) insertCursor();
  return glyphs;
}

/**
 * Mirrors the composer's rendered content layout at `columns` inner columns:
 * first-row prefix reserved, cursor block inserted at `cursor`, explicit `\n`
 * lines, and soft wrapping by display width (CJK / emoji aware).
 */
function buildComposerMouseLayout(
  state: ComposerState,
  options: ComposerMouseOptions,
): ComposerMouseLayout {
  const columns = finiteInteger(options.columns, 1, 1);
  const prefixWidth = finiteInteger(options.prefixWidth, 2, 0);
  const cursorGlyphWidth = finiteInteger(options.cursorGlyphWidth, 1, 0);
  const text = state.text;
  const cursor = clampOffset(text, state.cursor);
  const cursorLine = text.slice(0, cursor).split("\n").length - 1;
  const rawLines = text.split("\n");
  const rows: ComposerMouseRow[] = [];
  let base = 0;
  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex += 1) {
    const line = rawLines[lineIndex]!;
    const glyphs = rawGlyphsForLine(
      line,
      base,
      lineIndex === cursorLine,
      cursor,
      cursorGlyphWidth,
    );
    const wrapped = wrapComposerGlyphs(glyphs, columns, lineIndex === 0 ? prefixWidth : 0);
    for (const rowGlyphs of wrapped) {
      const last = rowGlyphs[rowGlyphs.length - 1];
      rows.push({
        glyphs: rowGlyphs,
        fallbackOffset: last === undefined ? base : last.sourceEnd ?? base,
      });
    }
    base += line.length + 1;
  }
  return { columns, prefixWidth, rows };
}

interface LocatedComposerPoint {
  readonly offset: number;
  /** True only when the point sits on a rendered source grapheme (not prefix/cursor/trailing space). */
  readonly onGlyph: boolean;
}

function locateComposerPoint(
  layout: ComposerMouseLayout,
  point: ComposerPoint,
): LocatedComposerPoint {
  const row = layout.rows[point.row - 1]!;
  let first: PlacedComposerGlyph | undefined;
  let last: PlacedComposerGlyph | undefined;
  for (const glyph of row.glyphs) {
    if (glyph.width <= 0) continue;
    first ??= glyph;
    last = glyph;
    const startCol = glyph.colStart + 1;
    const endCol = glyph.colStart + glyph.width;
    if (point.col >= startCol && point.col <= endCol) {
      return {
        offset: glyph.sourceStart ?? row.fallbackOffset,
        onGlyph: !glyph.isCursor && glyph.sourceStart !== null,
      };
    }
  }
  if (first === undefined) return { offset: row.fallbackOffset, onGlyph: false };
  for (const glyph of row.glyphs) {
    if (glyph.width <= 0) continue;
    if (glyph.colStart + 1 > point.col) {
      return { offset: glyph.sourceStart ?? row.fallbackOffset, onGlyph: false };
    }
  }
  return { offset: last?.sourceEnd ?? row.fallbackOffset, onGlyph: false };
}

function clampComposerPoint(
  layout: ComposerMouseLayout,
  point: ComposerPoint,
): ComposerPoint | null {
  if (!Number.isFinite(point.row) || !Number.isFinite(point.col)) return null;
  return {
    row: Math.max(1, Math.min(layout.rows.length, Math.trunc(point.row))),
    col: Math.max(1, Math.min(layout.columns, Math.trunc(point.col))),
  };
}

/**
 * Maps a 1-based composer content coordinate to a UTF-16 source offset.
 * Prefix / cursor / trailing gaps snap to the adjacent boundary; coordinates
 * on a wide glyph map to that glyph's start offset. Out-of-range rows or
 * non-finite coordinates return null.
 */
export function composerPointToOffset(
  state: ComposerState,
  point: ComposerPoint,
  options: ComposerMouseOptions,
): number | null {
  if (!Number.isFinite(point.row) || !Number.isFinite(point.col)) return null;
  const layout = buildComposerMouseLayout(state, options);
  const row = Math.trunc(point.row);
  if (row < 1 || row > layout.rows.length) return null;
  const col = Math.max(1, Math.min(layout.columns, Math.trunc(point.col)));
  return locateComposerPoint(layout, { row, col }).offset;
}

/**
 * Maps a mouse drag between two composer content points to an inclusive
 * text selection (like transcript `selectionText`): both endpoint glyphs are
 * included, soft-wrap boundaries add no newline, hard newlines are preserved,
 * and points are clamped into the layout. Returns null when the drag covers
 * no text (e.g. a click inside the `> ` prefix).
 */
export function composerSelectionFromPoints(
  state: ComposerState,
  anchor: ComposerPoint,
  current: ComposerPoint,
  options: ComposerMouseOptions,
): ComposerSelection | null {
  const layout = buildComposerMouseLayout(state, options);
  const startPoint = clampComposerPoint(layout, anchor);
  const endPoint = clampComposerPoint(layout, current);
  if (startPoint === null || endPoint === null) return null;
  const forward =
    startPoint.row < endPoint.row ||
    (startPoint.row === endPoint.row && startPoint.col <= endPoint.col);
  const first = locateComposerPoint(layout, forward ? startPoint : endPoint);
  const second = locateComposerPoint(layout, forward ? endPoint : startPoint);
  const start = snapOffset(state.text, first.offset);
  const secondOffset = snapOffset(state.text, second.offset);
  const end = second.onGlyph ? nextBoundary(state.text, secondOffset) : secondOffset;
  if (end <= start) return null;
  return { anchor: start, focus: end };
}

export type ComposerDragPhase = "idle" | "dragging" | "done";

export interface ComposerDragSelectionState {
  readonly phase: ComposerDragPhase;
  readonly anchor: ComposerPoint | null;
  readonly current: ComposerPoint | null;
}

export const IDLE_COMPOSER_DRAG_SELECTION: ComposerDragSelectionState = Object.freeze({
  phase: "idle",
  anchor: null,
  current: null,
});

function isLeftMouseButton(event: TuiMouseEvent): boolean {
  // SGR button bits: 0-1 button number, 2-4 modifiers, 5 motion, 6 wheel.
  if ((event.button & 64) !== 0) return false;
  return (event.button & 3) === MOUSE_BUTTON_LEFT;
}

function mouseEventPoint(event: TuiMouseEvent): ComposerPoint {
  return { row: event.y, col: event.x };
}

/**
 * Pure reducer for the composer's mouse drag-selection gesture (same shape as
 * transcript `reduceDragSelection`): left press anchors, motion while dragging
 * extends, release finishes. Wheel, non-left buttons and stray motion/release
 * events return the same state reference.
 */
export function reduceComposerDragSelection(
  state: ComposerDragSelectionState,
  event: TuiMouseEvent,
): ComposerDragSelectionState {
  if (!isLeftMouseButton(event)) return state;
  const motion = (event.button & MOUSE_MOTION) !== 0;
  const point = mouseEventPoint(event);

  if (event.kind === "press") {
    if (motion) {
      if (state.phase !== "dragging") return state;
      return { phase: "dragging", anchor: state.anchor, current: point };
    }
    return { phase: "dragging", anchor: point, current: point };
  }

  if (state.phase !== "dragging") return state;
  return { phase: "done", anchor: state.anchor, current: point };
}

/** Maps the active drag state's anchor/current points to a composer selection. */
export function composerSelectionFromDrag(
  state: ComposerState,
  drag: ComposerDragSelectionState,
  options: ComposerMouseOptions,
): ComposerSelection | null {
  if (drag.anchor === null || drag.current === null) return null;
  return composerSelectionFromPoints(state, drag.anchor, drag.current, options);
}
