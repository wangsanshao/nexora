/**
 * Transcript text selection: a pure, zero-dependency mirror of the TUI's
 * transcript layout (wrap / truncate / prefix / indent) that maps 1-based
 * screen coordinates in the transcript viewport to source-text offsets and
 * extracts the plain text covered by a mouse drag.
 *
 * This module must not import `app.tsx` (the surface will import this module
 * later, and a reverse import would create a cycle). The metric helpers below
 * intentionally duplicate `app.tsx`'s `wrappedLineCount` / `entryLineCount` /
 * `sliceLinesMiddle` / `truncateLines` and `status.ts`'s width / sanitize rules;
 * the tests lock them against `app.tsx`'s exported layout functions.
 */

import { MOUSE_BUTTON_LEFT, MOUSE_MOTION, type TuiMouseEvent } from "./mouse.js";
import type { TuiEntry, ToolOutputStatus } from "./transcript.js";

/** Prefix rendered before each text entry's first line (mirrors app.tsx). */
const entryPrefixes: Readonly<Record<Exclude<TuiEntry["kind"], "tool_call">, string>> = Object.freeze({
  user: "> ",
  agent: "  ",
  reasoning: "~ ",
});

/** Indent applied to diff details and expanded tool output lines (mirrors app.tsx). */
const BODY_INDENT = "    ";

export type SelectionPart = "text" | "details" | "output" | "summary";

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
  /** When set, window entries like `windowTranscriptByLines` at this row budget. */
  readonly maxRows?: number;
  /** Rows scrolled up from the newest entry (only meaningful with `maxRows`). */
  readonly offsetLines?: number;
}

// ---------------------------------------------------------------------------
// Display metrics (mirror of status.ts + app.tsx, kept local to avoid app import)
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

function characterWidth(character: string): number {
  const codePoint = character.codePointAt(0) ?? 0;
  if (codePoint === 0) return 0;
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  if (codePoint >= 0x0300 && codePoint <= 0x036f) return 0;
  return isWide(codePoint) ? 2 : 1;
}

function displayWidthOf(text: string): number {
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

/** Single-line truncation mirroring `truncateToColumns` (used for tool summaries). */
function truncateToColumnsLocal(text: string, columns: number): string {
  const limit = Math.max(0, Math.floor(columns));
  if (limit === 0) return "";
  const sanitized = Array.from(text).filter((character) => !isSanitizeRemoved(character));
  let width = 0;
  let out = "";
  for (const character of sanitized) {
    const next = width + characterWidth(character);
    if (next > limit) {
      if (limit <= 1) return "…";
      let trimmedWidth = 0;
      let trimmed = "";
      for (const kept of Array.from(out)) {
        const candidate = trimmedWidth + characterWidth(kept);
        if (candidate > limit - 1) break;
        trimmedWidth = candidate;
        trimmed += kept;
      }
      return `${trimmed}…`;
    }
    width = next;
    out += character;
  }
  return out;
}

/** Rows one hard line occupies after word wrapping at `width` (mirror of app.tsx). */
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

/** Display rows `text` occupies after wrapping at `columns` (mirror of app.tsx). */
function wrappedLineCount(text: string, columns: number): number {
  const width = Math.max(1, Math.floor(columns));
  let rows = 0;
  for (const line of text.split("\n")) {
    rows += wrappedRowsForLine(line, width);
  }
  return rows;
}

function textEntryPrefix(kind: TuiEntry["kind"]): string {
  return kind === "tool_call" ? "" : entryPrefixes[kind];
}

function localEntryLineCount(entry: TuiEntry, columns: number): number {
  if (entry.kind === "tool_call") {
    let rows = 1;
    if (entry.expanded === true) {
      for (const detail of entry.details ?? []) rows += wrappedLineCount(`${BODY_INDENT}${detail}`, columns);
      for (const output of entry.outputLines ?? []) rows += wrappedLineCount(`${BODY_INDENT}${output}`, columns);
    }
    return rows;
  }
  let rows = wrappedLineCount(`${entryPrefixes[entry.kind]}${entry.text}`, columns);
  for (const detail of entry.details ?? []) rows += wrappedLineCount(`${BODY_INDENT}${detail}`, columns);
  return rows;
}

// ---------------------------------------------------------------------------
// Tool summary mirror
// ---------------------------------------------------------------------------

function toolStatusSymbolLocal(status: ToolOutputStatus | undefined): string {
  switch (status) {
    case "ok": return "✓";
    case "error": return "✗";
    case "cancelled":
    case "denied":
    case "uncertain": return "⊘";
    case "unknown_tool": return "?";
    default: return "◌";
  }
}

function toolVerbLocal(status: ToolOutputStatus | undefined, command: boolean): string {
  if (command) return status === undefined ? "Running" : "Ran";
  return status === undefined ? "Calling" : "Called";
}

function toolSummarySuffixLocal(entry: TuiEntry): string {
  const hidden = (entry.details?.length ?? 0) + (entry.outputLines?.length ?? 0);
  if (hidden <= 0) return "";
  if (entry.expanded === true) return "▾";
  return `▸ … ${hidden} line${hidden === 1 ? "" : "s"}`;
}

/** Mirrors app.tsx's `toolSummaryLine` (without tool-focus prefix) + JSX assembly. */
function toolSummaryLineText(entry: TuiEntry, columns: number): string {
  const symbol = toolStatusSymbolLocal(entry.status);
  const verb = toolVerbLocal(entry.status, entry.command === true);
  const raw = entry.summary ?? "";
  let summary = "";
  if (raw.length > 0) {
    const budget = Math.max(
      0,
      columns - displayWidthOf(symbol) - 1 - displayWidthOf(verb) - 1 - displayWidthOf(entry.title) - 1,
    );
    summary = truncateToColumnsLocal(raw, budget);
  }
  const suffix = toolSummarySuffixLocal(entry);
  return `${symbol} ${verb} ${entry.title}${summary.length === 0 ? "" : ` ${summary}`}${suffix.length === 0 ? "" : ` ${suffix}`}`;
}

function truncationHint(hidden: number): string {
  return `… ${hidden} line${hidden === 1 ? "" : "s"} hidden`;
}

// ---------------------------------------------------------------------------
// Mapped layout model
// ---------------------------------------------------------------------------

interface AnchorLocation {
  readonly entryIndex: number;
  readonly part: SelectionPart;
  readonly partIndex: number;
}

interface SourceSpan extends AnchorLocation {
  readonly offsetStart: number;
  readonly offsetEnd: number;
}

interface RawUnit {
  readonly char: string;
  readonly width: number;
  /** UTF-16 offset in the part source string; null for chrome (ellipsis). */
  readonly offset: number | null;
}

interface BlockChar {
  readonly char: string;
  readonly width: number;
  readonly source: SourceSpan | null;
}

interface SourceLineMeta {
  readonly part: SelectionPart;
  readonly partIndex: number;
  readonly lineIndex: number;
  readonly lineStart: number;
  /** Whole original part string; offsets in spans index into this string. */
  readonly sourceText: string;
}

interface BlockLine {
  readonly chars: readonly BlockChar[];
  readonly sourceLine: SourceLineMeta | null;
}

interface RenderBlock {
  readonly prefix: string;
  readonly lines: readonly BlockLine[];
  /** Tool summary rows never wrap in app.tsx's height estimate (always one row). */
  readonly singleRow: boolean;
}

interface SourceLineSpec {
  readonly text: string;
  readonly lineIndex: number;
  readonly baseOffset: number;
}

interface DetailSpec {
  readonly text: string;
  readonly part: "details" | "output";
  readonly partIndex: number;
}

interface PreparedEntry {
  readonly index: number;
  readonly entry: TuiEntry;
  readonly textLines: readonly SourceLineSpec[];
  readonly detailSpecs: readonly DetailSpec[];
  readonly outputSpecs: readonly DetailSpec[];
  readonly height: number;
}

interface RenderedLine {
  readonly kind: "source" | "hint";
  /** Present when kind === "source". */
  readonly line: SourceLineSpec | null;
  readonly clipLimit: number | undefined;
  readonly text: string;
}

interface RenderedDetail {
  readonly kind: "source" | "hint";
  readonly spec: DetailSpec | null;
  readonly clipLimit: number | undefined;
  readonly text: string;
}

interface InternalGlyph {
  readonly char: string;
  readonly width: number;
  /** 0-based starting column. */
  readonly colStart: number;
  readonly source: SourceSpan | null;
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
  readonly visibleStart: number;
  readonly visibleEnd: number;
  readonly rows: number[];
}

interface InternalLayoutData {
  readonly columns: number;
  readonly rows: readonly InternalRow[];
  readonly chunks: readonly LayoutChunk[];
}

const internalLayouts = new WeakMap<TranscriptLayout, InternalLayoutData>();

// ---------------------------------------------------------------------------
// Text → mapped glyph units
// ---------------------------------------------------------------------------

function createRawUnits(text: string, baseOffset: number): RawUnit[] {
  const units: RawUnit[] = [];
  let offset = baseOffset;
  for (const character of text) {
    units.push({ char: character, width: characterWidth(character), offset });
    offset += character.length;
  }
  return units;
}

function trimRawUnitsToWidth(units: readonly RawUnit[], limit: number): RawUnit[] {
  const out: RawUnit[] = [];
  let width = 0;
  for (const unit of units) {
    const next = width + unit.width;
    if (next > limit) break;
    width = next;
    out.push(unit);
  }
  return out;
}

function ellipsisUnit(): RawUnit {
  const char = "…";
  return { char, width: characterWidth(char), offset: null };
}

/** Mapped equivalent of `truncateToColumns`, preserving source offsets. */
function clipRawUnits(units: readonly RawUnit[], limit: number): RawUnit[] {
  const max = Math.max(0, Math.floor(limit));
  if (max === 0) return [];
  const sanitized = units.filter((unit) => unit.offset !== null && !isSanitizeRemoved(unit.char));
  const out: RawUnit[] = [];
  let width = 0;
  for (const unit of sanitized) {
    const next = width + unit.width;
    if (next > max) {
      if (max <= 1) return [ellipsisUnit()];
      return [...trimRawUnitsToWidth(out, max - 1), ellipsisUnit()];
    }
    width = next;
    out.push(unit);
  }
  return out;
}

function splitUnitsByNewline(units: readonly RawUnit[], baseOffset: number): Array<{ units: RawUnit[]; lineStart: number }> {
  const result: Array<{ units: RawUnit[]; lineStart: number }> = [];
  let current: RawUnit[] = [];
  let lineStart = baseOffset;
  for (const unit of units) {
    if (unit.char === "\n") {
      result.push({ units: current, lineStart });
      lineStart = (unit.offset ?? lineStart) + unit.char.length;
      current = [];
    } else {
      current.push(unit);
    }
  }
  result.push({ units: current, lineStart });
  return result;
}

function unitsToBlockChars(units: readonly RawUnit[], location: AnchorLocation): BlockChar[] {
  const out: BlockChar[] = [];
  let pendingZeroStart: number | null = null;
  for (const unit of units) {
    if (unit.offset === null) {
      out.push({ char: unit.char, width: unit.width, source: null });
      continue;
    }
    const unitEnd = unit.offset + unit.char.length;
    if (unit.width <= 0) {
      // Zero-width source glyphs attach to the previous (or next) visible glyph
      // so selecting that glyph still copies combining marks / controls.
      const last = out[out.length - 1];
      if (last !== undefined && last.source !== null) {
        out[out.length - 1] = {
          char: last.char,
          width: last.width,
          source: { ...last.source, offsetEnd: Math.max(last.source.offsetEnd, unitEnd) },
        };
      } else if (pendingZeroStart === null) {
        pendingZeroStart = unit.offset;
      }
      continue;
    }
    const start = pendingZeroStart === null ? unit.offset : Math.min(pendingZeroStart, unit.offset);
    pendingZeroStart = null;
    out.push({
      char: unit.char,
      width: unit.width,
      source: { ...location, offsetStart: start, offsetEnd: unitEnd },
    });
  }
  return out;
}

function chromeChars(text: string): BlockChar[] {
  return Array.from(text).map((char) => ({ char, width: characterWidth(char), source: null }));
}

function generatedLine(text: string): BlockLine {
  return { chars: chromeChars(text), sourceLine: null };
}

function buildBlockLinesFromText(
  text: string,
  baseOffset: number,
  location: AnchorLocation,
  sourceText: string,
  startLineIndex: number,
  clipLimit: number | undefined,
): BlockLine[] {
  let units = createRawUnits(text, baseOffset);
  if (clipLimit !== undefined) units = clipRawUnits(units, clipLimit);
  return splitUnitsByNewline(units, baseOffset).map((part, index) => ({
    chars: unitsToBlockChars(part.units, location),
    sourceLine: {
      part: location.part,
      partIndex: location.partIndex,
      lineIndex: startLineIndex + index,
      lineStart: part.lineStart,
      sourceText,
    },
  }));
}

function detailBlockFromText(
  entryIndex: number,
  spec: DetailSpec,
  clipLimit: number | undefined,
): RenderBlock {
  const location: AnchorLocation = { entryIndex, part: spec.part, partIndex: spec.partIndex };
  return {
    prefix: BODY_INDENT,
    lines: buildBlockLinesFromText(spec.text, 0, location, spec.text, 0, clipLimit),
    singleRow: false,
  };
}

function generatedHintBlock(prefix: string, hidden: number): RenderBlock {
  return { prefix, lines: [generatedLine(truncationHint(hidden))], singleRow: false };
}

function renderedTextLinesToBlock(
  entryIndex: number,
  kind: TuiEntry["kind"],
  entryText: string,
  rendered: readonly RenderedLine[],
): RenderBlock {
  const location: AnchorLocation = { entryIndex, part: "text", partIndex: 0 };
  const lines: BlockLine[] = rendered.map((item) => {
    if (item.kind === "hint" || item.line === null) return generatedLine(item.text);
    return buildBlockLinesFromText(
      item.line.text,
      item.line.baseOffset,
      location,
      entryText,
      item.line.lineIndex,
      item.clipLimit,
    )[0]!;
  });
  return { prefix: textEntryPrefix(kind), lines, singleRow: false };
}

function sourceRenderedLines(lines: readonly SourceLineSpec[]): RenderedLine[] {
  return lines.map((line) => ({ kind: "source", line, clipLimit: undefined, text: line.text }));
}

function sourceRenderedDetails(specs: readonly DetailSpec[]): RenderedDetail[] {
  return specs.map((spec) => ({ kind: "source", spec, clipLimit: undefined, text: spec.text }));
}

function hintRenderedLine(hidden: number): RenderedLine {
  return { kind: "hint", line: null, clipLimit: undefined, text: truncationHint(hidden) };
}

// ---------------------------------------------------------------------------
// Entry preparation + truncation / slicing mirrors
// ---------------------------------------------------------------------------

function splitSourceLines(text: string): SourceLineSpec[] {
  const lines: SourceLineSpec[] = [];
  let offset = 0;
  const parts = text.split("\n");
  for (let index = 0; index < parts.length; index += 1) {
    const line = parts[index]!;
    lines.push({ text: line, lineIndex: index, baseOffset: offset });
    offset += line.length + 1;
  }
  return lines;
}

function prepareEntry(entry: TuiEntry, index: number, columns: number): PreparedEntry {
  if (entry.kind === "tool_call") {
    const detailSpecs: DetailSpec[] = (entry.details ?? []).map((text, partIndex) => ({
      text,
      part: "details",
      partIndex,
    }));
    const outputSpecs: DetailSpec[] = (entry.outputLines ?? []).map((text, partIndex) => ({
      text,
      part: "output",
      partIndex,
    }));
    return {
      index,
      entry,
      textLines: [],
      detailSpecs,
      outputSpecs,
      height: localEntryLineCount(entry, columns),
    };
  }
  const detailSpecs: DetailSpec[] = (entry.details ?? []).map((text, partIndex) => ({
    text,
    part: "details",
    partIndex,
  }));
  return {
    index,
    entry,
    textLines: splitSourceLines(entry.text),
    detailSpecs,
    outputSpecs: [],
    height: localEntryLineCount(entry, columns),
  };
}

function toolSummaryBlock(prepared: PreparedEntry, columns: number): RenderBlock {
  const summaryText = toolSummaryLineText(prepared.entry, columns);
  const location: AnchorLocation = { entryIndex: prepared.index, part: "summary", partIndex: 0 };
  return {
    prefix: "",
    lines: buildBlockLinesFromText(summaryText, 0, location, summaryText, 0, undefined),
    singleRow: true,
  };
}

function originalContent(prepared: PreparedEntry, columns: number): RenderBlock[] {
  if (prepared.entry.kind === "tool_call") {
    const blocks: RenderBlock[] = [toolSummaryBlock(prepared, columns)];
    if (prepared.entry.expanded === true) {
      for (const spec of prepared.detailSpecs) blocks.push(detailBlockFromText(prepared.index, spec, undefined));
      for (const spec of prepared.outputSpecs) blocks.push(detailBlockFromText(prepared.index, spec, undefined));
    }
    return blocks;
  }
  const blocks: RenderBlock[] = [
    renderedTextLinesToBlock(prepared.index, prepared.entry.kind, prepared.entry.text, sourceRenderedLines(prepared.textLines)),
  ];
  for (const spec of prepared.detailSpecs) blocks.push(detailBlockFromText(prepared.index, spec, undefined));
  return blocks;
}

/** Mirror of app.tsx's `truncateLines`, returning line metadata. */
function truncateLinesMapped(
  lines: readonly SourceLineSpec[],
  indent: string,
  columns: number,
  maxRows: number,
  tail: boolean,
): { readonly lines: RenderedLine[]; readonly hidden: number } {
  const budget = Math.max(0, Math.floor(maxRows));
  if (lines.length === 0) return { lines: [], hidden: 0 };
  let total = 0;
  for (const line of lines) total += wrappedLineCount(`${indent}${line.text}`, columns);
  if (total <= budget) return { lines: sourceRenderedLines(lines), hidden: 0 };

  const width = Math.max(1, Math.floor(columns));
  const indentCols = displayWidthOf(indent);
  const kept: RenderedLine[] = [];
  let used = 0;
  const take = (line: SourceLineSpec): boolean => {
    const cost = wrappedLineCount(`${indent}${line.text}`, columns);
    if (cost <= budget - used) {
      kept.push({ kind: "source", line, clipLimit: undefined, text: line.text });
      used += cost;
      return true;
    }
    const remaining = budget - used;
    if (remaining <= 0) return false;
    kept.push({
      kind: "source",
      line,
      clipLimit: Math.max(0, remaining * width - indentCols),
      text: line.text,
    });
    used = budget;
    return true;
  };

  if (tail) {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (!take(lines[index]!)) break;
    }
    kept.reverse();
  } else {
    for (let index = 0; index < lines.length; index += 1) {
      if (!take(lines[index]!)) break;
    }
  }
  return { lines: kept, hidden: lines.length - kept.length };
}

/** Mirror of app.tsx's `sliceLinesMiddle`, returning line metadata. */
function sliceLinesMiddleMapped(
  lines: readonly SourceLineSpec[],
  indent: string,
  columns: number,
  skipRows: number,
  keepRows: number,
): { readonly lines: RenderedLine[]; readonly hiddenHead: number; readonly hiddenTail: number } {
  const budget = Math.max(0, Math.floor(keepRows));
  const skip = Math.max(0, Math.floor(skipRows));
  const width = Math.max(1, Math.floor(columns));
  const indentCols = displayWidthOf(indent);
  const cost = (line: SourceLineSpec): number => wrappedLineCount(`${indent}${line.text}`, columns);

  let start = 0;
  let skipped = 0;
  while (start < lines.length && skipped + cost(lines[start]!) <= skip) {
    skipped += cost(lines[start]!);
    start += 1;
  }
  const hiddenHead = start;

  const kept: RenderedLine[] = [];
  let used = 0;
  let index = start;
  for (; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineCost = cost(line);
    if (lineCost <= budget - used) {
      kept.push({ kind: "source", line, clipLimit: undefined, text: line.text });
      used += lineCost;
    } else {
      const remaining = budget - used;
      if (remaining <= 0) break;
      kept.push({
        kind: "source",
        line,
        clipLimit: Math.max(0, remaining * width - indentCols),
        text: line.text,
      });
      used = budget;
      index += 1;
      break;
    }
  }
  const hiddenTail = lines.length - index;
  return { lines: kept, hiddenHead, hiddenTail };
}

/** Mirror of app.tsx's `truncateLines` for tool detail/output element arrays. */
function truncateDetailsMapped(
  specs: readonly DetailSpec[],
  columns: number,
  maxRows: number,
  tail: boolean,
): { readonly items: RenderedDetail[]; readonly hidden: number } {
  const budget = Math.max(0, Math.floor(maxRows));
  if (specs.length === 0) return { items: [], hidden: 0 };
  let total = 0;
  for (const spec of specs) total += wrappedLineCount(`${BODY_INDENT}${spec.text}`, columns);
  if (total <= budget) return { items: sourceRenderedDetails(specs), hidden: 0 };

  const width = Math.max(1, Math.floor(columns));
  const indentCols = displayWidthOf(BODY_INDENT);
  const kept: RenderedDetail[] = [];
  let used = 0;
  const take = (spec: DetailSpec): boolean => {
    const cost = wrappedLineCount(`${BODY_INDENT}${spec.text}`, columns);
    if (cost <= budget - used) {
      kept.push({ kind: "source", spec, clipLimit: undefined, text: spec.text });
      used += cost;
      return true;
    }
    const remaining = budget - used;
    if (remaining <= 0) return false;
    kept.push({
      kind: "source",
      spec,
      clipLimit: Math.max(0, remaining * width - indentCols),
      text: spec.text,
    });
    used = budget;
    return true;
  };

  if (tail) {
    for (let index = specs.length - 1; index >= 0; index -= 1) {
      if (!take(specs[index]!)) break;
    }
    kept.reverse();
  } else {
    for (let index = 0; index < specs.length; index += 1) {
      if (!take(specs[index]!)) break;
    }
  }
  return { items: kept, hidden: specs.length - kept.length };
}

function detailRowsOf(specs: readonly DetailSpec[], columns: number): number {
  let rows = 0;
  for (const spec of specs) rows += wrappedLineCount(`${BODY_INDENT}${spec.text}`, columns);
  return rows;
}

/** Mirror of `truncateTextEntry`. */
function truncateTextEntryContent(prepared: PreparedEntry, columns: number, budget: number): RenderBlock[] {
  const prefix = textEntryPrefix(prepared.entry.kind);
  const detailsRows = detailRowsOf(prepared.detailSpecs, columns);
  const keepDetails = detailsRows < budget;
  const textRows = keepDetails ? budget - detailsRows : budget;
  const contentRows = Math.max(0, textRows - 1);
  const truncated = truncateLinesMapped(prepared.textLines, prefix, columns, contentRows, true);
  const rendered: RenderedLine[] =
    truncated.hidden > 0 ? [hintRenderedLine(truncated.hidden), ...truncated.lines] : truncated.lines;
  const blocks: RenderBlock[] = [
    renderedTextLinesToBlock(prepared.index, prepared.entry.kind, prepared.entry.text, rendered),
  ];
  if (keepDetails) {
    for (const spec of prepared.detailSpecs) blocks.push(detailBlockFromText(prepared.index, spec, undefined));
  }
  return blocks;
}

/** Mirror of `sliceTextEntryWindow`. */
function sliceTextEntryWindowContent(
  prepared: PreparedEntry,
  columns: number,
  headHidden: number,
  visibleRows: number,
): RenderBlock[] {
  const prefix = textEntryPrefix(prepared.entry.kind);
  const contentRows = Math.max(0, Math.floor(visibleRows) - 1);
  let rendered: RenderedLine[];
  if (headHidden > 0) {
    const sliced = sliceLinesMiddleMapped(prepared.textLines, prefix, columns, headHidden + 1, contentRows);
    rendered = [hintRenderedLine(sliced.hiddenHead), ...sliced.lines];
  } else {
    const sliced = sliceLinesMiddleMapped(prepared.textLines, prefix, columns, 0, contentRows);
    rendered = [...sliced.lines, hintRenderedLine(sliced.hiddenTail)];
  }
  return [renderedTextLinesToBlock(prepared.index, prepared.entry.kind, prepared.entry.text, rendered)];
}

/** Mirror of `truncateExpandedTool`. */
function truncateExpandedToolContent(prepared: PreparedEntry, columns: number, budget: number): RenderBlock[] {
  const blocks: RenderBlock[] = [toolSummaryBlock(prepared, columns)];
  if (budget <= 1) return blocks;
  const bodyBudget = budget - 1;
  const detailsRows = detailRowsOf(prepared.detailSpecs, columns);
  const contentBudget = Math.max(0, bodyBudget - 1);
  if (detailsRows <= contentBudget) {
    const outBudget = contentBudget - detailsRows;
    const out = truncateDetailsMapped(prepared.outputSpecs, columns, outBudget, true);
    for (const spec of prepared.detailSpecs) blocks.push(detailBlockFromText(prepared.index, spec, undefined));
    if (out.hidden > 0) blocks.push(generatedHintBlock(BODY_INDENT, out.hidden));
    for (const item of out.items) {
      if (item.kind === "hint" || item.spec === null) continue;
      blocks.push(detailBlockFromText(prepared.index, item.spec, item.clipLimit));
    }
    return blocks;
  }
  const det = truncateDetailsMapped(prepared.detailSpecs, columns, contentBudget, false);
  for (const item of det.items) {
    if (item.kind === "hint" || item.spec === null) continue;
    blocks.push(detailBlockFromText(prepared.index, item.spec, item.clipLimit));
  }
  if (det.hidden > 0) blocks.push(generatedHintBlock(BODY_INDENT, det.hidden));
  return blocks;
}

/** Mirror of `truncateEntryToRows`. */
function truncateEntryToRowsContent(prepared: PreparedEntry, columns: number, maxRows: number): RenderBlock[] {
  const budget = Math.max(1, Math.floor(maxRows));
  if (prepared.height <= budget) return originalContent(prepared, columns);
  if (prepared.entry.kind === "tool_call") {
    if (prepared.entry.expanded === true) return truncateExpandedToolContent(prepared, columns, budget);
    return originalContent(prepared, columns);
  }
  return truncateTextEntryContent(prepared, columns, budget);
}

interface VisibleContent {
  readonly index: number;
  readonly blocks: readonly RenderBlock[];
}

/** Mirror of `windowTranscriptByLines`, keeping original entry indices. */
function buildVisibleContents(
  prepared: readonly PreparedEntry[],
  columns: number,
  maxRows: number | undefined,
  offsetLines: number,
): VisibleContent[] {
  if (prepared.length === 0) return [];
  if (maxRows === undefined) {
    return prepared.map((item) => ({ index: item.index, blocks: originalContent(item, columns) }));
  }
  const budget = Math.max(1, Math.floor(maxRows));
  let total = 0;
  for (const item of prepared) total += item.height;
  if (total <= budget) {
    return prepared.map((item) => ({ index: item.index, blocks: originalContent(item, columns) }));
  }
  const maxOffset = Math.max(0, total - budget);
  const offset = Math.max(0, Math.min(Math.floor(offsetLines), maxOffset));
  const windowBottom = total - offset;
  const windowTop = windowBottom - budget;

  const result: VisibleContent[] = [];
  let position = 0;
  for (const item of prepared) {
    const entryTop = position;
    const entryBottom = position + item.height;
    position = entryBottom;
    if (entryBottom <= windowTop || entryTop >= windowBottom) continue;

    const visibleTop = Math.max(entryTop, windowTop);
    const visibleBottom = Math.min(entryBottom, windowBottom);
    const visibleRows = visibleBottom - visibleTop;
    const headHidden = visibleTop - entryTop;
    const tailHidden = entryBottom - visibleBottom;

    if (headHidden === 0 && tailHidden === 0) {
      result.push({ index: item.index, blocks: originalContent(item, columns) });
    } else if (item.entry.kind === "tool_call" && item.entry.expanded === true) {
      result.push({ index: item.index, blocks: truncateEntryToRowsContent(item, columns, visibleRows) });
    } else if (tailHidden === 0) {
      result.push({ index: item.index, blocks: truncateEntryToRowsContent(item, columns, visibleRows) });
    } else {
      result.push({
        index: item.index,
        blocks: sliceTextEntryWindowContent(item, columns, headHidden, visibleRows),
      });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Glyph wrapping (mirror of app.tsx's wrappedRowsForLine, with cell mapping)
// ---------------------------------------------------------------------------

interface RawGlyph {
  readonly char: string;
  readonly width: number;
  readonly source: SourceSpan | null;
  readonly chunkId: number | null;
}

interface PlacedGlyph extends RawGlyph {
  readonly colStart: number;
}

function layoutGlyphs(glyphs: readonly RawGlyph[], width: number): PlacedGlyph[][] {
  const rows: PlacedGlyph[][] = [[]];
  let rowLength = 0;
  const words: RawGlyph[][] = [[]];
  const separators: RawGlyph[] = [];
  for (const glyph of glyphs) {
    if (glyph.char === " ") {
      separators.push(glyph);
      words.push([]);
    } else {
      words[words.length - 1]!.push(glyph);
    }
  }
  const place = (glyph: RawGlyph, col: number): void => {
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

function placeSingleRow(glyphs: readonly RawGlyph[]): PlacedGlyph[] {
  let col = 0;
  return glyphs.map((glyph) => {
    const placed: PlacedGlyph = { ...glyph, colStart: col };
    col += glyph.width;
    return placed;
  });
}

function renderContent(
  entryIndex: number,
  blocks: readonly RenderBlock[],
  columns: number,
  rows: InternalRow[],
  chunks: LayoutChunk[],
): void {
  for (const block of blocks) {
    const prefixGlyphs: RawGlyph[] = Array.from(block.prefix).map((char) => ({
      char,
      width: characterWidth(char),
      source: null,
      chunkId: null,
    }));
    for (let lineIndex = 0; lineIndex < block.lines.length; lineIndex += 1) {
      const line = block.lines[lineIndex]!;
      let chunk: LayoutChunk | null = null;
      let chunkId: number | null = null;
      if (line.sourceLine !== null) {
        const meta = line.sourceLine;
        let visibleStart: number | null = null;
        let visibleEnd: number | null = null;
        for (const cell of line.chars) {
          if (cell.source === null) continue;
          if (visibleStart === null || cell.source.offsetStart < visibleStart) visibleStart = cell.source.offsetStart;
          if (visibleEnd === null || cell.source.offsetEnd > visibleEnd) visibleEnd = cell.source.offsetEnd;
        }
        chunkId = chunks.length;
        chunk = {
          id: chunkId,
          entryIndex,
          part: meta.part,
          partIndex: meta.partIndex,
          partText: meta.sourceText,
          lineStart: meta.lineStart,
          visibleStart: visibleStart ?? meta.lineStart,
          visibleEnd: visibleEnd ?? meta.lineStart,
          rows: [],
        };
        chunks.push(chunk);
      }

      const glyphUnits: RawGlyph[] = [];
      if (lineIndex === 0) glyphUnits.push(...prefixGlyphs);
      for (const cell of line.chars) {
        glyphUnits.push({
          char: cell.char,
          width: cell.width,
          source: cell.source,
          chunkId: cell.source !== null ? chunkId : null,
        });
      }

      const rowsForLine = block.singleRow ? [placeSingleRow(glyphUnits)] : layoutGlyphs(glyphUnits, columns);
      let chunkRowAdded = false;
      for (const placements of rowsForLine) {
        const rowNumber = rows.length + 1;
        const internalGlyphs: InternalGlyph[] = placements.map((placement) => ({
          char: placement.char,
          width: placement.width,
          colStart: placement.colStart,
          source: placement.source,
          chunkId: placement.chunkId,
        }));
        rows.push({
          row: rowNumber,
          entryIndex,
          glyphs: internalGlyphs,
          fallbackAnchor: line.sourceLine === null
            ? null
            : {
                entryIndex,
                part: line.sourceLine.part,
                partIndex: line.sourceLine.partIndex,
                offset: line.sourceLine.lineStart,
              },
        });
        if (chunk !== null && internalGlyphs.some((glyph) => glyph.chunkId === chunkId)) {
          chunk.rows.push(rowNumber);
          chunkRowAdded = true;
        }
      }
      if (chunk !== null && !chunkRowAdded) {
        const firstRowOfLine = rows.length - rowsForLine.length + 1;
        if (firstRowOfLine >= 1) chunk.rows.push(firstRowOfLine);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Public layout + coordinate mapping API
// ---------------------------------------------------------------------------

/**
 * Builds the transcript layout for the visible viewport. Pass `maxRows` and
 * `offsetLines` to mirror `windowTranscriptByLines` (including truncation
 * notices and clipped lines); omit `maxRows` to lay out every entry unchanged.
 */
export function buildTranscriptLayout(
  entries: readonly TuiEntry[],
  options: TranscriptLayoutOptions,
): TranscriptLayout {
  const rawColumns = Number.isFinite(options.columns) ? options.columns : 1;
  const columns = Math.max(1, Math.floor(rawColumns));
  const prepared = entries.map((entry, index) => prepareEntry(entry, index, columns));
  const contents = buildVisibleContents(prepared, columns, options.maxRows, options.offsetLines ?? 0);

  const internalRows: InternalRow[] = [];
  const chunks: LayoutChunk[] = [];
  for (const content of contents) {
    renderContent(content.index, content.blocks, columns, internalRows, chunks);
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

function anchorStart(source: SourceSpan): SelectionAnchor {
  return {
    entryIndex: source.entryIndex,
    part: source.part,
    partIndex: source.partIndex,
    offset: source.offsetStart,
  };
}

function anchorEnd(source: SourceSpan): SelectionAnchor {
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
 * stop, and text hidden by truncation is skipped. Empty source lines yield a
 * single stop at their line start so movement can cross them.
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
 * stop (clamped). Chrome and truncated regions are skipped.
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
 * stop (clamped). Chrome and truncated regions are skipped.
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
 * and unselected chrome/truncated text follow the same rules as selectionText:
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
  source: SourceSpan,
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
