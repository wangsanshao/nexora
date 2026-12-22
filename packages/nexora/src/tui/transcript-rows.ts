/**
 * Row-based transcript model shared by rendering, scrolling and text
 * selection. Every entry is expanded into terminal display rows at a given
 * column width; wrapping happens once here so the rendered frame, the
 * viewport window and the selection layout all agree on row boundaries and
 * screen coordinates.
 *
 * The module is pure (no React/Ink imports) so both `app.tsx` and
 * `selection.ts` can consume the same expansion result.
 */

import { toolStatusSymbol, toolVerb, type TuiEntry, type TuiEntryKind } from "./transcript.js";
import { findLinks } from "./linkify.js";
import { truncateToColumns } from "./status.js";

export type TranscriptPart = "text" | "details" | "output" | "summary";

/** Prefix rendered before a text entry's first display row. */
export const ENTRY_PREFIXES: Readonly<Record<Exclude<TuiEntryKind, "tool_call">, string>> = Object.freeze({
  user: "> ",
  agent: "  ",
  reasoning: "~ ",
});

/** Indent applied to detail and expanded tool output lines. */
export const BODY_INDENT = "    ";

export type DisplayCellStyle =
  | "focus-prefix"
  | "entry-prefix"
  | "text"
  | "detail"
  | "output"
  | "summary-symbol"
  | "summary-verb"
  | "summary-title"
  | "summary-arg"
  | "summary-suffix"
  | "hint";

/** A source range in an entry's original part string (UTF-16 offsets). */
export interface DisplaySourceSpan {
  readonly entryIndex: number;
  readonly part: TranscriptPart;
  readonly partIndex: number;
  readonly offsetStart: number;
  readonly offsetEnd: number;
}

/** One placed glyph on a display row (0-based column). */
export interface DisplayCell {
  readonly char: string;
  readonly width: number;
  readonly colStart: number;
  readonly source: DisplaySourceSpan | null;
  readonly style: DisplayCellStyle;
  /** OSC 8 target for a link glyph, or null for ordinary text. */
  readonly link: string | null;
}

/** One visual terminal row produced by expanding `entries`. */
export interface DisplayRow {
  readonly key: string;
  readonly entryIndex: number;
  readonly entryId: string;
  readonly entryKind: TuiEntryKind;
  readonly part: TranscriptPart;
  readonly partIndex: number;
  /** Index into `DisplayLineMeta` for the source hard line this row wrapped from. */
  readonly lineId: number;
  /** 0-based hard line index within the part. */
  readonly lineIndex: number;
  /** 0-based wrapped row index within that hard line. */
  readonly wrapIndex: number;
  readonly focused: boolean;
  readonly cells: readonly DisplayCell[];
  /** Row text = concatenation of cell chars (may be empty for blank lines). */
  readonly text: string;
}

/** Per-hard-line source metadata shared by all wrapped rows of that line. */
export interface DisplayLineMeta {
  readonly id: number;
  readonly entryIndex: number;
  readonly part: TranscriptPart;
  readonly partIndex: number;
  readonly lineIndex: number;
  readonly lineStart: number;
  /** Whole original part string; cell offsets index into this string. */
  readonly sourceText: string;
}

export interface ExpandedTranscript {
  readonly rows: readonly DisplayRow[];
  readonly lines: readonly DisplayLineMeta[];
}

export interface ExpandTranscriptOptions {
  readonly columns: number;
  /** When true, text rows carry the browse-mode focus prefix ("› " / "  "). */
  readonly toolFocusActive?: boolean;
  readonly focusedEntryId?: string | null;
}

export interface ViewportWindow {
  readonly rows: readonly DisplayRow[];
  readonly hiddenAbove: number;
  readonly hiddenBelow: number;
  readonly totalRows: number;
  /** Clamped offset (rows scrolled up from the bottom). */
  readonly offset: number;
  readonly maxOffset: number;
  readonly startIndex: number;
  readonly endIndex: number;
}

// ---------------------------------------------------------------------------
// Display metrics (mirror of status.ts / Ink wrap rules)
// ---------------------------------------------------------------------------

function isWide(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
    (codePoint >= 0x3041 && codePoint <= 0x33ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xa000 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
    (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

export function characterWidth(character: string): number {
  const codePoint = character.codePointAt(0) ?? 0;
  if (codePoint === 0) return 0;
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  if (codePoint >= 0x0300 && codePoint <= 0x036f) return 0;
  return isWide(codePoint) ? 2 : 1;
}

export function displayWidthOf(text: string): number {
  let width = 0;
  for (const character of text) width += characterWidth(character);
  return width;
}

function isSanitizeRemoved(character: string): boolean {
  const codePoint = character.codePointAt(0) ?? 0;
  return (
    (codePoint >= 0x00 && codePoint <= 0x08) ||
    codePoint === 0x0b ||
    codePoint === 0x0c ||
    (codePoint >= 0x0e && codePoint <= 0x1f) ||
    codePoint === 0x7f
  );
}

/** Rows one hard line occupies after word wrapping at `width` (Ink parity). */
function wrappedRowsForLine(line: string, width: number): number {
  let rows = 1;
  let rowLength = 0;
  const words = line.split(" ");
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const wordWidth = displayWidthOf(word);
    if (index > 0) {
      if (rowLength >= width) {
        rows += 1;
        rowLength = 0;
      }
      rowLength += 1;
    }
    if (wordWidth > width) {
      for (const grapheme of word) {
        const glyphWidth = characterWidth(grapheme);
        if (glyphWidth <= 0) continue;
        if (rowLength > 0 && rowLength + glyphWidth > width) {
          rows += 1;
          rowLength = 0;
        }
        rowLength += glyphWidth;
      }
    } else if (wordWidth > 0 && rowLength > 0 && rowLength + wordWidth > width) {
      rows += 1;
      rowLength = wordWidth;
    } else {
      rowLength += wordWidth;
    }
  }
  return rows;
}

/** Display rows `text` occupies after wrapping at `columns`. */
export function wrappedLineCount(text: string, columns: number): number {
  const width = Math.max(1, Math.floor(columns));
  let rows = 0;
  for (const line of text.split("\n")) rows += wrappedRowsForLine(line, width);
  return rows;
}

// ---------------------------------------------------------------------------
// Glyph units + wrapping
// ---------------------------------------------------------------------------

interface RawUnit {
  char: string;
  width: number;
  offsetStart: number | null;
  offsetEnd: number | null;
  style: DisplayCellStyle;
  link: string | null;
}

interface WorkGlyph {
  readonly char: string;
  readonly width: number;
  readonly source: DisplaySourceSpan | null;
  readonly style: DisplayCellStyle;
  readonly link: string | null;
}

interface PlacedGlyph extends WorkGlyph {
  readonly colStart: number;
}

function makeChromeUnits(text: string, style: DisplayCellStyle): RawUnit[] {
  const units: RawUnit[] = [];
  for (const character of text) {
    units.push({
      char: character,
      width: characterWidth(character),
      offsetStart: null,
      offsetEnd: null,
      style,
      link: null,
    });
  }
  return units;
}

function makeSourceUnits(
  text: string,
  baseOffset: number,
  style: DisplayCellStyle,
  link: string | null = null,
): RawUnit[] {
  const units: RawUnit[] = [];
  let offset = baseOffset;
  for (const character of text) {
    units.push({
      char: character,
      width: characterWidth(character),
      offsetStart: offset,
      offsetEnd: offset + character.length,
      style,
      link,
    });
    offset += character.length;
  }
  return units;
}

/**
 * Visible glyph units of one hard line of entry text, applying the same
 * markdown-link collapsing as rendering (labels are visible, targets hidden)
 * while mapping every visible glyph back to its source offsets.
 */
function makeVisibleTextUnits(
  rawLine: string,
  lineBaseOffset: number,
  style: DisplayCellStyle,
): RawUnit[] {
  const matches = findLinks(rawLine);
  const units: RawUnit[] = [];
  let cursor = 0;
  const pushPlain = (start: number, end: number): void => {
    if (end <= start) return;
    units.push(...makeSourceUnits(rawLine.slice(start, end), lineBaseOffset + start, style, null));
  };
  for (const match of matches) {
    pushPlain(cursor, match.start);
    const labelBase = match.source === "markdown" ? match.start + 1 : match.start;
    units.push(...makeSourceUnits(match.text, lineBaseOffset + labelBase, style, match.url));
    cursor = match.end;
  }
  pushPlain(cursor, rawLine.length);
  return units;
}

/**
 * Merges zero-width source glyphs (combining marks, controls) into their
 * adjacent visible glyph so selection spans include them and no zero-width
 * cells confuse column placement.
 */
function mergeZeroWidthUnits(units: readonly RawUnit[], entryIndex: number, part: TranscriptPart, partIndex: number): WorkGlyph[] {
  const out: Array<{
    char: string;
    width: number;
    offsetStart: number | null;
    offsetEnd: number | null;
    style: DisplayCellStyle;
    link: string | null;
  }> = [];
  let pendingStart: number | null = null;
  for (const unit of units) {
    if (unit.width <= 0) {
      if (unit.offsetStart !== null) {
        const last = out[out.length - 1];
        if (last !== undefined && last.offsetStart !== null && last.offsetEnd !== null) {
          last.char += unit.char;
          last.offsetEnd = Math.max(last.offsetEnd, unit.offsetEnd ?? last.offsetEnd);
        } else if (pendingStart === null) {
          pendingStart = unit.offsetStart;
        }
        continue;
      }
      // Zero-width chrome: attach to previous or ignore.
      const last = out[out.length - 1];
      if (last !== undefined) last.char += unit.char;
      continue;
    }
    const start = unit.offsetStart === null
      ? null
      : pendingStart === null
        ? unit.offsetStart
        : Math.min(pendingStart, unit.offsetStart);
    pendingStart = null;
    out.push({
      char: unit.char,
      width: unit.width,
      offsetStart: start,
      offsetEnd: unit.offsetEnd,
      style: unit.style,
      link: unit.link,
    });
  }
  return out.map((item) => ({
    char: item.char,
    width: item.width,
    source: item.offsetStart === null || item.offsetEnd === null
      ? null
      : {
          entryIndex,
          part,
          partIndex,
          offsetStart: item.offsetStart,
          offsetEnd: item.offsetEnd,
        },
    style: item.style,
    link: item.link,
  }));
}

/** Word/glyph wrapping mirroring Ink's `wrap-ansi` layout. */
function wrapGlyphs(glyphs: readonly WorkGlyph[], width: number): PlacedGlyph[][] {
  const rows: PlacedGlyph[][] = [[]];
  let rowLength = 0;
  const words: WorkGlyph[][] = [[]];
  const separators: WorkGlyph[] = [];
  for (const glyph of glyphs) {
    if (glyph.char === " ") {
      separators.push(glyph);
      words.push([]);
    } else {
      words[words.length - 1]!.push(glyph);
    }
  }
  const place = (glyph: WorkGlyph, col: number): void => {
    rows[rows.length - 1]!.push({ ...glyph, colStart: col });
  };

  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    let wordWidth = 0;
    for (const glyph of word) wordWidth += glyph.width;
    if (index > 0) {
      const separator = separators[index - 1]!;
      if (rowLength >= width) {
        rows.push([]);
        rowLength = 0;
      }
      place(separator, rowLength);
      rowLength += 1;
    }
    if (wordWidth > width) {
      for (const glyph of word) {
        if (glyph.width <= 0) continue;
        if (rowLength > 0 && rowLength + glyph.width > width) {
          rows.push([]);
          rowLength = 0;
        }
        place(glyph, rowLength);
        rowLength += glyph.width;
      }
    } else if (wordWidth > 0 && rowLength > 0 && rowLength + wordWidth > width) {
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

function workGlyphsToRow(
  placed: readonly PlacedGlyph[],
  entryIndex: number,
  part: TranscriptPart,
  partIndex: number,
  base: {
    keyPrefix: string;
    entryId: string;
    entryKind: TuiEntryKind;
    lineId: number;
    lineIndex: number;
    wrapIndex: number;
    focused: boolean;
  },
): DisplayRow {
  const cells: DisplayCell[] = placed.map((glyph) => ({
    char: glyph.char,
    width: glyph.width,
    colStart: glyph.colStart,
    source: glyph.source,
    style: glyph.style,
    link: glyph.link,
  }));
  return {
    key: `${base.keyPrefix}:${base.lineId}:${base.wrapIndex}`,
    entryIndex,
    entryId: base.entryId,
    entryKind: base.entryKind,
    part,
    partIndex,
    lineId: base.lineId,
    lineIndex: base.lineIndex,
    wrapIndex: base.wrapIndex,
    focused: base.focused,
    cells,
    text: cells.map((cell) => cell.char).join(""),
  };
}

// ---------------------------------------------------------------------------
// Entry expansion
// ---------------------------------------------------------------------------

interface HardLine {
  readonly text: string;
  readonly lineIndex: number;
  readonly lineStart: number;
}

function splitHardLines(text: string): HardLine[] {
  const lines: HardLine[] = [];
  let offset = 0;
  const parts = text.split("\n");
  for (let index = 0; index < parts.length; index += 1) {
    const line = parts[index]!;
    lines.push({ text: line, lineIndex: index, lineStart: offset });
    offset += line.length + 1;
  }
  return lines;
}

interface ExpansionState {
  readonly columns: number;
  readonly entryIndex: number;
  readonly entry: TuiEntry;
  readonly focused: boolean;
  readonly toolFocusActive: boolean;
  readonly rows: DisplayRow[];
  readonly lines: DisplayLineMeta[];
  rowCounter: number;
}

function pushWrappedLine(
  state: ExpansionState,
  options: {
    readonly part: TranscriptPart;
    readonly partIndex: number;
    readonly line: HardLine;
    readonly sourceText: string;
    readonly units: readonly RawUnit[];
    readonly style: DisplayCellStyle;
  },
): void {
  const width = state.columns;
  const glyphs = mergeZeroWidthUnits(options.units, state.entryIndex, options.part, options.partIndex);
  const wrapped = wrapGlyphs(glyphs, width);
  const lineId = state.lines.length;
  state.lines.push({
    id: lineId,
    entryIndex: state.entryIndex,
    part: options.part,
    partIndex: options.partIndex,
    lineIndex: options.line.lineIndex,
    lineStart: options.line.lineStart,
    sourceText: options.sourceText,
  });
  for (let wrapIndex = 0; wrapIndex < wrapped.length; wrapIndex += 1) {
    state.rows.push(workGlyphsToRow(wrapped[wrapIndex]!, state.entryIndex, options.part, options.partIndex, {
      keyPrefix: `${state.entry.id}`,
      entryId: state.entry.id,
      entryKind: state.entry.kind,
      lineId,
      lineIndex: options.line.lineIndex,
      wrapIndex,
      focused: state.focused,
    }));
    state.rowCounter += 1;
  }
}

function appendTextPart(state: ExpansionState): void {
  const { entry } = state;
  if (entry.kind === "tool_call") return;
  const prefix = ENTRY_PREFIXES[entry.kind];
  const focusPrefix = state.toolFocusActive ? (state.focused ? "› " : "  ") : "";
  const hardLines = splitHardLines(entry.text);
  for (const line of hardLines) {
    const units: RawUnit[] = [];
    if (line.lineIndex === 0) {
      if (focusPrefix.length > 0) units.push(...makeChromeUnits(focusPrefix, "focus-prefix"));
      units.push(...makeChromeUnits(prefix, "entry-prefix"));
    }
    units.push(...makeVisibleTextUnits(line.text, line.lineStart, "text"));
    pushWrappedLine(state, {
      part: "text",
      partIndex: 0,
      line,
      sourceText: entry.text,
      units,
      style: "text",
    });
  }
}

function appendDetailSpecs(
  state: ExpansionState,
  specs: readonly string[],
  part: "details" | "output",
  style: DisplayCellStyle,
): void {
  for (let partIndex = 0; partIndex < specs.length; partIndex += 1) {
    const spec = specs[partIndex]!;
    const hardLines = splitHardLines(spec);
    for (const line of hardLines) {
      const units: RawUnit[] = [];
      if (line.lineIndex === 0) units.push(...makeChromeUnits(BODY_INDENT, style));
      units.push(...makeSourceUnits(line.text, line.lineStart, style));
      pushWrappedLine(state, {
        part,
        partIndex,
        line,
        sourceText: spec,
        units,
        style,
      });
    }
  }
}

function toolSummarySuffix(entry: TuiEntry): string {
  const hidden = (entry.details?.length ?? 0) + (entry.outputLines?.length ?? 0);
  if (hidden <= 0) return "";
  if (entry.expanded === true) return "▾";
  return `▸ … ${hidden} line${hidden === 1 ? "" : "s"}`;
}

interface SummaryUnit {
  readonly text: string;
  readonly style: DisplayCellStyle;
}

function appendToolSummary(state: ExpansionState): void {
  const { entry, columns } = state;
  const focusPrefix = state.toolFocusActive ? (state.focused ? "› " : "  ") : "";
  const symbol = toolStatusSymbol(entry.status);
  const verb = toolVerb(entry.status, entry.command === true);
  const suffix = toolSummarySuffix(entry);
  const raw = entry.summary ?? "";
  const reserved = displayWidthOf(focusPrefix) + (suffix.length === 0 ? 0 : displayWidthOf(suffix) + 1);
  const budget = Math.max(
    0,
    columns - reserved - displayWidthOf(symbol) - 1 - displayWidthOf(verb) - 1 - displayWidthOf(entry.title) - 1,
  );
  const summary = raw.length > 0 ? truncateToColumns(raw, budget) : "";
  const parts: SummaryUnit[] = [
    { text: `${symbol} `, style: "summary-symbol" },
    { text: `${verb} `, style: "summary-verb" },
    { text: entry.title, style: "summary-title" },
  ];
  if (summary.length > 0) parts.push({ text: ` ${summary}`, style: "summary-arg" });
  if (suffix.length > 0) parts.push({ text: ` ${suffix}`, style: "summary-suffix" });

  const sourceParts = parts.map((part) => part.text).join("");
  // Guarantee the summary never wraps: clip the full generated line when a
  // very long title would otherwise exceed the terminal width.
  let sourceText = sourceParts;
  let units: RawUnit[] = [];
  if (displayWidthOf(sourceParts) > Math.max(1, columns - displayWidthOf(focusPrefix))) {
    const clipped = truncateToColumns(sourceParts, Math.max(0, columns - displayWidthOf(focusPrefix)));
    sourceText = clipped;
    let offset = 0;
    for (const character of clipped) {
      units.push({
        char: character,
        width: characterWidth(character),
        offsetStart: offset,
        offsetEnd: offset + character.length,
        style: "summary-arg",
        link: null,
      });
      offset += character.length;
    }
  } else {
    let offset = 0;
    for (const part of parts) {
      for (const character of part.text) {
        units.push({
          char: character,
          width: characterWidth(character),
          offsetStart: offset,
          offsetEnd: offset + character.length,
          style: part.style,
          link: null,
        });
        offset += character.length;
      }
    }
  }
  const focusUnits = makeChromeUnits(focusPrefix, "focus-prefix");
  units = [...focusUnits, ...units];

  const lineId = state.lines.length;
  state.lines.push({
    id: lineId,
    entryIndex: state.entryIndex,
    part: "summary",
    partIndex: 0,
    lineIndex: 0,
    lineStart: 0,
    sourceText,
  });

  // Place sequentially: the line is already clipped to at most `columns`.
  const glyphs = mergeZeroWidthUnits(units, state.entryIndex, "summary", 0);
  const placed: PlacedGlyph[] = [];
  let col = 0;
  for (const glyph of glyphs) {
    placed.push({ ...glyph, colStart: col });
    col += glyph.width;
  }
  state.rows.push(workGlyphsToRow(placed, state.entryIndex, "summary", 0, {
    keyPrefix: entry.id,
    entryId: entry.id,
    entryKind: entry.kind,
    lineId,
    lineIndex: 0,
    wrapIndex: 0,
    focused: state.focused,
  }));
  state.rowCounter += 1;
}

function expandEntry(
  entry: TuiEntry,
  entryIndex: number,
  options: { columns: number; toolFocusActive: boolean; focusedEntryId: string | null },
  rows: DisplayRow[],
  lines: DisplayLineMeta[],
): void {
  const focused = options.toolFocusActive && options.focusedEntryId === entry.id;
  const state: ExpansionState = {
    columns: options.columns,
    entryIndex,
    entry,
    focused,
    toolFocusActive: options.toolFocusActive,
    rows,
    lines,
    rowCounter: 0,
  };
  if (entry.kind === "tool_call") {
    appendToolSummary(state);
    if (entry.expanded === true) {
      appendDetailSpecs(state, entry.details ?? [], "details", "detail");
      appendDetailSpecs(state, entry.outputLines ?? [], "output", "output");
    }
    return;
  }
  appendTextPart(state);
  appendDetailSpecs(state, entry.details ?? [], "details", "detail");
}

/**
 * Expands entries into terminal display rows for the given column width.
 * Rows are ordered top-to-bottom in reading order.
 */
export function expandTranscriptRows(
  entries: readonly TuiEntry[],
  options: ExpandTranscriptOptions,
): ExpandedTranscript {
  const rawColumns = Number.isFinite(options.columns) ? options.columns : 1;
  const columns = Math.max(1, Math.floor(rawColumns));
  const rows: DisplayRow[] = [];
  const lines: DisplayLineMeta[] = [];
  const toolFocusActive = options.toolFocusActive === true;
  const focusedEntryId = options.focusedEntryId ?? null;
  for (let index = 0; index < entries.length; index += 1) {
    expandEntry(entries[index]!, index, { columns, toolFocusActive, focusedEntryId }, rows, lines);
  }
  return { rows, lines };
}

/** Display row count of a single entry (folded tools = 1 summary row). */
export function entryDisplayRowCount(entry: TuiEntry, columns: number): number {
  return expandTranscriptRows([entry], { columns }).rows.length;
}

// ---------------------------------------------------------------------------
// Viewport windowing
// ---------------------------------------------------------------------------

/**
 * Slices the display rows for a viewport of `budget` rows.
 *
 * `offsetLines` counts display rows scrolled up from the bottom: 0 anchors the
 * window at the newest row (bottom), and each +1 moves the content window up by
 * exactly one display row. Hidden counts are actual display rows skipped above
 * and below the window; edge hint rows are rendered separately so they never
 * change the content window's size or movement.
 */
export function windowDisplayRows(
  rows: readonly DisplayRow[],
  budget: number,
  offsetLines: number,
): ViewportWindow {
  const total = rows.length;
  const limit = Math.max(1, Math.floor(Number.isFinite(budget) ? budget : 1));
  if (total <= limit) {
    return {
      rows,
      hiddenAbove: 0,
      hiddenBelow: 0,
      totalRows: total,
      offset: 0,
      maxOffset: 0,
      startIndex: 0,
      endIndex: total,
    };
  }
  const maxOffset = total - limit;
  const rawOffset = Number.isFinite(offsetLines) ? Math.floor(offsetLines) : 0;
  const offset = Math.max(0, Math.min(rawOffset, maxOffset));
  const endIndex = total - offset;
  const startIndex = endIndex - limit;
  return {
    rows: rows.slice(startIndex, endIndex),
    hiddenAbove: startIndex,
    hiddenBelow: total - endIndex,
    totalRows: total,
    offset,
    maxOffset,
    startIndex,
    endIndex,
  };
}

/**
 * Anchors the viewport at `startIndex` (browse mode) and keeps `budget` rows
 * from that row onward, dropping the tail that does not fit while still
 * tracking how many display rows exist above and below the window.
 */
export function anchorDisplayRows(
  rows: readonly DisplayRow[],
  startIndex: number,
  budget: number,
): ViewportWindow {
  const total = rows.length;
  const limit = Math.max(1, Math.floor(Number.isFinite(budget) ? budget : 1));
  if (total === 0) {
    return {
      rows: [],
      hiddenAbove: 0,
      hiddenBelow: 0,
      totalRows: 0,
      offset: 0,
      maxOffset: 0,
      startIndex: 0,
      endIndex: 0,
    };
  }
  const start = Math.max(0, Math.min(Number.isFinite(startIndex) ? Math.floor(startIndex) : 0, total - 1));
  const endIndex = Math.min(total, start + limit);
  return {
    rows: rows.slice(start, endIndex),
    hiddenAbove: start,
    hiddenBelow: total - endIndex,
    totalRows: total,
    offset: 0,
    maxOffset: Math.max(0, total - limit),
    startIndex: start,
    endIndex,
  };
}

/** Edge hint text for skipped display rows; never produces "0 lines hidden". */
export function formatHiddenHint(count: number, direction: "above" | "below", columns: number): string {
  const hidden = Math.max(0, Math.floor(count));
  if (hidden === 0) return "";
  const limit = Math.max(1, Math.floor(columns));
  const full = `… ${hidden} line${hidden === 1 ? "" : "s"} hidden ${direction}`;
  if (displayWidthOf(full) <= limit) return full;
  const compact = `… ${hidden} hidden ${direction}`;
  return truncateToColumns(compact, limit);
}
