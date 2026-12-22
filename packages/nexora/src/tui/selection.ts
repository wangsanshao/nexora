/**
 * Transcript text selection built on top of the shared display-row model
 * (`transcript-rows.ts`). The same expanded row sequence that the TUI renders
 * is windowed and mapped to source-text offsets here, so scroll slicing,
 * soft-wrap boundaries and screen coordinates stay in exact lockstep with the
 * rendered frame.
 *
 * This module must not import `app.tsx` (the surface imports this module and a
 * reverse import would create a cycle).
 */

import { MOUSE_BUTTON_LEFT, MOUSE_MOTION, type TuiMouseEvent } from "./mouse.js";
import type { TuiEntry } from "./transcript.js";
import {
  characterWidth,
  expandTranscriptRows,
  formatHiddenHint,
  windowDisplayRows,
  type DisplayRow,
  type DisplaySourceSpan,
  type TranscriptPart,
} from "./transcript-rows.js";

export type SelectionPart = TranscriptPart;

/** 1-based coordinate inside the transcript viewport (row 1 = top visible row). */
export interface SelectionPoint {
  readonly row: number;
  readonly col: number;
}

/** A source position inside one original transcript entry. */
export interface SelectionAnchor {
  readonly entryIndex: number;
  readonly part: SelectionPart;
  /** Index into `details` / `outputLines`; always 0 for `text` and `summary`. */
  readonly partIndex: number;
  /** UTF-16 code-unit offset into that part's original source string. */
  readonly offset: number;
}

export interface SelectionCell {
  /** 1-based starting column. A wide glyph occupies `width` columns. */
  readonly col: number;
  readonly width: number;
  readonly char: string;
  /** Source position for a rendered source glyph; null for chrome (prefix/indent/ellipsis/hint). */
  readonly anchor: SelectionAnchor | null;
}

export interface SelectionRow {
  /** 1-based row inside the transcript viewport. */
  readonly row: number;
  /** Original entry index (into the `entries` array passed to `buildTranscriptLayout`). */
  readonly entryIndex: number | null;
  readonly cells: readonly SelectionCell[];
}

export interface TranscriptLayout {
  readonly columns: number;
  readonly rows: readonly SelectionRow[];
}

export interface TranscriptLayoutOptions {
  /** Transcript content width in columns (exclude the scrollbar column when shown). */
  readonly columns: number;
  /** When set, window display rows like the viewport at this row budget. */
  readonly maxRows?: number;
  /** Display rows scrolled up from the newest row (only meaningful with `maxRows`). */
  readonly offsetLines?: number;
  /** Mirror browse-mode focus prefixes in the layout. */
  readonly toolFocusActive?: boolean;
  readonly focusedEntryId?: string | null;
}

// ---------------------------------------------------------------------------
// Internal mapped layout model
// ---------------------------------------------------------------------------

interface AnchorLocation {
  readonly entryIndex: number;
  readonly part: SelectionPart;
  readonly partIndex: number;
}

interface InternalGlyph {
  readonly char: string;
  readonly width: number;
  /** 0-based starting column. */
  readonly colStart: number;
  readonly source: DisplaySourceSpan | null;
  readonly chunkId: number | null;
}

interface InternalRow {
  readonly row: number;
  readonly entryIndex: number | null;
  readonly glyphs: readonly InternalGlyph[];
  readonly fallbackAnchor: SelectionAnchor | null;
}

interface LayoutChunk {
  readonly id: number;
  readonly entryIndex: number;
  readonly part: SelectionPart;
  readonly partIndex: number;
  readonly partText: string;
  readonly lineStart: number;
  visibleStart: number;
  visibleEnd: number;
  readonly rows: number[];
}

interface InternalLayoutData {
  readonly columns: number;
  readonly rows: readonly InternalRow[];
  readonly chunks: readonly LayoutChunk[];
}

const internalLayouts = new WeakMap<TranscriptLayout, InternalLayoutData>();

// ---------------------------------------------------------------------------
// Public layout + coordinate mapping API
// ---------------------------------------------------------------------------

function hintCells(text: string): InternalGlyph[] {
  const glyphs: InternalGlyph[] = [];
  let col = 0;
  for (const character of text) {
    const width = characterWidth(character);
    glyphs.push({ char: character, width, colStart: col, source: null, chunkId: null });
    col += width;
  }
  return glyphs;
}

/**
 * Builds the selection layout for the visible viewport from the shared
 * display-row expansion. Pass `maxRows` and `offsetLines` to mirror the
 * viewport window (including its edge hint rows as chrome); omit `maxRows` to
 * lay out every entry unchanged.
 */
export function buildTranscriptLayout(
  entries: readonly TuiEntry[],
  options: TranscriptLayoutOptions,
): TranscriptLayout {
  const rawColumns = Number.isFinite(options.columns) ? options.columns : 1;
  const columns = Math.max(1, Math.floor(rawColumns));
  const expanded = expandTranscriptRows(entries, {
    columns,
    toolFocusActive: options.toolFocusActive === true,
    focusedEntryId: options.focusedEntryId ?? null,
  });

  let contentRows: readonly DisplayRow[] = expanded.rows;
  let topHidden = 0;
  let bottomHidden = 0;
  if (options.maxRows !== undefined) {
    const window = windowDisplayRows(expanded.rows, options.maxRows, options.offsetLines ?? 0);
    contentRows = window.rows;
    topHidden = window.hiddenAbove;
    bottomHidden = window.hiddenBelow;
  }

  const internalRows: InternalRow[] = [];
  const chunks: LayoutChunk[] = [];
  const chunkByLine = new Map<number, LayoutChunk>();

  const pushHintRow = (hidden: number, direction: "above" | "below"): void => {
    if (hidden <= 0) return;
    const text = formatHiddenHint(hidden, direction, columns);
    const rowNumber = internalRows.length + 1;
    internalRows.push({
      row: rowNumber,
      entryIndex: null,
      glyphs: hintCells(text),
      fallbackAnchor: null,
    });
  };

  pushHintRow(topHidden, "above");

  for (const row of contentRows) {
    const lineMeta = expanded.lines[row.lineId];
    const rowNumber = internalRows.length + 1;
    let chunk = chunkByLine.get(row.lineId);
    if (chunk === undefined && lineMeta !== undefined) {
      chunk = {
        id: chunks.length,
        entryIndex: row.entryIndex,
        part: row.part,
        partIndex: row.partIndex,
        partText: lineMeta.sourceText,
        lineStart: lineMeta.lineStart,
        visibleStart: Number.POSITIVE_INFINITY,
        visibleEnd: Number.NEGATIVE_INFINITY,
        rows: [],
      };
      chunks.push(chunk);
      chunkByLine.set(row.lineId, chunk);
    }

    const glyphs: InternalGlyph[] = row.cells.map((cell) => ({
      char: cell.char,
      width: cell.width,
      colStart: cell.colStart,
      source: cell.source,
      chunkId: cell.source !== null && chunk !== undefined ? chunk.id : null,
    }));

    if (chunk !== undefined) {
      chunk.rows.push(rowNumber);
      for (const glyph of glyphs) {
        if (glyph.source === null) continue;
        if (glyph.source.offsetStart < chunk.visibleStart) chunk.visibleStart = glyph.source.offsetStart;
        if (glyph.source.offsetEnd > chunk.visibleEnd) chunk.visibleEnd = glyph.source.offsetEnd;
      }
    }

    internalRows.push({
      row: rowNumber,
      entryIndex: row.entryIndex,
      glyphs,
      fallbackAnchor: lineMeta === undefined
        ? null
        : {
            entryIndex: row.entryIndex,
            part: row.part,
            partIndex: row.partIndex,
            offset: lineMeta.lineStart,
          },
    });
  }

  pushHintRow(bottomHidden, "below");

  for (const chunk of chunks) {
    if (!Number.isFinite(chunk.visibleStart)) {
      chunk.visibleStart = chunk.lineStart;
      chunk.visibleEnd = chunk.lineStart;
    }
  }

  const rows: SelectionRow[] = internalRows.map((row) => ({
    row: row.row,
    entryIndex: row.entryIndex,
    cells: row.glyphs.map((glyph) => ({
      col: glyph.colStart + 1,
      width: glyph.width,
      char: glyph.char,
      anchor: glyph.chunkId !== null && glyph.source !== null
        ? {
            entryIndex: glyph.source.entryIndex,
            part: glyph.source.part,
            partIndex: glyph.source.partIndex,
            offset: glyph.source.offsetStart,
          }
        : null,
    })),
  }));

  const layout: TranscriptLayout = { columns, rows };
  internalLayouts.set(layout, { columns, rows: internalRows, chunks });
  return layout;
}

function anchorStart(source: DisplaySourceSpan): SelectionAnchor {
  return {
    entryIndex: source.entryIndex,
    part: source.part,
    partIndex: source.partIndex,
    offset: source.offsetStart,
  };
}

function anchorEnd(source: DisplaySourceSpan): SelectionAnchor {
  return {
    entryIndex: source.entryIndex,
    part: source.part,
    partIndex: source.partIndex,
    offset: source.offsetEnd,
  };
}

/**
 * Maps a 1-based viewport coordinate to the source character under it. Cells
 * occupied by chrome (prefix / indent / ellipsis / hint) snap to the nearest
 * source character on the same row; an out-of-range row returns null. Columns
 * are clamped to the viewport width so a drag beyond the right edge still maps.
 */
export function screenToAnchor(layout: TranscriptLayout, point: SelectionPoint): SelectionAnchor | null {
  const internal = internalLayouts.get(layout);
  if (internal === undefined) return null;
  if (!Number.isFinite(point.row) || !Number.isFinite(point.col)) return null;
  const rowNumber = Math.trunc(point.row);
  if (rowNumber < 1 || rowNumber > internal.rows.length) return null;
  const col = Math.max(1, Math.min(internal.columns, Math.trunc(point.col)));
  const row = internal.rows[rowNumber - 1]!;

  for (const glyph of row.glyphs) {
    if (glyph.chunkId === null || glyph.source === null) continue;
    const startCol = glyph.colStart + 1;
    const endCol = startCol + glyph.width - 1;
    if (col >= startCol && col <= endCol) return anchorStart(glyph.source);
  }

  const sources = row.glyphs.filter((glyph) => glyph.source !== null);
  if (sources.length === 0) return row.fallbackAnchor;
  for (const glyph of sources) {
    if (glyph.colStart + 1 > col) return anchorStart(glyph.source!);
  }
  return anchorEnd(sources[sources.length - 1]!.source!);
}

function clampPoint(point: SelectionPoint, rows: number, columns: number): SelectionPoint {
  const row = Math.max(1, Math.min(rows, Math.trunc(point.row)));
  const col = Math.max(1, Math.min(columns, Math.trunc(point.col)));
  return { row, col };
}

/**
 * Plain text covered by the inclusive cell range from `anchor` to `current`
 * (both 1-based viewport coordinates), in reading order. Reverse drags return
 * the same text; soft-wrap boundaries do not insert newlines, while hard line
 * breaks and entry/part boundaries do. Chrome (prefix, indent, truncation
 * ellipsis/hints) is never copied. Points are clamped into the layout bounds.
 */
export function selectionText(
  layout: TranscriptLayout,
  anchor: SelectionPoint,
  current: SelectionPoint,
): string {
  const internal = internalLayouts.get(layout);
  if (internal === undefined || internal.rows.length === 0) return "";
  if (
    !Number.isFinite(anchor.row) || !Number.isFinite(anchor.col) ||
    !Number.isFinite(current.row) || !Number.isFinite(current.col)
  ) {
    return "";
  }
  let start = clampPoint(anchor, internal.rows.length, internal.columns);
  let end = clampPoint(current, internal.rows.length, internal.columns);
  if (start.row > end.row || (start.row === end.row && start.col > end.col)) {
    const swap = start;
    start = end;
    end = swap;
  }

  const selectedByChunk = new Map<number, { min: number; max: number }>();
  const fullRows = new Set<number>();

  for (let rowNumber = start.row; rowNumber <= end.row; rowNumber += 1) {
    const fromCol = rowNumber === start.row ? start.col : 1;
    const toCol = rowNumber === end.row ? end.col : internal.columns;
    if (fromCol > toCol) continue;
    if (fromCol <= 1 && toCol >= internal.columns) fullRows.add(rowNumber);
    const row = internal.rows[rowNumber - 1]!;
    for (const glyph of row.glyphs) {
      if (glyph.chunkId === null || glyph.source === null) continue;
      const glyphStart = glyph.colStart + 1;
      const glyphEnd = glyphStart + glyph.width - 1;
      if (glyphEnd < fromCol || glyphStart > toCol) continue;
      const selected = selectedByChunk.get(glyph.chunkId);
      if (selected === undefined) {
        selectedByChunk.set(glyph.chunkId, {
          min: glyph.source.offsetStart,
          max: glyph.source.offsetEnd,
        });
      } else {
        if (glyph.source.offsetStart < selected.min) selected.min = glyph.source.offsetStart;
        if (glyph.source.offsetEnd > selected.max) selected.max = glyph.source.offsetEnd;
      }
    }
  }

  const pieces: string[] = [];
  for (const chunk of internal.chunks) {
    const selected = selectedByChunk.get(chunk.id);
    if (selected !== undefined) {
      pieces.push(chunk.partText.slice(selected.min, selected.max));
    } else if (
      chunk.visibleStart === chunk.visibleEnd &&
      chunk.rows.some((rowNumber) => fullRows.has(rowNumber))
    ) {
      // Empty source line spanned by the selection contributes a blank line.
      pieces.push("");
    }
  }
  return pieces.join("\n");
}

// ---------------------------------------------------------------------------
// Keyboard text selection: grapheme movement, normalization, highlight
// ---------------------------------------------------------------------------

export interface SelectionAnchorRange {
  readonly start: SelectionAnchor;
  readonly end: SelectionAnchor;
}

export interface EntryAnchorBounds {
  readonly start: SelectionAnchor;
  readonly end: SelectionAnchor;
}

export type KeyboardSelectionDirection = "left" | "right";

/**
 * Keyboard selection state. `focus` is the moving caret (and the remembered
 * cursor when no selection is active); `anchor` is the fixed end of an active
 * selection (null when nothing is selected).
 */
export interface KeyboardSelectionState {
  readonly anchor: SelectionAnchor | null;
  readonly focus: SelectionAnchor | null;
}

export const IDLE_KEYBOARD_SELECTION: KeyboardSelectionState = Object.freeze({
  anchor: null,
  focus: null,
});

export interface KeyboardSelectionEvent {
  readonly direction: KeyboardSelectionDirection;
  /** True when Shift is held (extend/start a selection); false moves the caret. */
  readonly extend: boolean;
  /** Current caret used when `state.focus` is null and no selection exists. */
  readonly cursor?: SelectionAnchor | null;
  /** Focused entry whose start anchor is the fallback caret ("起点"). */
  readonly entryIndex?: number | null;
}

export interface SelectionHighlightCell {
  readonly cell: SelectionCell;
  readonly selected: boolean;
}

export interface SelectionHighlightRow {
  readonly row: number;
  readonly cells: readonly SelectionHighlightCell[];
}

/** Reading order of parts within one entry (tool: summary → details → output). */
const selectionPartOrder: Readonly<Record<SelectionPart, number>> = Object.freeze({
  text: 0,
  summary: 0,
  details: 1,
  output: 2,
});

function isValidAnchor(anchor: SelectionAnchor): boolean {
  return (
    Number.isFinite(anchor.entryIndex) &&
    Number.isFinite(anchor.partIndex) &&
    Number.isFinite(anchor.offset)
  );
}

/**
 * Total reading-order comparison of two source anchors: entry index, part
 * order (text/summary, details, output), part index, then UTF-16 offset.
 */
export function compareSelectionAnchors(left: SelectionAnchor, right: SelectionAnchor): number {
  if (left.entryIndex !== right.entryIndex) return left.entryIndex < right.entryIndex ? -1 : 1;
  const leftOrder = selectionPartOrder[left.part];
  const rightOrder = selectionPartOrder[right.part];
  if (leftOrder !== rightOrder) return leftOrder < rightOrder ? -1 : 1;
  if (left.part !== right.part) return left.part < right.part ? -1 : 1;
  if (left.partIndex !== right.partIndex) return left.partIndex < right.partIndex ? -1 : 1;
  if (left.offset !== right.offset) return left.offset < right.offset ? -1 : 1;
  return 0;
}

/** Orders an anchor/focus pair into a forward reading-order range. */
export function normalizeSelectionAnchors(
  anchor: SelectionAnchor,
  focus: SelectionAnchor,
): SelectionAnchorRange {
  return compareSelectionAnchors(anchor, focus) <= 0
    ? { start: anchor, end: focus }
    : { start: focus, end: anchor };
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** UTF-16 end offsets of each grapheme cluster in `text` (relative to 0). */
function graphemeEndOffsets(text: string): number[] {
  const offsets: number[] = [];
  let offset = 0;
  for (const segment of graphemeSegmenter.segment(text)) {
    offset += segment.segment.length;
    offsets.push(offset);
  }
  return offsets;
}

/**
 * Caret stops in reading order: grapheme boundaries of every visible source
 * range in the layout. Chrome (prefix/indent/ellipsis/hints) never produces a
 * stop, and text hidden by the viewport window is skipped. Empty source lines
 * yield a single stop at their line start so movement can cross them.
 */
function layoutCursorStops(layout: TranscriptLayout): readonly SelectionAnchor[] | null {
  const internal = internalLayouts.get(layout);
  if (internal === undefined) return null;
  const stops: SelectionAnchor[] = [];
  const push = (anchor: SelectionAnchor): void => {
    const last = stops[stops.length - 1];
    if (last !== undefined && compareSelectionAnchors(last, anchor) === 0) return;
    stops.push(anchor);
  };

  for (const chunk of internal.chunks) {
    const location: AnchorLocation = {
      entryIndex: chunk.entryIndex,
      part: chunk.part,
      partIndex: chunk.partIndex,
    };
    if (chunk.visibleStart === chunk.visibleEnd) {
      push({ ...location, offset: chunk.visibleStart });
      continue;
    }
    push({ ...location, offset: chunk.visibleStart });
    const visible = chunk.partText.slice(chunk.visibleStart, chunk.visibleEnd);
    for (const endOffset of graphemeEndOffsets(visible)) {
      push({ ...location, offset: chunk.visibleStart + endOffset });
    }
  }
  return stops;
}

/**
 * Moves a caret one grapheme to the left in reading order. Returns null when
 * the layout has no navigable source text; at the first stop it returns that
 * stop (clamped). Chrome and off-screen regions are skipped.
 */
export function moveLeft(layout: TranscriptLayout, anchor: SelectionAnchor): SelectionAnchor | null {
  const stops = layoutCursorStops(layout);
  if (stops === null || stops.length === 0) return null;
  for (let index = stops.length - 1; index >= 0; index -= 1) {
    const stop = stops[index]!;
    if (compareSelectionAnchors(stop, anchor) < 0) return stop;
  }
  return stops[0]!;
}

/**
 * Moves a caret one grapheme to the right in reading order. Returns null when
 * the layout has no navigable source text; at the last stop it returns that
 * stop (clamped). Chrome and off-screen regions are skipped.
 */
export function moveRight(layout: TranscriptLayout, anchor: SelectionAnchor): SelectionAnchor | null {
  const stops = layoutCursorStops(layout);
  if (stops === null || stops.length === 0) return null;
  for (const stop of stops) {
    if (compareSelectionAnchors(stop, anchor) > 0) return stop;
  }
  return stops[stops.length - 1]!;
}

/**
 * First and last caret stops belonging to `entryIndex` in the visible layout
 * (null when the entry has no visible source text). For a focused entry,
 * `start` is its selection start and `end` is the boundary after its last
 * visible grapheme, so selecting `[start, end)` copies the entry's visible text.
 */
export function entryAnchorBounds(
  layout: TranscriptLayout,
  entryIndex: number,
): EntryAnchorBounds | null {
  const stops = layoutCursorStops(layout);
  if (stops === null) return null;
  let start: SelectionAnchor | null = null;
  let end: SelectionAnchor | null = null;
  for (const stop of stops) {
    if (stop.entryIndex !== entryIndex) continue;
    if (start === null) start = stop;
    end = stop;
  }
  return start !== null && end !== null ? { start, end } : null;
}

/** Start caret stop of a focused entry (the "起点" for keyboard selection). */
export function entryStartAnchor(layout: TranscriptLayout, entryIndex: number): SelectionAnchor | null {
  return entryAnchorBounds(layout, entryIndex)?.start ?? null;
}

/** End caret stop of a focused entry (boundary after its last visible grapheme). */
export function entryEndAnchor(layout: TranscriptLayout, entryIndex: number): SelectionAnchor | null {
  return entryAnchorBounds(layout, entryIndex)?.end ?? null;
}

/**
 * Plain text covered by the half-open anchor range from `anchor` to `focus` in
 * reading order. Reverse ranges return the same text. Anchors are source
 * boundaries (as produced by screenToAnchor / moveLeft / moveRight); chunks
 * and unselected chrome/offscreen text follow the same rules as selectionText:
 * hard line breaks and entry/part boundaries become newlines, soft wraps do
 * not, and blank source lines spanned by the range contribute blank lines.
 */
export function selectionTextFromAnchors(
  layout: TranscriptLayout,
  anchor: SelectionAnchor,
  focus: SelectionAnchor,
): string {
  const internal = internalLayouts.get(layout);
  if (internal === undefined || internal.rows.length === 0) return "";
  if (!isValidAnchor(anchor) || !isValidAnchor(focus)) return "";
  const { start, end } = normalizeSelectionAnchors(anchor, focus);
  if (compareSelectionAnchors(start, end) === 0) return "";

  const pieces: string[] = [];
  for (const chunk of internal.chunks) {
    const location: AnchorLocation = {
      entryIndex: chunk.entryIndex,
      part: chunk.part,
      partIndex: chunk.partIndex,
    };
    const chunkStart: SelectionAnchor = { ...location, offset: chunk.visibleStart };
    const chunkEnd: SelectionAnchor = { ...location, offset: chunk.visibleEnd };

    if (chunk.visibleStart === chunk.visibleEnd) {
      // Empty source line contributes a blank line when spanned by the range.
      if (
        compareSelectionAnchors(start, chunkStart) < 0 &&
        compareSelectionAnchors(chunkStart, end) < 0
      ) {
        pieces.push("");
      }
      continue;
    }

    const overlaps =
      compareSelectionAnchors(start, chunkEnd) < 0 &&
      compareSelectionAnchors(end, chunkStart) > 0;
    if (!overlaps) continue;

    const from = compareSelectionAnchors(start, chunkStart) <= 0 ? chunk.visibleStart : start.offset;
    const to = compareSelectionAnchors(end, chunkEnd) >= 0 ? chunk.visibleEnd : end.offset;
    if (from < to) pieces.push(chunk.partText.slice(from, to));
  }
  return pieces.join("\n");
}

function sourceIsSelected(
  start: SelectionAnchor,
  end: SelectionAnchor,
  source: DisplaySourceSpan,
): boolean {
  const glyphStart: SelectionAnchor = {
    entryIndex: source.entryIndex,
    part: source.part,
    partIndex: source.partIndex,
    offset: source.offsetStart,
  };
  const glyphEnd: SelectionAnchor = { ...glyphStart, offset: source.offsetEnd };
  return (
    compareSelectionAnchors(start, glyphEnd) < 0 &&
    compareSelectionAnchors(end, glyphStart) > 0
  );
}

/**
 * Per-row, per-cell selection flags for inverse rendering. Every layout cell
 * (including chrome cells and double-width glyphs, which occupy a single cell
 * with width > 1) is returned in layout order. Chrome cells are never marked
 * selected; source glyphs whose span intersects the normalized anchor→focus
 * range are marked selected. Pass null anchors to get an all-false highlight.
 */
export function selectionHighlightRows(
  layout: TranscriptLayout,
  anchor: SelectionAnchor | null,
  focus: SelectionAnchor | null,
): readonly SelectionHighlightRow[] {
  const internal = internalLayouts.get(layout);
  let start: SelectionAnchor | null = null;
  let end: SelectionAnchor | null = null;
  if (internal !== undefined && anchor !== null && focus !== null && isValidAnchor(anchor) && isValidAnchor(focus)) {
    const range = normalizeSelectionAnchors(anchor, focus);
    if (compareSelectionAnchors(range.start, range.end) < 0) {
      start = range.start;
      end = range.end;
    }
  }

  return layout.rows.map((row, rowIndex) => {
    const internalRow = internal?.rows[rowIndex];
    return {
      row: row.row,
      cells: row.cells.map((cell, cellIndex) => {
        const glyph = internalRow?.glyphs[cellIndex];
        const selected =
          start !== null &&
          end !== null &&
          glyph !== undefined &&
          glyph.chunkId !== null &&
          glyph.source !== null &&
          sourceIsSelected(start, end, glyph.source);
        return { cell, selected };
      }),
    };
  });
}

function moveAnchor(
  layout: TranscriptLayout,
  anchor: SelectionAnchor,
  direction: KeyboardSelectionDirection,
): SelectionAnchor | null {
  return direction === "left" ? moveLeft(layout, anchor) : moveRight(layout, anchor);
}

/**
 * Pure keyboard-selection reducer for Shift+Left/Shift+Right:
 * `extend` keeps the anchor fixed and moves focus one grapheme; without an
 * active selection it starts from `state.focus`, else `event.cursor`, else
 * the focused entry's start anchor (`event.entryIndex`), else the layout's
 * first stop. Without `extend`, the selection collapses to a moving caret.
 * Boundary movement is clamped, so repeated keys never escape the layout.
 */
export function reduceKeyboardSelection(
  state: KeyboardSelectionState,
  event: KeyboardSelectionEvent,
  layout: TranscriptLayout,
): KeyboardSelectionState {
  let cursor = state.focus;
  if (cursor === null) {
    if (event.cursor !== undefined && event.cursor !== null) {
      cursor = event.cursor;
    } else if (event.entryIndex !== undefined && event.entryIndex !== null) {
      cursor = entryStartAnchor(layout, event.entryIndex);
    }
    if (cursor === null) {
      const stops = layoutCursorStops(layout);
      cursor = stops !== null && stops.length > 0 ? stops[0]! : null;
    }
  }
  if (cursor === null) return state;

  const moved = moveAnchor(layout, cursor, event.direction);
  if (moved === null) return state;

  if (!event.extend) {
    if (state.anchor === null && state.focus !== null && compareSelectionAnchors(moved, state.focus) === 0) {
      return state;
    }
    return { anchor: null, focus: moved };
  }

  // Keep an existing anchor fixed; when starting a selection, anchor at the
  // caret we moved away from.
  const anchor = state.anchor ?? cursor;
  return { anchor, focus: moved };
}

// ---------------------------------------------------------------------------
// Mouse drag selection state machine
// ---------------------------------------------------------------------------

export type DragSelectionPhase = "idle" | "dragging" | "done";

export interface DragSelectionState {
  readonly phase: DragSelectionPhase;
  readonly anchor: SelectionPoint | null;
  readonly current: SelectionPoint | null;
}

export const IDLE_DRAG_SELECTION: DragSelectionState = Object.freeze({
  phase: "idle",
  anchor: null,
  current: null,
});

function isLeftButton(event: TuiMouseEvent): boolean {
  // SGR button bits: 0-1 button number, 2-4 modifiers, 5 motion, 6 wheel.
  if ((event.button & 64) !== 0) return false;
  return (event.button & 3) === MOUSE_BUTTON_LEFT;
}

function eventPoint(event: TuiMouseEvent): SelectionPoint {
  return { row: event.y, col: event.x };
}

/**
 * Pure reducer for the mouse drag-selection gesture:
 * left press anchors, motion while dragging extends, release finishes.
 * Wheel events, non-left buttons, and motion/release without an active drag
 * are ignored (the same state reference is returned).
 */
export function reduceDragSelection(state: DragSelectionState, event: TuiMouseEvent): DragSelectionState {
  if (!isLeftButton(event)) return state;
  const motion = (event.button & MOUSE_MOTION) !== 0;
  const point = eventPoint(event);

  if (event.kind === "press") {
    if (motion) {
      if (state.phase !== "dragging") return state;
      return { phase: "dragging", anchor: state.anchor, current: point };
    }
    return { phase: "dragging", anchor: point, current: point };
  }

  // Release: only finishes an active drag; a stray release is ignored.
  if (state.phase !== "dragging") return state;
  return { phase: "done", anchor: state.anchor, current: point };
}
