import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Box, Text, render, useApp, useInput, usePaste, useStdout } from "ink";

import { buildWelcomeLines } from "./banner.js";
import { formatUpdatedAt } from "./catalog.js";
import {
  defaultStatusLine,
  displayWidth,
  formatCompactionLine,
  formatContextLine,
  formatStatusItems,
  formatUsageBar,
  formatUsageLine,
  separatorWidth,
  truncateToColumns,
  usageBarTone,
} from "./status.js";
import type { TuiStatusItem } from "../application/config/schema.js";
import { toolStatusSymbol, toolVerb, type TuiEntry } from "./transcript.js";
import { stripImagePlaceholders, type TuiCommandPickerItem, type TuiSessionView } from "./session.js";
import {
  completeSlashCommand,
  formatSlashFooter,
  formatSlashRows,
  looksLikePath,
  maxSlashRows,
  moveSlashIndex,
  parseSlashInput,
  slashCommands,
  slashSourceTag,
  slashSuggestions,
  slashViewport,
  type SlashCommand,
} from "./slash-commands.js";
import { mcpPanelRow, mcpStatusTone } from "./mcp-panel.js";
import {
  applyMentionChoice,
  filterMentionFiles,
  formatMentionFooter,
  formatMentionRows,
  mentionTrigger,
  mentionViewport,
  moveMentionIndex,
  scanMentionFiles,
  type MentionFile,
} from "./mention.js";
import {
  composerBorderState,
  composerLines,
  composerSelectionFromDrag,
  composerSelectionLines,
  cursorGlyph,
  cursorLineIndex,
  deleteAfter,
  deleteBefore,
  deleteToLineEnd,
  deleteToLineStart,
  deleteWordBefore,
  extendSelectionLeft,
  extendSelectionRight,
  fromText,
  IDLE_COMPOSER_DRAG_SELECTION,
  insertText,
  moveLeft,
  moveLineEnd,
  moveLineStart,
  moveRight,
  moveVertical,
  moveWordLeft,
  moveWordRight,
  reduceComposerDragSelection,
  selectedComposerText,
  type ComposerDragSelectionState,
  type ComposerMouseOptions,
  type ComposerState,
} from "./composer.js";
import { createTheme, diffTone, runningFrame, type TuiTheme, type TuiTone } from "./theme.js";
import { linkify, wrapOsc8 } from "./linkify.js";
import {
  noopTuiRenderDiagnostics,
  startTuiRenderDiagnostics,
  type TuiRenderDiagnostics,
} from "./render-diagnostics.js";
import {
  MOUSE_BUTTON_LEFT,
  MOUSE_MOTION,
  MOUSE_REPORT_DISABLE,
  MOUSE_REPORT_ENABLE,
  MOUSE_WHEEL_DOWN,
  MOUSE_WHEEL_UP,
  parseMouseSequence,
  type TuiMouseEvent,
} from "./mouse.js";
import {
  buildTranscriptLayout,
  compareSelectionAnchors,
  IDLE_DRAG_SELECTION,
  IDLE_KEYBOARD_SELECTION,
  reduceDragSelection,
  reduceKeyboardSelection,
  screenToAnchor,
  selectionHighlightRows,
  selectionText,
  selectionTextFromAnchors,
  type DragSelectionState,
  type KeyboardSelectionState,
  type SelectionAnchor,
  type SelectionHighlightCell,
  type SelectionPoint,
  type SelectionRow,
  type TranscriptLayout,
} from "./selection.js";

/** Semantic tones map onto terminal colours Ink/chalk actually know. */
const toneColors: Readonly<Record<TuiTone, string | undefined>> = Object.freeze({
  accent: "cyan",
  muted: "gray",
  success: "green",
  warning: "yellow",
  danger: "red",
  plain: undefined,
});

function paint(theme: TuiTheme, tone: TuiTone): { readonly color?: string } {
  const color = toneColors[tone];
  return theme.color && color !== undefined ? { color } : {};
}

/**
 * Renders transcript text with each link highlighted (accent + underline) and
 * wrapped in an OSC 8 hyperlink via the linkify helper. Text without links is
 * returned as one plain string so its rendered bytes are unchanged.
 */
function renderLinkedText(text: string, theme: TuiTheme) {
  const segments = linkify(text);
  if (segments.length === 0) return "";
  if (segments.length === 1 && segments[0]!.kind === "text") return text;
  return segments.map((segment, index) =>
    segment.kind === "text"
      ? segment.text
      : (
        <Text key={index} {...paint(theme, "accent")} underline>
          {wrapOsc8(segment.url, segment.text)}
        </Text>
      ),
  );
}

/** Pastes larger than this are collapsed to a placeholder instead of rendering inline. */
const LARGE_PASTE_CHAR_THRESHOLD = 1000;

/**
 * Rows kept off the transcript budget as insurance against differences between
 * this estimate and Ink's own Yoga layout (border/padding accounting,
 * word-boundary wrapping, empty-composer placeholder wrapping). A diagnostic
 * run showed the estimate running 2+ rows low and Ink's fullscreen overflow
 * clear firing 103 times on a 59-row terminal, so the margin was raised from 1
 * to 4. The margin errs on hiding a few more entries rather than ever letting
 * a frame reach the terminal height; on small terminals this means fewer
 * visible transcript rows (an accepted tradeoff over the scrollbar flash and
 * fullscreen jump an overflow causes).
 */
const VIEWPORT_SAFETY_ROWS = 4;

/** Indent applied to a tool entry's diff details and output preview lines. */
const BODY_INDENT = "    ";

/**
 * Terminal row where the transcript viewport begins (1-based): the header and
 * its separator occupy rows 1-2. SGR mouse reports carry terminal coordinates,
 * so drag selection subtracts these chrome rows before mapping to the layout.
 */
const TRANSCRIPT_TOP_ROW = 3;

interface SelectionHighlightRange {
  readonly fromColumn: number;
  readonly toColumn: number;
}

/** Selected inclusive column range on one viewport row, or null when unselected. */
function selectionRangeForRow(
  selection: DragSelectionState,
  row: number,
  columns: number,
): SelectionHighlightRange | null {
  if (selection.phase === "idle" || selection.anchor === null || selection.current === null) return null;
  let start = selection.anchor;
  let end = selection.current;
  if (start.row > end.row || (start.row === end.row && start.col > end.col)) {
    const swap = start;
    start = end;
    end = swap;
  }
  if (row < start.row || row > end.row) return null;
  return {
    fromColumn: row === start.row ? start.col : 1,
    toColumn: row === end.row ? end.col : columns,
  };
}

interface SelectionRowSegment {
  readonly text: string;
  readonly selected: boolean;
}

/** Splits one layout row into contiguous inverse/normal segments for rendering. */
function selectionRowSegments(
  row: SelectionRow,
  range: SelectionHighlightRange | null,
): readonly SelectionRowSegment[] {
  if (range === null) {
    return row.cells.length === 0 ? [] : [{ text: row.cells.map((cell) => cell.char).join(""), selected: false }];
  }
  const segments: SelectionRowSegment[] = [];
  for (const cell of row.cells) {
    const cellEnd = cell.col + Math.max(1, cell.width) - 1;
    const selected = cellEnd >= range.fromColumn && cell.col <= range.toColumn;
    const last = segments[segments.length - 1];
    if (last !== undefined && last.selected === selected) {
      segments[segments.length - 1] = { text: last.text + cell.char, selected };
    } else {
      segments.push({ text: cell.char, selected });
    }
  }
  return segments;
}

/** Splits a highlight-row cell list (keyboard selection) into render segments. */
function highlightCellSegments(
  cells: readonly SelectionHighlightCell[],
): readonly SelectionRowSegment[] {
  const segments: SelectionRowSegment[] = [];
  for (const { cell, selected } of cells) {
    const last = segments[segments.length - 1];
    if (last !== undefined && last.selected === selected) {
      segments[segments.length - 1] = { text: last.text + cell.char, selected };
    } else {
      segments.push({ text: cell.char, selected });
    }
  }
  return segments;
}

interface RenderSelectionRow {
  readonly key: string;
  readonly entryIndex: number | null;
  readonly segments: readonly SelectionRowSegment[];
}

/** Composer terminal geometry captured each frame for mouse coordinate mapping. */
interface ComposerMouseGeometry {
  /** 1-based terminal row of the composer box's top border. */
  readonly boxTopRow: number;
  readonly contentWidth: number;
  readonly rowCount: number;
  readonly options: ComposerMouseOptions;
}

/** A cleared composer; shared so every reset lands on the same shape. */
const EMPTY_COMPOSER: ComposerState = Object.freeze({ text: "", cursor: 0 });

/** Placeholder inserted into the composer when a paste is too large to render inline. */
function pastedPlaceholder(length: number): string {
  return `[Pasted Content ${length} chars]`;
}

/** Expands collapsed large-paste placeholders back to their full text, in paste order. */
function expandPendingPastes(text: string, pastes: readonly string[]): string {
  let expanded = text;
  for (const paste of pastes) {
    expanded = expanded.replace(pastedPlaceholder(paste.length), paste);
  }
  return expanded;
}

/** Distinct 1-based numbers of `[Image #N]` placeholders present in composer text. */
function imagePlaceholderNumbers(text: string): number[] {
  const numbers: number[] = [];
  for (const match of text.matchAll(/\[Image #(\d+)\]/gu)) {
    const number = Number.parseInt(match[1]!, 10);
    if (Number.isInteger(number) && number > 0 && !numbers.includes(number)) numbers.push(number);
  }
  return numbers;
}

/** Rewrites placeholder numbers after attachments were removed and renumbered. */
function renumberImagePlaceholders(text: string, renumber: ReadonlyMap<number, number>): string {
  if (renumber.size === 0) return text;
  return text.replace(/\[Image #(\d+)\]/gu, (match, digits: string) => {
    const next = renumber.get(Number.parseInt(digits, 10));
    return next === undefined ? match : `[Image #${next}]`;
  });
}

/** Structural port so render tests do not need a real AgentClient. */
export interface TuiSessionPort {
  view(): TuiSessionView;
  submit(text: string): Promise<void> | void;
  interrupt(): Promise<void> | void;
  approve(): void;
  deny(): void;
  openPicker(): Promise<void> | void;
  movePicker(delta: number): boolean | void;
  closePicker(): void;
  confirmPicker(): Promise<boolean> | Promise<void> | void;
  /** Model switching is optional so read-only render fakes stay small. */
  openModelPicker?(): boolean | void;
  moveModelPicker?(delta: number): boolean | void;
  closeModelPicker?(): void;
  confirmModelPicker?(): boolean | void;
  applyModelCommand?(text: string): boolean;
  /** Shows a one-line notice; optional so read-only render fakes stay small. */
  notify?(message: string): void;
  /** Toggles the runtime approval bypass (Shift+Tab); optional so read-only render fakes stay small. */
  toggleBypass?(): boolean | void;
  /** Built-in plus custom commands for completion; absent means the built-ins only. */
  slashCommands?(): readonly SlashCommand[];
  /** Rescans the custom command directories; cheap when nothing changed. */
  refreshCommands?(): void;
  openHelp?(): void;
  closeHelp?(): void;
  /** Read-only `/mcp` panel; optional so read-only render fakes stay small. */
  openMcpPanel?(): void;
  closeMcpPanel?(): void;
  /** `/mcp login <name>`; optional so read-only render fakes stay small. */
  loginMcp?(server: string): void | Promise<void>;
  /** `/skill` picker; optional so read-only render fakes stay small. */
  openSkillPicker?(): boolean | void;
  moveSkillPicker?(delta: number): boolean | void;
  closeSkillPicker?(): void;
  /** Returns the confirmed skill name so the composer can fill the `$name` sigil. */
  confirmSkillPicker?(): string | null | void;
  /** `/commands` picker; optional so read-only render fakes stay small. */
  openCommandPicker?(): boolean | void;
  moveCommandPicker?(delta: number): boolean | void;
  closeCommandPicker?(): void;
  /** Returns the confirmed command name so the composer can fill `/<name> `. */
  confirmCommandPicker?(): string | null | void;
  /** Read-only `/rule` panel; optional so read-only render fakes stay small. */
  openRulePanel?(): void;
  closeRulePanel?(): void;
  /** `/permissions` picker over the approval layer; optional so read-only render fakes stay small. */
  openPermissionsPicker?(): boolean | void;
  movePermissionsPicker?(delta: number): boolean | void;
  closePermissionsPicker?(): void;
  confirmPermissionsPicker?(): boolean | void;
  /** Browse mode; optional so read-only render fakes stay small. */
  toggleToolFocus?(): boolean | void;
  moveToolFocus?(delta: number): boolean | void;
  toggleFocusedTool?(): boolean | void;
  closeToolFocus?(): void;
  /** Browse-mode copy/link actions; optional so read-only render fakes stay small. */
  copyFocusedEntry?(): boolean | Promise<boolean> | void;
  copyConversation?(): boolean | Promise<boolean> | void;
  openFocusedEntryLink?(): boolean | Promise<boolean> | void;
  copyFocusedEntryLink?(): boolean | Promise<boolean> | void;
  /** Scrolls the transcript viewport up (positive) or down (negative) by rows. */
  scrollTranscript?(delta: number): void;
  /** Jumps back to the newest entry; used by Ctrl+End and the jump-to-bottom hint. */
  jumpToBottom?(): void;
  /** Handles `/scroll-speed [n]`; optional so read-only render fakes stay small. */
  applyScrollSpeed?(text: string): boolean;
  /** Handles `/update`; optional so read-only render fakes stay small. */
  runUpdate?(): void | Promise<void>;
  /** `sent`: expanded and submitted; `rejected`: refused with a notice; `unknown`: not a custom command. */
  runCommand?(text: string): "sent" | "rejected" | "unknown";
  /** Project root scanned by the `@` mention picker; absent falls back to process.cwd(). */
  mentionRoot?(): string;
  /** Optional so read-only render fakes do not need attachments. */
  attachImages?(paths: readonly string[]): boolean | void;
  detachImages?(): void;
  /** Reads an image off the OS clipboard; resolves to the inserted placeholder on success. */
  pasteImage?(): Promise<string | null | void> | string | null | void;
  /** Reconciles clipboard images with live placeholders; optional so read-only fakes stay small. */
  syncImagePlaceholders?(active: readonly number[]): ReadonlyMap<number, number> | void;
  /**
   * Attaches pasted text that is only image file paths; returns true when it
   * consumed the paste (attached or showed a notice) instead of inserting text.
   */
  pasteImagePaths?(text: string): boolean | void;
  /** Copies selected transcript text to the clipboard; optional so read-only render fakes stay small. */
  copyText?(text: string): Promise<unknown> | void;
  /** Input history browsing; optional so read-only render fakes stay small. */
  inputHistoryEntries?(): readonly string[];
  historyPrevious?(draft: string): string | null;
  historyNext?(): string | null;
  resetHistoryNavigation?(): void;
  close(): Promise<void> | void;
  onChange(listener: () => void): () => void;
}

/** What the startup card needs that the session view does not carry. */
export interface TuiWelcome {
  readonly version: string;
  readonly directory: string;
  readonly provider: string;
  /** True when prompts and workspace content leave the machine for a model. */
  readonly networkModel: boolean;
}

export interface TuiAppProps {
  readonly session: TuiSessionPort;
  /** Startup card shown while the transcript is empty; absent keeps the one-line header. */
  readonly welcome?: TuiWelcome;
  readonly onExit: (code: number) => void;
  readonly onReady?: () => void;
  /** Fixed width for deterministic renders; defaults to the live terminal. */
  readonly columns?: number;
  /** Ordered footer items; the default keeps the historical two-item line. */
  readonly statusLine?: readonly TuiStatusItem[];
  /** Injectable clock for the cursor blink; tests pass a fixed clock. */
  readonly now?: () => number;
  /** Opt-in rendering diagnostics (NEXORA_TUI_DEBUG=1); absent means no-op. */
  readonly diagnostics?: TuiRenderDiagnostics;
}

const entryPrefixes: Readonly<Record<Exclude<TuiEntry["kind"], "tool_call">, string>> = {
  user: "> ",
  agent: "  ",
  reasoning: "~ ",
};

/** Semantic tone for a tool status symbol; carries meaning even without colour. */
function toolStatusTone(status: TuiEntry["status"]): TuiTone {
  switch (status) {
    case "ok": return "success";
    case "error": return "danger";
    case "cancelled":
    case "denied":
    case "uncertain":
    case "unknown_tool": return "warning";
    default: return "accent";
  }
}

/** Number of body lines a folded tool entry hides (diff details + output preview). */
function toolFoldedLineCount(entry: TuiEntry): number {
  return (entry.details?.length ?? 0) + (entry.outputLines?.length ?? 0);
}

/** True when a tool entry has a body to unfold. */
function toolIsFoldable(entry: TuiEntry): boolean {
  return toolFoldedLineCount(entry) > 0;
}

/**
 * One-line suffix for a tool summary: the disclosure indicator plus, while
 * folded, a count of the hidden body lines. Empty when there is nothing to fold.
 */
function toolSummarySuffix(entry: TuiEntry): string {
  if (!toolIsFoldable(entry)) return "";
  if (entry.expanded === true) return "▾";
  const hidden = toolFoldedLineCount(entry);
  return `▸ … ${hidden} line${hidden === 1 ? "" : "s"}`;
}

/**
 * Splits a tool summary line into its render segments, trimming the summary to
 * the width left after the prefix, suffix and fixed parts. `reserved` is the
 * width already committed to the focus prefix and the disclosure suffix.
 */
function toolSummaryLine(entry: TuiEntry, columns: number, reserved: number): { readonly symbol: string; readonly verb: string; readonly summary: string } {
  const symbol = toolStatusSymbol(entry.status);
  const verb = toolVerb(entry.status, entry.command === true);
  const raw = entry.summary ?? "";
  if (raw.length === 0) return { symbol, verb, summary: "" };
  const budget = Math.max(0, columns - reserved - displayWidth(symbol) - 1 - displayWidth(verb) - 1 - displayWidth(entry.title) - 1);
  return { symbol, verb, summary: truncateToColumns(raw, budget) };
}

/**
 * Display rows `text` occupies after wrapping at `columns`.
 *
 * Mirrors Ink's actual layout (Yoga + `wrap-ansi`): text word-wraps at spaces
 * and an over-wide word is hard-broken grapheme by grapheme. The previous
 * `Math.ceil(displayWidth / columns)` lower bound ignored both word-boundary
 * waste and wide-glyph wrap-around, so a frame could render 2+ rows taller than
 * estimated and trip Ink's fullscreen clear.
 */
export function wrappedLineCount(text: string, columns: number): number {
  const width = Math.max(1, Math.floor(columns));
  let rows = 0;
  for (const line of text.split("\n")) {
    rows += wrappedRowsForLine(line, width);
  }
  return rows;
}

/** Rows one hard line occupies after word wrapping at `width`. */
function wrappedRowsForLine(line: string, width: number): number {
  let rows = 1;
  let rowLength = 0;
  const words = line.split(" ");
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const wordWidth = displayWidth(word);
    if (index > 0) {
      // The separating space always counts (wrap-ansi runs with trim:false) and
      // wraps to a fresh row once the current row is already full.
      if (rowLength >= width) {
        rows += 1;
        rowLength = 0;
      }
      rowLength += 1;
    }
    if (wordWidth > width) {
      // An over-wide word hard-breaks; lay its graphemes out greedily so a wide
      // glyph that cannot fit the tail wraps instead of overflowing the row.
      for (const grapheme of word) {
        const glyphWidth = displayWidth(grapheme);
        if (glyphWidth <= 0) continue;
        if (rowLength > 0 && rowLength + glyphWidth > width) {
          rows += 1;
          rowLength = 0;
        }
        rowLength += glyphWidth;
      }
    } else if (wordWidth > 0 && rowLength > 0 && rowLength + wordWidth > width) {
      // A word that fits its own row but not the current one wraps whole.
      rows += 1;
      rowLength = wordWidth;
    } else {
      rowLength += wordWidth;
    }
  }
  return rows;
}

/**
 * Estimated display rows one transcript entry occupies in the frame. Tool
 * entries are a single (truncated) summary row while folded; expanded tools add
 * their diff details and output preview. Text entries count the prefix line plus
 * any attached detail rows, wrapping at the terminal width.
 */
export function entryLineCount(entry: TuiEntry, columns: number): number {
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

/**
 * One-line truncation notice rendered when a single entry is taller than its
 * row budget. It says how many source lines were dropped (above, for tail-kept
 * content; below, for head-kept content).
 */
function truncationHint(hidden: number): string {
  return `… ${hidden} line${hidden === 1 ? "" : "s"} hidden`;
}

/** Rows one indented tool body line (diff detail or output preview) occupies. */
function bodyLineRows(line: string, columns: number): number {
  return wrappedLineCount(`${BODY_INDENT}${line}`, columns);
}

/**
 * Keeps the newest (`tail` true) or oldest (`tail` false) source lines so the
 * wrapped row count — each line prefixed by `indent` — fits within `maxRows`.
 * A single over-wide line is clipped to the remaining rows (with a trailing
 * `…`). Returns the kept lines and the number of source lines dropped.
 */
function truncateLines(
  lines: readonly string[],
  indent: string,
  columns: number,
  maxRows: number,
  tail: boolean,
): { readonly lines: readonly string[]; readonly hidden: number } {
  const budget = Math.max(0, Math.floor(maxRows));
  if (lines.length === 0) return { lines, hidden: 0 };
  let total = 0;
  for (const line of lines) total += wrappedLineCount(`${indent}${line}`, columns);
  if (total <= budget) return { lines, hidden: 0 };

  const width = Math.max(1, Math.floor(columns));
  const indentCols = displayWidth(indent);
  const kept: string[] = [];
  let used = 0;
  const take = (line: string): boolean => {
    const cost = wrappedLineCount(`${indent}${line}`, columns);
    if (cost <= budget - used) {
      kept.push(line);
      used += cost;
      return true;
    }
    const remaining = budget - used;
    if (remaining <= 0) return false;
    kept.push(truncateToColumns(line, Math.max(0, remaining * width - indentCols)));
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

/**
 * Truncates a text entry (user/agent/reasoning) so its rendered rows fit
 * within `budget`, keeping the newest (tail) content. The one-line truncation
 * notice is folded into the text as its first hard line when lines are dropped.
 */
function truncateTextEntry(entry: TuiEntry, columns: number, budget: number): TuiEntry {
  // Only non-tool entries reach here; the caller narrows on `kind === "tool_call"`.
  const prefix = entryPrefixes[entry.kind as Exclude<TuiEntry["kind"], "tool_call">];
  const details = entry.details ?? [];
  let detailsRows = 0;
  for (const detail of details) detailsRows += bodyLineRows(detail, columns);
  // Details (image placeholders) are only kept when the text still gets a row.
  const keepDetails = detailsRows < budget;
  const textRows = keepDetails ? budget - detailsRows : budget;
  const contentRows = Math.max(0, textRows - 1); // reserve one row for the notice
  const truncated = truncateLines(entry.text.split("\n"), prefix, columns, contentRows, true);
  const text = truncated.hidden > 0
    ? [truncationHint(truncated.hidden), ...truncated.lines].join("\n")
    : truncated.lines.join("\n");
  return { ...entry, text, ...(keepDetails ? { details } : { details: [] }) };
}

/**
 * Truncates an expanded tool's body (diff details + output preview) so the
 * entry fits within `budget`. The summary row is always kept; diff details
 * keep their head and the output preview keeps its tail (the newest lines).
 */
function truncateExpandedTool(entry: TuiEntry, columns: number, budget: number): TuiEntry {
  if (budget <= 1) return { ...entry, details: [], outputLines: [] };
  const details = entry.details ?? [];
  const outputLines = entry.outputLines ?? [];
  const bodyBudget = budget - 1;
  const detailsRows = details.reduce((sum, detail) => sum + bodyLineRows(detail, columns), 0);
  const contentBudget = Math.max(0, bodyBudget - 1); // reserve one row for the notice
  if (detailsRows <= contentBudget) {
    const outBudget = contentBudget - detailsRows;
    const out = truncateLines(outputLines, BODY_INDENT, columns, outBudget, true);
    const keptOutput = out.hidden > 0 ? [truncationHint(out.hidden), ...out.lines] : out.lines;
    return { ...entry, details, outputLines: keptOutput };
  }
  const det = truncateLines(details, BODY_INDENT, columns, contentBudget, false);
  const keptDetails = det.hidden > 0 ? [...det.lines, truncationHint(det.hidden)] : det.lines;
  return { ...entry, details: keptDetails, outputLines: [] };
}

/**
 * Returns `entry` unchanged when it already fits within `maxRows` display
 * rows, otherwise a copy truncated so `entryLineCount` never exceeds `maxRows`
 * (clamped to at least one visible row). This is the per-entry counterpart to
 * the entry-count virtualization: windowing decides *which* entries to show,
 * this decides *how much* of a single entry to show.
 */
export function truncateEntryToRows(entry: TuiEntry, columns: number, maxRows: number): TuiEntry {
  const budget = Math.max(1, Math.floor(maxRows));
  if (entryLineCount(entry, columns) <= budget) return entry;
  if (entry.kind === "tool_call") {
    return entry.expanded === true
      ? truncateExpandedTool(entry, columns, budget)
      : entry; // a folded tool is one summary row and already fits
  }
  return truncateTextEntry(entry, columns, budget);
}

/**
 * Slices a text entry to the `visibleRows`-row window [visibleTop, visibleBottom),
 * where `headHidden` rows of the entry are above the window and `tailHidden`
 * below it. Exactly one truncation notice is rendered — above the content when
 * the head is cut (`headHidden > 0`), below it when only the tail is cut — so
 * the notice budget stays a constant one row across the whole scroll through a
 * single tall entry. A variable budget (one notice at the top, then two in the
 * middle) made the "… N lines hidden" line appear and disappear as the window
 * re-anchored, shifting every content row by an extra line on each transition.
 */
function sliceTextEntryWindow(
  entry: TuiEntry,
  columns: number,
  headHidden: number,
  tailHidden: number,
  visibleRows: number,
): TuiEntry {
  const prefix = entryPrefixes[entry.kind as Exclude<TuiEntry["kind"], "tool_call">];
  const contentRows = Math.max(0, Math.floor(visibleRows) - 1); // one notice row
  if (headHidden > 0) {
    // Cut at the top: skip the hidden head plus the notice slot, keep the newest
    // rows of the window (the entry's tail survives when the window is bottom-anchored).
    const sliced = sliceLinesMiddle(entry.text.split("\n"), prefix, columns, headHidden + 1, contentRows);
    return { ...entry, text: [truncationHint(sliced.hiddenHead), ...sliced.lines].join("\n"), details: [] };
  }
  // Cut at the bottom only: keep the oldest rows of the window, notice below.
  const sliced = sliceLinesMiddle(entry.text.split("\n"), prefix, columns, 0, contentRows);
  return { ...entry, text: [...sliced.lines, truncationHint(sliced.hiddenTail)].join("\n"), details: [] };
}

/**
 * Slices a list of source lines (each rendered prefixed by `indent`) to the
 * wrapped rows `[skipRows, skipRows + keepRows)`. Whole source lines are kept
 * and the boundary line is clipped, mirroring `truncateLines` but allowing a
 * non-zero head offset, so a single over-tall entry can be scrolled through.
 */
function sliceLinesMiddle(
  lines: readonly string[],
  indent: string,
  columns: number,
  skipRows: number,
  keepRows: number,
): { readonly lines: readonly string[]; readonly hiddenHead: number; readonly hiddenTail: number } {
  const budget = Math.max(0, Math.floor(keepRows));
  const skip = Math.max(0, Math.floor(skipRows));
  const width = Math.max(1, Math.floor(columns));
  const indentCols = displayWidth(indent);
  const cost = (line: string): number => wrappedLineCount(`${indent}${line}`, columns);

  let start = 0;
  let skipped = 0;
  while (start < lines.length && skipped + cost(lines[start]!) <= skip) {
    skipped += cost(lines[start]!);
    start += 1;
  }
  const hiddenHead = start;

  const kept: string[] = [];
  let used = 0;
  let index = start;
  for (; index < lines.length; index += 1) {
    const c = cost(lines[index]!);
    if (c <= budget - used) {
      kept.push(lines[index]!);
      used += c;
    } else {
      const remaining = budget - used;
      if (remaining <= 0) break;
      kept.push(truncateToColumns(lines[index]!, Math.max(0, remaining * width - indentCols)));
      used = budget;
      index += 1;
      break;
    }
  }
  const hiddenTail = lines.length - index;
  return { lines: kept, hiddenHead, hiddenTail };
}

/**
 * The transcript entries to render for a viewport of `maxRows` display rows,
 * scrolled up from the newest entry by `offsetLines` rows (0 = follow the
 * newest). The offset is row-granular: a window can cut into the middle of a
 * tall entry, truncating that entry from the top (newest lines kept) or the
 * bottom (oldest lines kept) as needed, so one long output scrolls smoothly
 * instead of jumping by whole entries.
 *
 * The newest visible content is always kept, even when the row budget is
 * exhausted or non-positive, so a full chrome never clears the transcript.
 * Returns the input array unchanged when everything fits so React keeps the
 * same reference across frames.
 */
export function windowTranscriptByLines(
  entries: readonly TuiEntry[],
  maxRows: number,
  columns: number,
  offsetLines: number,
): readonly TuiEntry[] {
  const count = entries.length;
  if (count === 0) return [];
  const budget = Math.max(1, Math.floor(maxRows));

  const heights = entries.map((entry) => entryLineCount(entry, columns));
  const totalLines = heights.reduce((sum, height) => sum + height, 0);
  if (totalLines <= budget) return entries;
  const maxOffset = Math.max(0, totalLines - budget);
  const offset = Math.max(0, Math.min(Math.floor(offsetLines), maxOffset));

  // `offset` counts rows scrolled up from the bottom: 0 shows the newest rows
  // (window bottom aligned to the newest line), the maximum shows the oldest.
  const windowBottom = totalLines - offset; // exclusive, rows from the oldest line
  const windowTop = windowBottom - budget; // inclusive

  const result: TuiEntry[] = [];
  let position = 0;
  for (let index = 0; index < count; index += 1) {
    const entry = entries[index]!;
    const height = heights[index]!;
    const entryTop = position;
    const entryBottom = position + height;
    position = entryBottom;
    if (entryBottom <= windowTop || entryTop >= windowBottom) continue;

    const visibleTop = Math.max(entryTop, windowTop);
    const visibleBottom = Math.min(entryBottom, windowBottom);
    const visibleRows = visibleBottom - visibleTop;
    const headHidden = visibleTop - entryTop; // oldest rows of the entry hidden above
    const tailHidden = entryBottom - visibleBottom; // newest rows hidden below

    if (headHidden === 0 && tailHidden === 0) {
      result.push(entry);
    } else if (entry.kind === "tool_call" && entry.expanded === true) {
      // An expanded tool keeps its summary row and truncates its body; tools
      // are bounded to a handful of rows so the newest-kept approximation is
      // visually indistinguishable from a precise slice.
      result.push(truncateEntryToRows(entry, columns, visibleRows));
    } else if (tailHidden === 0) {
      // Cut at the top: keep the entry's newest lines (and any detail rows).
      result.push(truncateEntryToRows(entry, columns, visibleRows));
    } else {
      // The entry extends below the window (head cut or mid-entry): slice it
      // with a single notice so the notice budget never changes while scrolling.
      result.push(sliceTextEntryWindow(entry, columns, headHidden, tailHidden, visibleRows));
    }
  }
  return result;
}

/**
 * The transcript entries from `startIndex` (inclusive) onward that fit within
 * `maxRows` display rows, dropping the tail that does not fit. Browse mode
 * anchors the focused entry at the top of the viewport, so navigation never
 * points at an off-screen entry while the frame still stays within budget.
 */
export function windowEntriesFrom(
  entries: readonly TuiEntry[],
  startIndex: number,
  maxRows: number,
  columns: number,
): readonly TuiEntry[] {
  const count = entries.length;
  if (count === 0 || startIndex < 0 || startIndex >= count) return [];
  let used = 0;
  let end = startIndex;
  for (let index = startIndex; index < count; index += 1) {
    const cost = entryLineCount(entries[index]!, columns);
    if (used + cost > maxRows) break;
    used += cost;
    end = index + 1;
  }
  if (end === startIndex) {
    // Keep at least the anchored entry, truncated to fit the budget.
    return [truncateEntryToRows(entries[startIndex]!, columns, maxRows)];
  }
  return entries.slice(startIndex, end);
}

/** Placeholder hint shown in an empty composer. */
function composerPlaceholder(running: boolean): string {
  return running ? "working…" : "Ask nexora to do anything…";
}

/**
 * Display rows the composer's content occupies, mirroring the JSX: the first
 * line carries the `> ` prompt and an empty composer shows the cursor glyph plus
 * the placeholder hint. The border (2 rows) is added by the caller; here we only
 * count content wrapped at the inner width (columns minus the 2 border columns
 * and the 2 `paddingX` columns).
 */
function composerContentRows(
  composer: ComposerState,
  cursorGlyph: string,
  columns: number,
  modalOpen: boolean,
  running: boolean,
): number {
  const contentWidth = Math.max(1, columns - 4);
  const lines = composer.text.length === 0
    ? [`> ${cursorGlyph}${modalOpen ? "" : ` ${composerPlaceholder(running)}`}`]
    : composerLines(composer, cursorGlyph).map((line, index) => (index === 0 ? `> ${line}` : line));
  return lines.reduce((sum, line) => sum + wrappedLineCount(line, contentWidth), 0);
}

/** Rows occupied by the `/commands` picker panel; mirrors the JSX below. */
function commandPickerRowCount(picker: NonNullable<TuiSessionView["commandPicker"]>): number {
  if (picker.items.length === 0) return 4; // title + 2 empty-state lines + hint
  const { start, end } = slashViewport(picker.items.length, picker.index, maxSlashRows);
  return 2 + (end - start) + (picker.items.length > maxSlashRows ? 1 : 0);
}

function formatCommandPickerRow(item: TuiCommandPickerItem, selected: boolean, columns: number): string {
  const label = `/${item.name}${item.argumentHint === undefined ? "" : ` ${item.argumentHint}`}`;
  return truncateToColumns(
    `${selected ? ">" : " "} ${label}  ${slashSourceTag(item.source)}  ${item.description}`,
    columns,
  );
}

/**
 * Estimated fixed chrome rows: header, separator(s), any open modal, the
 * composer, slash suggestions, attachments and the status footer. This is the
 * same estimate the viewport budget subtracts before windowing the transcript,
 * factored out so the render diagnostics can report it without duplicating the
 * accounting (and without changing what the budget subtracts).
 */
function chromeRowCount(
  view: TuiSessionView,
  composer: ComposerState,
  composerCursorGlyph: string,
  modalOpen: boolean,
  suggestions: readonly SlashCommand[],
  slashIndex: number,
  columns: number,
  usageBar: string | null,
  usageLine: string | null,
  compactionLine: string | null,
  mentionChromeRows: number,
): number {
  let chromeRows = 2; // header + separator
  if (view.notice !== null) chromeRows += 1;
  chromeRows += 1; // separator below the transcript / notice
  if (view.approval !== null) chromeRows += view.approval.target === null ? 2 : 3;
  else if (view.modelPicker !== null) chromeRows += view.modelPicker.items.length + 2;
  else if (view.skillPicker !== null) chromeRows += 2 + Math.max(1, view.skillPicker.items.length);
  else if (view.commandPicker !== null) chromeRows += commandPickerRowCount(view.commandPicker);
  else if (view.help !== null) chromeRows += view.help.length + 1;
  else if (view.mcpPanel !== null) chromeRows += 2 + Math.max(1, view.mcpPanel.length);
  else if (view.rulePanel !== null) chromeRows += 2 + Math.max(1, view.rulePanel.length);
  else if (view.permissionsPicker !== null) chromeRows += 2 + Math.max(1, view.permissionsPicker.items.length);
  else if (view.picker !== null) chromeRows += view.picker.items.length + 2;
  // Composer: a bordered box (2 rows) plus its wrapped content.
  chromeRows += 2 + composerContentRows(composer, composerCursorGlyph, columns, modalOpen, view.running);
  if (suggestions.length > 0) {
    chromeRows += formatSlashRows(suggestions, slashIndex, columns).length;
    if (formatSlashFooter(suggestions.length, slashIndex, columns) !== null) chromeRows += 1;
  }
  chromeRows += mentionChromeRows;
  if (view.attachments.length > 0) chromeRows += 1;
  if (view.bypass) chromeRows += 1; // persistent bypass warning line
  chromeRows += 3; // status line, status details, context line
  if (usageBar !== null) chromeRows += 1;
  if (usageLine !== null) chromeRows += 1;
  if (compactionLine !== null) chromeRows += 1;
  return chromeRows;
}

export function TuiApp({ session, onExit, onReady, columns: fixedColumns, statusLine, welcome, now = Date.now, diagnostics = noopTuiRenderDiagnostics }: TuiAppProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [view, setView] = useState<TuiSessionView>(() => session.view());
  const [composer, setComposerState] = useState<ComposerState>({ text: "", cursor: 0 });
  // The ref is the synchronous source of truth for rapid SGR mouse events;
  // React state drives the highlight repaint.
  const composerRef = useRef<ComposerState>(composer);
  const setComposer = (next: ComposerState | ((state: ComposerState) => ComposerState)): void => {
    const updated = typeof next === "function" ? next(composerRef.current) : next;
    if (updated === composerRef.current) return;
    composerRef.current = updated;
    setComposerState(updated);
  };
  const composerText = composer.text;
  // Full text of pastes collapsed to a placeholder in the composer; expanded
  // back into the message only at submit time.
  const [pendingPastes, setPendingPastes] = useState<readonly string[]>([]);
  const [terminalColumns, setTerminalColumns] = useState(() => resolveColumns(stdout?.columns));
  const theme = useMemo(() => createTheme(), []);
  // Frames are counted rather than timed: the spinner advances when the surface
  // repaints for real, so an idle TUI never wakes up just to animate.
  const frame = useRef(0);
  frame.current += 1;
  // Half-screen page size in rows: a PgUp/PgDn page is half the visible rows.
  // Kept in a ref so the key handler can size its page without re-reading rows.
  const visiblePageRef = useRef(1);
  // Maximum scrollable rows this frame (total rows - viewport budget), so wheel
  // and PgUp can clamp without recomputing line heights in the key handler.
  const maxScrollRef = useRef(0);
  // Mouse drag selection lives in viewport coordinates (1-based row/col inside
  // the transcript layout). The ref is the source of truth for rapid SGR events;
  // state triggers the inverse highlight repaint.
  const dragSelectionRef = useRef<DragSelectionState>(IDLE_DRAG_SELECTION);
  const [dragSelection, setDragSelection] = useState<DragSelectionState>(IDLE_DRAG_SELECTION);
  // Browse-mode keyboard selection cursor (grapheme movement / Shift extension).
  const keyboardSelectionRef = useRef<KeyboardSelectionState>(IDLE_KEYBOARD_SELECTION);
  const [keyboardSelection, setKeyboardSelection] = useState<KeyboardSelectionState>(IDLE_KEYBOARD_SELECTION);
  // Composer mouse drag gesture and terminal geometry for coordinate mapping.
  const composerDragRef = useRef<ComposerDragSelectionState>(IDLE_COMPOSER_DRAG_SELECTION);
  const composerGeometryRef = useRef<ComposerMouseGeometry>({
    boxTopRow: 1,
    contentWidth: 1,
    rowCount: 1,
    options: { columns: 1, cursorGlyphWidth: 1, prefixWidth: 2 },
  });
  // Layout for the visible transcript, shared by drag mapping and highlight rendering.
  const transcriptLayoutRef = useRef<TranscriptLayout | null>(null);
  // Browse mode lays out every entry so keyboard selection can cross entries;
  // rendering filters its rows to the visible browse window.
  const browseLayoutRef = useRef<TranscriptLayout | null>(null);
  // The cursor blink is the one thing that is time-driven: a low-frequency clock
  // re-renders an idle composer so the glyph keeps toggling. Colour off needs no
  // clock (steady block), and the spinner above stays frame-driven.
  const [, blink] = useReducer((tick: number) => tick + 1, 0);
  const picker = view.picker;
  // Highlight and Esc-dismissal belong to one composer text; any edit resets both.
  const [slashState, setSlashState] = useState<{ readonly text: string; readonly index: number; readonly dismissed: boolean }>(
    { text: "", index: 0, dismissed: false },
  );
  const overlayOpen = view.modelPicker !== null || picker !== null || view.approval !== null || view.help !== null || view.mcpPanel !== null || view.skillPicker !== null || view.commandPicker !== null || view.rulePanel !== null || view.permissionsPicker !== null;
  const modalOpen = overlayOpen || view.toolFocus.active;

  // Keep the blink alive while the composer owns the keyboard: a modal hides the
  // glyph, and colour off means a steady block, so only repaint for a coloured
  // idle composer.
  useEffect(() => {
    if (!theme.color || modalOpen) return;
    const id = setInterval(blink, 200);
    return () => clearInterval(id);
  }, [theme.color, modalOpen, blink]);

  const slashCurrent = slashState.text === composerText ? slashState : { text: composerText, index: 0, dismissed: false };
  const suggestions = modalOpen || slashCurrent.dismissed
    ? []
    : slashSuggestions(composerText, session.slashCommands?.() ?? slashCommands);
  const slashIndex = Math.min(slashCurrent.index, Math.max(0, suggestions.length - 1));
  // `@` mention picker. It shares the composer with slash candidates (slash
  // wins when the draft starts with `/`) and is dismissed per composer draft.
  const [mentionState, setMentionState] = useState<{ readonly key: string; readonly index: number }>(
    { key: "", index: 0 },
  );
  const [mentionDismissedKey, setMentionDismissedKey] = useState("");
  const mentionKeyBase = `${composer.text}\u0000${composer.cursor}`;
  const activeTrigger = modalOpen || suggestions.length > 0 ? null : mentionTrigger(composer.text, composer.cursor);
  const mentionActive = activeTrigger !== null && mentionDismissedKey !== mentionKeyBase;
  const mentionRoot = session.mentionRoot?.() ?? process.cwd();
  const mentionFiles = useMemo(
    () => (mentionActive ? scanMentionFiles(mentionRoot) : []),
    [mentionActive, mentionRoot],
  );
  const mentionItems = useMemo(
    () => (mentionActive && activeTrigger !== null ? filterMentionFiles(mentionFiles, activeTrigger.query) : []),
    [mentionActive, mentionFiles, activeTrigger?.query],
  );
  const mentionIndex = mentionState.key === mentionKeyBase
    ? Math.min(mentionState.index, Math.max(0, mentionItems.length - 1))
    : 0;
  const selectMentionItem = (item: MentionFile): void => {
    if (activeTrigger === null) return;
    setComposer(applyMentionChoice(composer, activeTrigger, item));
    if (item.isImage) session.attachImages?.([item.absolutePath]);
  };

  useEffect(() => session.onChange(() => setView(session.view())), [session]);

  // Keep clipboard attachments in step with the composer's `[Image #N]` text:
  // deleting a placeholder drops its image, and surviving placeholders are
  // renumbered to match the renumbered attachments.
  useEffect(() => {
    const renumber = session.syncImagePlaceholders?.(imagePlaceholderNumbers(composer.text));
    if (renumber === undefined || renumber.size === 0) return;
    const text = renumberImagePlaceholders(composer.text, renumber);
    if (text !== composer.text) setComposer({ ...composer, text });
  }, [composer, session]);

  // A new `/` is the moment the list is wanted; picking up files added since the
  // last look costs one rate-limited directory scan.
  useEffect(() => {
    if (composerText === "/") session.refreshCommands?.();
  }, [composerText, session]);

  useEffect(() => {
    if (fixedColumns !== undefined || !stdout?.on) return;
    const onResize = () => {
      setTerminalColumns(resolveColumns(stdout.columns));
      diagnostics.resize(stdout.columns, stdout.rows);
    };
    stdout.on("resize", onResize);
    return () => {
      stdout.off?.("resize", onResize);
    };
  }, [stdout, fixedColumns, diagnostics]);

  const columns = fixedColumns ?? terminalColumns;
  const mentionChromeRows = mentionActive
    ? (mentionItems.length === 0 ? 1 : formatMentionRows(mentionItems, mentionIndex, columns).length) + 1
    : 0;
  const separator = "─".repeat(separatorWidth(columns));
  const showWelcome = welcome !== undefined && view.entries.length === 0 && view.notice === null;
  const welcomeLines = showWelcome
    ? buildWelcomeLines({
        version: welcome.version,
        model: view.model.id,
        provider: welcome.provider,
        directory: welcome.directory,
        thread: view.threadId,
        networkModel: welcome.networkModel,
        columns: Math.max(1, Math.min(columns, 76) - 4),
        ...(stdout?.rows === undefined ? {} : { rows: stdout.rows }),
      })
    : null;
  const contextLine = formatContextLine(view.usage, columns);
  const usageLine = formatUsageLine(view.usage, columns);
  const compactionLine = formatCompactionLine(view.usage, columns);

  // Pasted text keeps its full multi-line structure (newlines normalised to
  // `\n`); only large pastes are folded to a placeholder until submit.
  const appendPaste = (raw: string): void => {
    if (view.toolFocus.active) return;
    const text = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    // Pasted image file paths become attachments without inserting the path
    // text; ordinary prose (and anything with a non-path line) stays text.
    if (!modalOpen && session.pasteImagePaths?.(text) === true) return;
    if (text.length > LARGE_PASTE_CHAR_THRESHOLD) {
      setPendingPastes((pastes) => [...pastes, text]);
      setComposer((state) => insertText(state, pastedPlaceholder(text.length)));
    } else {
      setComposer((state) => insertText(state, text));
    }
  };

  const resetKeyboardSelection = (): void => {
    if (keyboardSelectionRef.current === IDLE_KEYBOARD_SELECTION) return;
    keyboardSelectionRef.current = IDLE_KEYBOARD_SELECTION;
    setKeyboardSelection(IDLE_KEYBOARD_SELECTION);
  };

  const clearTranscriptSelection = (): void => {
    if (dragSelectionRef.current.phase !== "idle") {
      dragSelectionRef.current = IDLE_DRAG_SELECTION;
      setDragSelection(IDLE_DRAG_SELECTION);
    }
    resetKeyboardSelection();
  };

  const clearComposerSelection = (): void => {
    const state = composerRef.current;
    if (state.selection === undefined) return;
    setComposer({ text: state.text, cursor: state.cursor });
  };

  const applyComposerDragSelection = (dragState: ComposerDragSelectionState): void => {
    const state = composerRef.current;
    const selection = composerSelectionFromDrag(state, dragState, composerGeometryRef.current.options);
    if (selection === null) {
      if (state.selection === undefined) return;
      setComposer({ text: state.text, cursor: state.cursor });
      return;
    }
    setComposer({ ...state, selection });
  };

  // Right-click copies whichever selection is active (only one can be active
  // at a time) and leaves its highlight in place; the session reports the
  // clipboard outcome through its existing notice line.
  const copyActiveSelection = (): void => {
    const composerSelected = selectedComposerText(composerRef.current);
    if (composerSelected.length > 0) {
      void session.copyText?.(composerSelected);
      return;
    }
    const keyboard = keyboardSelectionRef.current;
    const keyboardLayout = view.toolFocus.active ? browseLayoutRef.current : null;
    if (keyboard.anchor !== null && keyboard.focus !== null && keyboardLayout !== null) {
      const text = selectionTextFromAnchors(keyboardLayout, keyboard.anchor, keyboard.focus);
      if (text.length > 0) {
        void session.copyText?.(text);
        return;
      }
    }
    const drag = dragSelectionRef.current;
    if (drag.phase === "idle" || drag.anchor === null || drag.current === null) return;
    const dragLayout = transcriptLayoutRef.current;
    if (dragLayout === null) return;
    const text = selectionText(dragLayout, drag.anchor, drag.current);
    if (text.length > 0) void session.copyText?.(text);
  };

  // Paste a clipboard image and insert its `[Image #N]` placeholder at the
  // composer cursor once the clipboard read succeeds. A rejected paste leaves
  // both the composer text and the attachment set untouched.
  const pasteImageAtCursor = (): void => {
    const result = session.pasteImage?.();
    const insert = (placeholder: string | null | void): void => {
      if (typeof placeholder !== "string" || placeholder.length === 0) return;
      setComposer((state) => insertText(state, placeholder));
    };
    if (typeof result === "string" || result === null || result === undefined) {
      insert(result);
      return;
    }
    void Promise.resolve(result).then(insert);
  };

  // Wheel / touchpad scroll the transcript history; the release half of a wheel
  // report carries no action. Left-button press/motion/release drives drag
  // selection in the transcript or composer (highlight only — copying happens
  // on right-click), and a right-button press copies the active selection.
  const handleMouseEvent = (event: TuiMouseEvent): void => {
    const speed = view.scrollSpeed;
    if (event.kind === "press" && event.button === MOUSE_WHEEL_UP) {
      if (view.scrollOffset < maxScrollRef.current) {
        session.scrollTranscript?.(Math.min(speed, maxScrollRef.current - view.scrollOffset));
      }
      return;
    }
    if (event.kind === "press" && event.button === MOUSE_WHEEL_DOWN) {
      session.scrollTranscript?.(-speed);
      return;
    }
    // SGR button low bits: 0 left, 1 middle, 2 right. A right press (no motion,
    // no wheel) copies the active selection; overlays ignore it, while browse
    // mode still allows copying its keyboard selection.
    const isRightPress =
      event.kind === "press"
      && (event.button & 64) === 0
      && (event.button & MOUSE_MOTION) === 0
      && (event.button & 3) === 2;
    if (isRightPress) {
      if (overlayOpen) return;
      copyActiveSelection();
      return;
    }
    if (event.button >= 64) return;
    const motion = (event.button & MOUSE_MOTION) !== 0;
    const isLeft = (event.button & 64) === 0 && (event.button & 3) === MOUSE_BUTTON_LEFT;
    if (!isLeft) return;

    // An in-progress composer drag owns motion and release even when the
    // pointer leaves the composer content area (points are clamped by core).
    const composerDrag = composerDragRef.current;
    if (composerDrag.phase === "dragging" && (motion || event.kind === "release")) {
      const geometry = composerGeometryRef.current;
      const point = { row: event.y - geometry.boxTopRow, col: event.x - 2 };
      const next = reduceComposerDragSelection(composerDrag, { ...event, x: point.col, y: point.row });
      if (next === composerDrag) return;
      composerDragRef.current = next;
      applyComposerDragSelection(next);
      return;
    }

    // Modal dialogs, keyboard browsing, and a running Turn disable new drags so
    // they cannot race the streaming transcript.
    if (modalOpen || view.running) return;

    if (event.kind === "press" && !motion) {
      const geometry = composerGeometryRef.current;
      const composerPoint = { row: event.y - geometry.boxTopRow, col: event.x - 2 };
      const inComposerContent =
        composerPoint.row >= 1
        && composerPoint.row <= geometry.rowCount
        && composerPoint.col >= 1
        && composerPoint.col <= geometry.contentWidth;
      if (inComposerContent) {
        // Starting a composer selection clears any transcript selection.
        clearTranscriptSelection();
        const next = reduceComposerDragSelection(IDLE_COMPOSER_DRAG_SELECTION, {
          ...event,
          x: composerPoint.col,
          y: composerPoint.row,
        });
        composerDragRef.current = next;
        applyComposerDragSelection(next);
        return;
      }
      // A press outside the composer content area clears a composer selection;
      // transcript clicks then start/clear the transcript highlight below.
      clearComposerSelection();
    }

    const layout = transcriptLayoutRef.current;
    if (layout === null) return;
    const point: SelectionPoint = {
      row: event.y - TRANSCRIPT_TOP_ROW + 1,
      col: event.x,
    };
    if (event.kind === "press" && !motion) {
      resetKeyboardSelection();
      // A new press must land inside the transcript viewport (and on a row that
      // maps to source text) to start a selection; clicks on chrome or the
      // scrollbar only clear any previous highlight.
      const inViewport =
        point.row >= 1
        && point.row <= layout.rows.length
        && point.col >= 1
        && point.col <= layout.columns
        && screenToAnchor(layout, point) !== null;
      if (!inViewport) {
        if (dragSelectionRef.current.phase !== "idle") {
          dragSelectionRef.current = IDLE_DRAG_SELECTION;
          setDragSelection(IDLE_DRAG_SELECTION);
        }
        return;
      }
    }
    const viewportEvent: TuiMouseEvent = { ...event, x: point.col, y: point.row };
    const next = reduceDragSelection(dragSelectionRef.current, viewportEvent);
    if (next === dragSelectionRef.current) return;
    dragSelectionRef.current = next;
    setDragSelection(next);
    if (next.phase !== "done" || next.anchor === null || next.current === null) return;
    if (selectionText(layout, next.anchor, next.current).length === 0) {
      // Empty selections leave no highlight; copying happens on right-click.
      dragSelectionRef.current = IDLE_DRAG_SELECTION;
      setDragSelection(IDLE_DRAG_SELECTION);
    }
  };

  useInput((input, key) => {
    // SGR mouse reports arrive through useInput as `[<b;x;yM`/`m` (Ink strips
    // the leading ESC). Handle them before any keyboard branch so a wheel event
    // never leaks into the composer as text.
    const mouse = parseMouseSequence(input);
    if (mouse !== null) {
      handleMouseEvent(mouse);
      return;
    }
    if (key.ctrl && input === "c") {
      if (view.running) {
        void session.interrupt();
      } else {
        onExit(130);
        exit();
      }
      return;
    }
    // Browse mode owns the keyboard: movement, disclosure, copy/link actions,
    // text selection (Left/Right caret, Shift+Left/Right extend) and exit keys
    // are handled (Ctrl+C above still interrupts/exits).
    if (view.toolFocus.active) {
      if (key.ctrl && (input === "g" || input === "G" || input === "\u0007")) {
        resetKeyboardSelection();
        session.toggleToolFocus?.();
      } else if (key.leftArrow || key.rightArrow) {
        const layout = browseLayoutRef.current;
        if (layout !== null) {
          const focusIndex = view.toolFocus.id === null
            ? -1
            : view.entries.findIndex((entry) => entry.id === view.toolFocus.id);
          const before = keyboardSelectionRef.current;
          const next = reduceKeyboardSelection(before, {
            direction: key.leftArrow ? "left" : "right",
            extend: key.shift,
            entryIndex: focusIndex === -1 ? null : focusIndex,
          }, layout);
          if (next !== before) {
            keyboardSelectionRef.current = next;
            setKeyboardSelection(next);
            if (
              next.anchor !== null
              && next.focus !== null
              && compareSelectionAnchors(next.anchor, next.focus) !== 0
            ) {
              // Starting a transcript selection clears any composer selection.
              clearComposerSelection();
            }
          }
        }
      } else if (input === "j" || key.downArrow) {
        resetKeyboardSelection();
        session.moveToolFocus?.(1);
      } else if (input === "k" || key.upArrow) {
        resetKeyboardSelection();
        session.moveToolFocus?.(-1);
      } else if (input === "Y" || (key.shift && input === "y")) {
        void session.copyConversation?.();
      } else if (input === "y") {
        void session.copyFocusedEntry?.();
      } else if (input === "o") {
        void session.openFocusedEntryLink?.();
      } else if (input === "c") {
        void session.copyFocusedEntryLink?.();
      } else if (key.return || input.includes("\r")) {
        resetKeyboardSelection();
        session.toggleFocusedTool?.();
      } else if (key.escape) {
        // Esc clears any active selection and exits browse mode.
        clearTranscriptSelection();
        session.closeToolFocus?.();
      }
      return;
    }
    if (view.modelPicker) {
      if (input === "j" || key.downArrow) session.moveModelPicker?.(1);
      else if (input === "k" || key.upArrow) session.moveModelPicker?.(-1);
      else if (key.return || input.includes("\r")) session.confirmModelPicker?.();
      else if (key.escape) session.closeModelPicker?.();
      return;
    }
    if (view.help !== null) {
      if (key.escape || key.return || input.includes("\r") || input === "q") session.closeHelp?.();
      return;
    }
    if (view.mcpPanel !== null) {
      // Read-only: only Esc closes, nothing here is selectable.
      if (key.escape) session.closeMcpPanel?.();
      return;
    }
    if (view.rulePanel !== null) {
      // Read-only: only Esc closes, nothing here is selectable.
      if (key.escape) session.closeRulePanel?.();
      return;
    }
    if (view.skillPicker) {
      if (input === "j" || key.downArrow) session.moveSkillPicker?.(1);
      else if (input === "k" || key.upArrow) session.moveSkillPicker?.(-1);
      else if (key.return || input.includes("\r")) {
        const name = session.confirmSkillPicker?.();
        if (name) setComposer(fromText(`$${name} `));
      }
      else if (key.escape) session.closeSkillPicker?.();
      return;
    }
    if (view.commandPicker) {
      if (input === "j" || key.downArrow) session.moveCommandPicker?.(1);
      else if (input === "k" || key.upArrow) session.moveCommandPicker?.(-1);
      else if (key.return || input.includes("\r")) {
        const name = session.confirmCommandPicker?.();
        if (name) setComposer(fromText(`/${name} `));
      }
      else if (key.escape) session.closeCommandPicker?.();
      return;
    }
    if (view.permissionsPicker) {
      if (input === "j" || key.downArrow) session.movePermissionsPicker?.(1);
      else if (input === "k" || key.upArrow) session.movePermissionsPicker?.(-1);
      else if (key.return || input.includes("\r")) session.confirmPermissionsPicker?.();
      else if (key.escape) session.closePermissionsPicker?.();
      return;
    }
    if (picker) {
      if (input === "j" || key.downArrow) session.movePicker(1);
      else if (input === "k" || key.upArrow) session.movePicker(-1);
      else if (key.return || input.includes("\r")) void session.confirmPicker();
      else if (key.escape) session.closePicker();
      return;
    }
    if (view.approval) {
      if (input === "y" || input === "Y") session.approve();
      else if (input === "n" || input === "N" || key.escape) session.deny();
      return;
    }
    if (key.ctrl && (input === "g" || input === "G" || input === "\u0007")) {
      resetKeyboardSelection();
      clearComposerSelection();
      session.toggleToolFocus?.();
      return;
    }
    if (key.ctrl && (input === "r" || input === "R" || input === "\u0012")) {
      void session.openPicker();
      return;
    }
    // Ctrl+V attaches a clipboard image while the composer owns the keyboard.
    // Text paste stays on Ink's bracketed-paste channel (usePaste), and no
    // overlay (modals/pickers/approval/tool focus return above) or slash
    // candidate list may be open when the chord fires.
    if (key.ctrl && (input === "v" || input === "V" || input === "\u0016")) {
      if (suggestions.length === 0 && !mentionActive) pasteImageAtCursor();
      return;
    }
    if (key.tab && key.shift) {
      session.toggleBypass?.();
      return;
    }
    if (mentionActive) {
      if (key.downArrow || key.upArrow) {
        if (mentionItems.length > 0) {
          setMentionState({
            key: mentionKeyBase,
            index: moveMentionIndex(mentionIndex, key.downArrow ? 1 : -1, mentionItems.length),
          });
        }
        return;
      }
      if (key.escape) {
        setMentionDismissedKey(mentionKeyBase);
        return;
      }
      if (key.tab && !key.shift) {
        const item = mentionItems[mentionIndex];
        if (item !== undefined) selectMentionItem(item);
        return;
      }
      if (key.return && !key.shift) {
        const item = mentionItems[mentionIndex];
        if (item !== undefined) selectMentionItem(item);
        return;
      }
    }
    const selectedCommand = suggestions[slashIndex];
    if (selectedCommand !== undefined) {
      if (key.downArrow || key.upArrow) {
        setSlashState({ text: composerText, index: moveSlashIndex(slashIndex, key.downArrow ? 1 : -1, suggestions.length), dismissed: false });
        return;
      }
      if (key.escape) {
        setSlashState({ text: composerText, index: slashIndex, dismissed: true });
        return;
      }
      if (key.tab && !key.shift) {
        setComposer(fromText(completeSlashCommand(selectedCommand)));
        return;
      }
    }
    // Shift+Enter (kitty keyboard protocol) and Ctrl+J insert a newline rather
    // than submitting, matching the industry composer convention.
    if ((key.shift && key.return) || input === "\n") {
      setComposer((state) => insertText(state, "\n"));
      return;
    }
    if (key.return || input.includes("\r") || input.includes("\n")) {
      // While scrolled up, Enter on an empty composer jumps back to the newest
      // entry instead of submitting, matching the jump-to-bottom hint below.
      if (key.return && composerText.length === 0 && view.attachments.length === 0 && view.scrollOffset > 0) {
        session.jumpToBottom?.();
        return;
      }
      // A raw (non-bracketed) chunk containing a linefeed is a multi-line
      // paste; keep every line instead of truncating to the first. Bracketed
      // pastes are handled by usePaste and never reach this branch.
      if (!key.return && input.includes("\n")) {
        appendPaste(input);
        return;
      }
      // A paste can arrive as one chunk that ends with a newline.
      const head = input.split(/[\r\n]/, 1)[0] ?? "";
      // A half-typed command is completed, never submitted as a prompt; a
      // command typed in full falls through and runs.
      if (selectedCommand !== undefined && head === "" && composerText !== selectedCommand.name) {
        setComposer(fromText(completeSlashCommand(selectedCommand)));
        return;
      }
      // `head` is the text of a chunk that ended with a newline; it is inserted
      // at the cursor like any other input before the whole line is submitted.
      const fullComposer = insertText(composer, head);
      const expandedText = expandPendingPastes(fullComposer.text.trim(), pendingPastes);
      // Placeholders are composer-only; the model receives clean text while the
      // attached images travel alongside the Turn.
      const text = stripImagePlaceholders(expandedText, view.attachments);
      // A rejected command keeps what was typed, including a pasted chunk that
      // arrived together with its Enter.
      const keepInput = (message: string): void => {
        if (head.length > 0) setComposer(fullComposer);
        session.notify?.(message);
      };
      // Slash commands are dispatched on their exact first word before
      // submission, so a mistyped command never reaches the model as a prompt.
      const slash = parseSlashInput(text);
      if (slash !== null) {
        if (slash.name === "/model" || slash.name === "/provider") {
          if (session.applyModelCommand?.(text) === true) setComposer(EMPTY_COMPOSER);
          else keepInput("Model switching is unavailable");
          return;
        }
        if (slash.name === "/scroll-speed") {
          if (session.applyScrollSpeed?.(text) === true) setComposer(EMPTY_COMPOSER);
          else keepInput("Scroll speed is unavailable");
          return;
        }
        if (slash.name === "/detach") {
          // Live `[Image #N]` placeholders are not arguments, so `/detach
          // [Image #1]` clears both the composer text and every attachment.
          if (stripImagePlaceholders(slash.rest, view.attachments).length > 0) {
            keepInput("Usage: /detach");
            return;
          }
          setComposer(EMPTY_COMPOSER);
          session.detachImages?.();
          return;
        }
        if (slash.name === "/paste-image") {
          if (slash.rest.length > 0) {
            keepInput("Usage: /paste-image");
            return;
          }
          setComposer(EMPTY_COMPOSER);
          pasteImageAtCursor();
          return;
        }
        if (slash.name === "/attach" || slash.name === "/image") {
          if (slash.rest.length === 0) {
            keepInput(`Usage: ${slash.name} <path>`);
            return;
          }
          setComposer(EMPTY_COMPOSER);
          session.attachImages?.([slash.rest]);
          return;
        }
        if (slash.name === "/help") {
          if (slash.rest.length > 0) {
            keepInput("Usage: /help");
            return;
          }
          setComposer(EMPTY_COMPOSER);
          session.openHelp?.();
          return;
        }
        if (slash.name === "/mcp") {
          const words = slash.rest.trim().split(/\s+/u).filter((word) => word.length > 0);
          if (words.length === 0) {
            setComposer(EMPTY_COMPOSER);
            session.openMcpPanel?.();
            return;
          }
          if (words[0] === "login" && words.length === 2) {
            setComposer(EMPTY_COMPOSER);
            void session.loginMcp?.(words[1]!);
            return;
          }
          keepInput("Usage: /mcp [login <name>]");
          return;
        }
        if (slash.name === "/skill") {
          if (slash.rest.length > 0) {
            keepInput("Usage: /skill");
            return;
          }
          setComposer(EMPTY_COMPOSER);
          session.openSkillPicker?.();
          return;
        }
        if (slash.name === "/commands") {
          if (slash.rest.length > 0) {
            keepInput("Usage: /commands");
            return;
          }
          setComposer(EMPTY_COMPOSER);
          session.openCommandPicker?.();
          return;
        }
        if (slash.name === "/rule") {
          if (slash.rest.length > 0) {
            keepInput("Usage: /rule");
            return;
          }
          setComposer(EMPTY_COMPOSER);
          session.openRulePanel?.();
          return;
        }
        if (slash.name === "/permissions") {
          if (slash.rest.length > 0) {
            keepInput("Usage: /permissions");
            return;
          }
          setComposer(EMPTY_COMPOSER);
          session.openPermissionsPicker?.();
          return;
        }
        if (slash.name === "/update") {
          if (slash.rest.length > 0) {
            keepInput("Usage: /update");
            return;
          }
          setComposer(EMPTY_COMPOSER);
          void session.runUpdate?.();
          return;
        }
        // A custom command expands into an ordinary user message. When it can
        // not run the input stays so it can be corrected; nothing is sent.
        const outcome = session.runCommand?.(text) ?? "unknown";
        if (outcome === "sent") {
          setComposer(EMPTY_COMPOSER);
          return;
        }
        if (outcome === "rejected") {
          if (head.length > 0) setComposer(fullComposer);
          return;
        }
        // Not ours: a path stays a prompt, anything else is a typo. The input
        // is kept so it can be corrected, and nothing is sent.
        if (!looksLikePath(slash.name)) {
          keepInput(`Unknown command ${slash.name.slice(0, 40)}`);
          return;
        }
      }
      // An image-only Turn is valid; empty text without attachments is not.
      if ((text.length === 0 && view.attachments.length === 0) || view.running) return;
      setComposer(EMPTY_COMPOSER);
      setPendingPastes([]);
      session.resetHistoryNavigation?.();
      void session.submit(text);
      return;
    }
    if (key.backspace) {
      setComposer((state) => deleteBefore(state));
      return;
    }
    // Cursor movement and editing. Arrow keys only move the cursor here; while
    // slash candidates are open the up/down branch above owns them instead.
    // Shift+Left/Right extends the composer selection and clears any transcript
    // selection (only one selection is active at a time).
    if (key.shift && key.leftArrow) {
      clearTranscriptSelection();
      setComposer((state) => extendSelectionLeft(state));
      return;
    }
    if (key.shift && key.rightArrow) {
      clearTranscriptSelection();
      setComposer((state) => extendSelectionRight(state));
      return;
    }
    if (key.leftArrow) { setComposer((state) => moveLeft(state)); return; }
    if (key.rightArrow) { setComposer((state) => moveRight(state)); return; }
    if (key.upArrow) {
      // In a multi-line draft Up moves the cursor first; only on the first line
      // does it recall the previous history entry.
      if (cursorLineIndex(composer.text, composer.cursor) > 0) {
        setComposer((state) => moveVertical(state, -1));
        return;
      }
      const recalled = session.historyPrevious?.(composer.text) ?? null;
      if (recalled !== null) {
        setComposer(fromText(recalled));
        return;
      }
      setComposer((state) => moveVertical(state, -1));
      return;
    }
    if (key.downArrow) {
      // Down moves the cursor until the last line; there it advances through
      // newer history entries, restoring the saved draft past the newest one.
      const lastLineIndex = composer.text.split("\n").length - 1;
      if (cursorLineIndex(composer.text, composer.cursor) < lastLineIndex) {
        setComposer((state) => moveVertical(state, 1));
        return;
      }
      const recalled = session.historyNext?.() ?? null;
      if (recalled !== null) {
        setComposer(fromText(recalled));
        return;
      }
      setComposer((state) => moveVertical(state, 1));
      return;
    }
    // Ctrl+Home jumps to the oldest line, Ctrl+End to the newest. Plain Home/End
    // (handled below) keep moving the composer cursor; Ctrl+A/E stay line start/end.
    if (key.ctrl && key.home) {
      const delta = maxScrollRef.current - view.scrollOffset;
      if (delta > 0) session.scrollTranscript?.(delta);
      return;
    }
    if (key.ctrl && key.end) {
      session.jumpToBottom?.();
      return;
    }
    if (key.home) { setComposer((state) => moveLineStart(state)); return; }
    if (key.end) { setComposer((state) => moveLineEnd(state)); return; }
    if (key.delete) { setComposer((state) => deleteAfter(state)); return; }
    // PgUp/PgDn page the transcript history without touching the composer. Arrow
    // keys already move the composer cursor and slash-candidate list, so page
    // keys stay clear of those and of browse mode (which owns the keyboard above).
    if (key.pageUp) {
      // Half-screen page: scroll up by the visible rows / 2, clamped so the
      // offset stays within [0, maxScrollRef.current].
      if (view.scrollOffset < maxScrollRef.current) {
        session.scrollTranscript?.(Math.min(visiblePageRef.current, maxScrollRef.current - view.scrollOffset));
      }
      return;
    }
    if (key.pageDown) {
      session.scrollTranscript?.(-visiblePageRef.current);
      return;
    }
    // Readline/emacs chords: Ctrl+A/E line start/end, Ctrl+K/U/W kill to line
    // end / line start / previous word.
    if (key.ctrl && (input === "a" || input === "A" || input === "\u0001")) { setComposer((state) => moveLineStart(state)); return; }
    if (key.ctrl && (input === "e" || input === "E" || input === "\u0005")) { setComposer((state) => moveLineEnd(state)); return; }
    if (key.ctrl && (input === "k" || input === "K" || input === "\u000b")) { setComposer((state) => deleteToLineEnd(state)); return; }
    if (key.ctrl && (input === "u" || input === "U" || input === "\u0015")) { setComposer((state) => deleteToLineStart(state)); return; }
    if (key.ctrl && (input === "w" || input === "W" || input === "\u0017")) { setComposer((state) => deleteWordBefore(state)); return; }
    // Word movement via Alt/Meta (Ink reports the Alt key as `meta`); Alt+B/F
    // move by word, Alt+Backspace deletes the previous word like Ctrl+W.
    if (key.meta && (input === "b" || input === "B")) { setComposer((state) => moveWordLeft(state)); return; }
    if (key.meta && (input === "f" || input === "F")) { setComposer((state) => moveWordRight(state)); return; }
    if (key.meta && key.backspace) { setComposer((state) => deleteWordBefore(state)); return; }
    // Any other Ctrl/Meta/Escape chord is not an edit and is swallowed.
    if (key.ctrl || key.meta || key.escape) return;
    if (input.length > 0) {
      setComposer((state) => insertText(state, input));
    }
  });

  // Bracketed paste arrives on its own channel, decoupled from Enter, so a
  // pasted multi-line block is preserved verbatim instead of being submitted.
  usePaste((text) => {
    appendPaste(text);
  });

  // This effect follows useInput's setup, so startup can safely hand off SIGINT ownership.
  useEffect(() => { onReady?.(); }, [onReady]);

  const usageBar = formatUsageBar(view.usage);
  // Modal states own the footer; otherwise the configured items come first and
  // the key hints follow, so discoverability does not depend on the order.
  const modalStatus = view.help !== null
    ? "help · Enter or Esc closes"
    : view.mcpPanel !== null
    ? "mcp · Esc closes"
    : view.rulePanel !== null
    ? "rules · Esc closes"
    : view.permissionsPicker !== null
    ? "permissions · Enter selects"
    : view.skillPicker !== null
    ? "skill · Enter inserts"
    : view.commandPicker !== null
    ? "commands · Enter inserts"
    : view.modelPicker !== null
    ? "model picker · Enter switches the next Turn"
    : picker !== null
      ? "resume picker · Enter selects"
      : view.approval !== null
        ? "! approval pending · y/n"
        : view.toolFocus.active
          ? "browse · j/k · Enter fold · y copy · Y all · o open · c link · Esc"
          : null;
  const statusItems = formatStatusItems(statusLine ?? defaultStatusLine, {
    running: view.running,
    frame: frame.current,
    model: view.model,
    status: view.status,
    durabilityTier: view.durabilityTier,
    projection: view.projection,
    threadId: view.threadId,
    usage: view.usage,
  });
  const updateAvailable = view.updateAvailable ?? null;
  const updateHint = updateAvailable === null
    ? null
    : `New version ${updateAvailable.latestVersion} available · /update · nexora update · ${updateAvailable.installCommand}`;
  const baseStatusHint = view.running ? "Ctrl+C interrupts" : "Enter sends · Shift+Enter newline · Ctrl+V paste image · Ctrl+R resume · /model · /attach <path> · /help · Ctrl+G browse";
  const statusHint = updateHint === null
    ? baseStatusHint
    : view.running
      ? `${baseStatusHint} · ${updateHint}`
      : `${updateHint} · ${baseStatusHint}`;
  const skippedToolsHint = view.skippedTools.length === 0 ? [] : [`${view.skippedTools.length} tools skipped (snapshot limit)`];
  const statusLineText = modalStatus ?? [...skippedToolsHint, ...statusItems, statusHint].join(" · ");

  // Composer focus visuals: the border tone carries focus (approval overrides
  // with warning), and the cursor glyph only blinks while the composer owns the
  // keyboard. When a modal is open the glyph is hidden entirely. The blink is
  // time-driven (see `cursorGlyph`), so it does not flip on every keypress.
  const borderState = composerBorderState(view.approval !== null, modalOpen);
  const composerBorderTone: TuiTone = borderState === "approval" ? "warning" : borderState === "unfocused" ? "muted" : theme.tone.header;
  const composerCursorGlyph = modalOpen ? "" : cursorGlyph(now(), theme.color);

  // Viewport budgeting: render a window of transcript entries that fit in the
  // rows left after the fixed chrome (header, separators, any open modal,
  // composer, slash suggestions, attachments and the status footer). The window
  // is scrollable via `scrollOffset`, so history stays reachable rather than
  // being truncated away. Keeping the frame below the terminal height is what
  // stops Ink's `shouldClearTerminalForFrame` from erasing the whole screen each
  // time the transcript overflows.
  const terminalRows = typeof stdout?.rows === "number" && stdout.rows > 0 ? Math.floor(stdout.rows) : undefined;
  // History longer than one entry reserves the rightmost column for a scrollbar
  // indicator; the transcript wraps one column earlier so the two stay aligned.
  const showScrollbar = view.entries.length > 1;
  const transcriptColumns = showScrollbar ? Math.max(1, columns - 1) : columns;
  const chromeRows = chromeRowCount(view, composer, composerCursorGlyph, modalOpen, suggestions, slashIndex, columns, usageBar, usageLine, compactionLine, mentionChromeRows);
  let visibleEntries = view.entries;
  let maxScrollLines = 0;
  let transcriptBudget: number | undefined;
  if (terminalRows !== undefined && view.entries.length > 0) {
    // One extra row is reserved for the jump-to-bottom hint so the scrollable
    // range stays stable whether or not the hint is currently visible.
    const budget = terminalRows - chromeRows - VIEWPORT_SAFETY_ROWS - 1;
    transcriptBudget = budget;
    if (view.toolFocus.active && view.toolFocus.id !== null) {
      // Browse mode owns the viewport: anchor the focused entry at the top and
      // show what follows within budget, so navigation never points at an
      // off-screen entry and the frame still fits.
      const focusIndex = view.entries.findIndex((entry) => entry.id === view.toolFocus.id);
      visibleEntries = focusIndex === -1
        ? windowTranscriptByLines(view.entries, budget, transcriptColumns, view.scrollOffset)
        : windowEntriesFrom(view.entries, focusIndex, budget, transcriptColumns);
    } else {
      visibleEntries = windowTranscriptByLines(view.entries, budget, transcriptColumns, view.scrollOffset);
    }
    const totalLines = view.entries.reduce((sum, entry) => sum + entryLineCount(entry, transcriptColumns), 0);
    maxScrollLines = Math.max(0, totalLines - Math.max(1, budget));
  }
  maxScrollRef.current = maxScrollLines;

  // The same viewport layout used for mouse coordinate mapping and inverse
  // selection rendering; windowing and scroll offset stay in lockstep with the
  // entries rendered above.
  const transcriptLayout = useMemo(
    () => buildTranscriptLayout(view.entries, {
      columns: transcriptColumns,
      ...(transcriptBudget === undefined ? {} : { maxRows: transcriptBudget, offsetLines: view.scrollOffset }),
    }),
    [view.entries, transcriptColumns, transcriptBudget, view.scrollOffset],
  );
  transcriptLayoutRef.current = transcriptLayout;
  const browseLayout = useMemo(
    () => view.toolFocus.active
      ? buildTranscriptLayout(view.entries, { columns: transcriptColumns })
      : null,
    [view.entries, transcriptColumns, view.toolFocus.active],
  );
  browseLayoutRef.current = browseLayout;

  // Rows the visible transcript occupies this frame; also the scrollbar's height.
  const transcriptRows = visibleEntries.reduce((sum, entry) => sum + entryLineCount(entry, transcriptColumns), 0);
  // PgUp/PgDn page by half a screen of visible rows.
  visiblePageRef.current = Math.max(1, Math.floor(transcriptRows / 2));
  // Scrollbar thumb: bottom while following the newest entry, top at the oldest.
  const scrollbarThumbIndex = !showScrollbar || maxScrollLines === 0 || transcriptRows <= 1
    ? 0
    : Math.round((1 - Math.min(view.scrollOffset, maxScrollLines) / maxScrollLines) * (transcriptRows - 1));

  // Composer inner content geometry: mirror the rendered box (top border +
  // rows above the composer) so terminal mouse coordinates map to the
  // composer's 1-based content row/col (content starts at terminal col 3 after
  // the border and one-column paddingX).
  const composerContentWidth = Math.max(1, columns - 4);
  const composerRowCount = composerContentRows(composer, composerCursorGlyph, columns, modalOpen, view.running);
  const composerMouseOptions: ComposerMouseOptions = {
    columns: composerContentWidth,
    cursorGlyphWidth: displayWidth(composerCursorGlyph),
    prefixWidth: 2,
  };
  let composerBoxTopRow = 1;
  if (welcomeLines === null) {
    composerBoxTopRow += 2;
  } else {
    composerBoxTopRow += 2 + welcomeLines.logo.length + 1 + welcomeLines.info.length + 1 + welcomeLines.tips.length;
  }
  composerBoxTopRow += transcriptRows;
  if (view.scrollOffset !== 0) composerBoxTopRow += 1;
  if (view.notice !== null) composerBoxTopRow += 1;
  if (!(view.entries.length === 0 && view.notice === null)) composerBoxTopRow += 1;
  if (view.approval !== null) composerBoxTopRow += view.approval.target === null ? 2 : 3;
  if (view.modelPicker !== null) composerBoxTopRow += view.modelPicker.items.length + 2;
  if (view.skillPicker !== null) composerBoxTopRow += 2 + Math.max(1, view.skillPicker.items.length);
  if (view.commandPicker !== null) composerBoxTopRow += commandPickerRowCount(view.commandPicker);
  if (view.help !== null) composerBoxTopRow += view.help.length + 1;
  if (view.mcpPanel !== null) composerBoxTopRow += 2 + Math.max(1, view.mcpPanel.length);
  if (view.rulePanel !== null) composerBoxTopRow += 2 + Math.max(1, view.rulePanel.length);
  if (view.permissionsPicker !== null) composerBoxTopRow += view.permissionsPicker.items.length + 2;
  if (picker !== null) composerBoxTopRow += picker.items.length + 2;
  composerGeometryRef.current = {
    boxTopRow: composerBoxTopRow,
    contentWidth: composerContentWidth,
    rowCount: composerRowCount,
    options: composerMouseOptions,
  };

  // Render diagnostics (opt-in only): report the frame's size estimate so an
  // overflow that would trip Ink's fullscreen clear is visible in the log.
  if (diagnostics !== noopTuiRenderDiagnostics) {
    diagnostics.frame({
      frame: frame.current,
      columns,
      rows: terminalRows,
      chromeRows,
      entryCount: view.entries.length,
      visibleEntries: visibleEntries.length,
      estimatedFrameHeight: chromeRows + transcriptRows,
    });
  }

  const keyboardSelectionActive =
    view.toolFocus.active
    && keyboardSelection.anchor !== null
    && keyboardSelection.focus !== null
    && compareSelectionAnchors(keyboardSelection.anchor, keyboardSelection.focus) !== 0;
  const dragSelectionActive =
    dragSelection.phase !== "idle"
    && dragSelection.anchor !== null
    && dragSelection.current !== null
    && !modalOpen;
  let selectionRows: readonly RenderSelectionRow[] | null = null;
  if (keyboardSelectionActive && browseLayout !== null) {
    const visibleIds = new Set(visibleEntries.map((entry) => entry.id));
    const visibleIndices = new Set<number>();
    view.entries.forEach((entry, index) => {
      if (visibleIds.has(entry.id)) visibleIndices.add(index);
    });
    const highlight = selectionHighlightRows(browseLayout, keyboardSelection.anchor, keyboardSelection.focus);
    const rows: RenderSelectionRow[] = [];
    highlight.forEach((highlightRow, index) => {
      const layoutRow = browseLayout.rows[index];
      if (layoutRow === undefined) return;
      if (layoutRow.entryIndex === null || !visibleIndices.has(layoutRow.entryIndex)) return;
      rows.push({
        key: `selection-row-${highlightRow.row}`,
        entryIndex: layoutRow.entryIndex,
        segments: highlightCellSegments(highlightRow.cells),
      });
    });
    selectionRows = rows;
  } else if (dragSelectionActive) {
    selectionRows = transcriptLayout.rows.map((row) => ({
      key: `selection-row-${row.row}`,
      entryIndex: row.entryIndex,
      segments: selectionRowSegments(row, selectionRangeForRow(dragSelection, row.row, transcriptLayout.columns)),
    }));
  }

  return (
    <Box flexDirection="column">
      {welcomeLines === null ? (
        <>
          <Text bold {...paint(theme, theme.tone.header)}>
            {truncateToColumns(`nexora · ${view.threadId}`, columns)}
          </Text>
          <Text {...paint(theme, theme.tone.chrome)}>{separator}</Text>
        </>
      ) : (
        <Box flexDirection="column" borderStyle="round" paddingX={1} width={Math.min(columns, 76)}
          {...(theme.color ? { borderColor: toneColors[theme.tone.header] } : {})}>
          {welcomeLines.logo.map((line, index) => (
            <Text key={`logo-${index}`} bold {...paint(theme, theme.tone.header)}>{line}</Text>
          ))}
          <Text>{" "}</Text>
          {welcomeLines.info.map((line, index) => (
            <Text key={`info-${index}`} bold={index === 0}>{line}</Text>
          ))}
          <Text>{" "}</Text>
          {welcomeLines.tips.map((line, index) => (
            <Text key={`tip-${index}`} {...paint(theme, theme.tone.chrome)}>{line}</Text>
          ))}
        </Box>
      )}
      <Box flexDirection="row">
        <Box flexDirection="column" flexGrow={1}>
          {selectionRows === null ? visibleEntries.map((entry) => {
            if (entry.kind === "tool_call") {
              const focused = view.toolFocus.active && view.toolFocus.id === entry.id;
              const focusPrefix = view.toolFocus.active ? (focused ? "› " : "  ") : "";
              const suffix = toolSummarySuffix(entry);
              const reserved = (focusPrefix.length === 0 ? 0 : displayWidth(focusPrefix))
                + (suffix.length === 0 ? 0 : displayWidth(suffix) + 1);
              const line = toolSummaryLine(entry, transcriptColumns, reserved);
              const expanded = entry.expanded === true;
              return (
                <Box key={entry.id} flexDirection="column">
                  <Text inverse={theme.color && focused}>
                    {focusPrefix.length === 0 ? null : <Text {...paint(theme, focused ? "accent" : "plain")}>{focusPrefix}</Text>}
                    <Text {...paint(theme, toolStatusTone(entry.status))}>{`${line.symbol} `}</Text>
                    <Text bold>{`${line.verb} `}</Text>
                    <Text bold {...paint(theme, "accent")}>{entry.title}</Text>
                    {line.summary.length === 0 ? null : <Text {...paint(theme, "muted")}>{` ${line.summary}`}</Text>}
                    {suffix.length === 0 ? null : <Text {...paint(theme, "muted")}>{` ${suffix}`}</Text>}
                  </Text>
                  {!expanded ? null : (
                    <>
                      {(entry.details ?? []).map((detail, index) => (
                        <Text key={`${entry.id}-detail-${index}`} {...paint(theme, diffTone(detail))}>
                          {`    ${detail}`}
                        </Text>
                      ))}
                      {(entry.outputLines ?? []).map((outputLine, index) => (
                        <Text key={`${entry.id}-output-${index}`} {...paint(theme, "muted")}>
                          {`    ${outputLine}`}
                        </Text>
                      ))}
                    </>
                  )}
                </Box>
              );
            }
            const focused = view.toolFocus.active && view.toolFocus.id === entry.id;
            const focusPrefix = view.toolFocus.active ? (focused ? "› " : "  ") : "";
            return (
              <Box key={entry.id} flexDirection="column">
                <Text {...paint(theme, theme.tone[entry.kind])} bold={theme.bold[entry.kind]} inverse={theme.color && focused}>
                  {focusPrefix.length === 0 ? null : <Text {...paint(theme, focused ? "accent" : "plain")}>{focusPrefix}</Text>}
                  {entryPrefixes[entry.kind]}
                  {renderLinkedText(entry.text, theme)}
                </Text>
                {(entry.details ?? []).map((line, index) => (
                  <Text key={`${entry.id}-detail-${index}`} {...paint(theme, diffTone(line))}>
                    {`    ${line}`}
                  </Text>
                ))}
              </Box>
            );
          }) : selectionRows.map((row) => {
            const entry = row.entryIndex === null ? undefined : view.entries[row.entryIndex];
            const rowStyle = entry === undefined
              ? {}
              : entry.kind === "tool_call"
                ? { ...paint(theme, theme.tone.tool_call), bold: theme.bold.tool_call }
                : { ...paint(theme, theme.tone[entry.kind]), bold: theme.bold[entry.kind] };
            return (
              <Text key={row.key} {...rowStyle}>
                {row.segments.length === 0
                  ? " "
                  : row.segments.map((segment, index) => (segment.selected
                    ? <Text key={`${row.key}-seg-${index}`} inverse>{segment.text}</Text>
                    : segment.text))}
              </Text>
            );
          })}
        </Box>
        {showScrollbar ? (
          <Box flexDirection="column" width={1}>
            {Array.from({ length: transcriptRows }, (_, index) => (
              <Text key={`scroll-${index}`} {...paint(theme, index === scrollbarThumbIndex ? "accent" : theme.tone.chrome)}>
                {index === scrollbarThumbIndex ? "█" : "│"}
              </Text>
            ))}
          </Box>
        ) : null}
      </Box>
      {view.scrollOffset === 0 ? null : (
        <Text {...paint(theme, "accent")}>{truncateToColumns("↑ Jump to bottom (Enter)", columns)}</Text>
      )}
      {view.notice === null ? null : (
        <Text {...paint(theme, view.notice.tone)}>{truncateToColumns(`! ${view.notice.text}`, columns)}</Text>
      )}
      {view.entries.length === 0 && view.notice === null ? null : (
        <Text {...paint(theme, theme.tone.chrome)}>{separator}</Text>
      )}
      {view.approval === null ? null : (
        <Box flexDirection="column">
          <Text bold {...paint(theme, theme.tone.approval)}>{truncateToColumns(`! ${view.approval.title}`, columns)}</Text>
          {view.approval.target === null ? null : (
            <Text {...paint(theme, theme.tone.chrome)}>{truncateToColumns(`  target: ${view.approval.target}`, columns)}</Text>
          )}
          <Text {...paint(theme, theme.tone.chrome)}>{"  y approve · n deny · Esc deny"}</Text>
        </Box>
      )}
      {view.modelPicker === null ? null : (
        <Box flexDirection="column">
          <Text bold {...paint(theme, theme.tone.header)}>{`model · ${view.modelPicker.items.length} option(s)`}</Text>
          {view.modelPicker.items.map((item, index) => (
            <Text key={`${item.provider}/${item.id}`}>
              {truncateToColumns(
                `${index === view.modelPicker!.index ? ">" : " "} ${item.provider} / ${item.id} · ${item.kind}`
                  + `${item.note === null ? "" : ` · ${item.note}`}${item.available ? "" : " · no credential"}`,
                columns,
              )}
            </Text>
          ))}
          <Text {...paint(theme, theme.tone.chrome)}>{"Enter switch · Esc cancel · j/k move"}</Text>
        </Box>
      )}
      {view.skillPicker === null ? null : (
        <Box flexDirection="column">
          <Text bold {...paint(theme, theme.tone.header)}>{`skill · ${view.skillPicker.items.length} skill(s)`}</Text>
          {view.skillPicker.items.length === 0 ? (
            <Text>{"No skills found in ~/.nexora/skills"}</Text>
          ) : (
            view.skillPicker.items.map((item, index) => (
              <Text key={item.name}>
                {truncateToColumns(
                  `${index === view.skillPicker!.index ? ">" : " "} ${item.name}: ${item.description}`,
                  columns,
                )}
              </Text>
            ))
          )}
          <Text {...paint(theme, theme.tone.chrome)}>
            {view.skillPicker.items.length === 0 ? "Esc closes" : "Enter insert · Esc cancel · j/k move"}
          </Text>
        </Box>
      )}
      {view.commandPicker === null ? null : (
        <Box flexDirection="column">
          <Text bold {...paint(theme, theme.tone.header)}>{`commands · ${view.commandPicker.items.length} available`}</Text>
          {view.commandPicker.items.length === 0 ? (
            <>
              <Text {...paint(theme, theme.tone.chrome)}>
                {truncateToColumns("No custom commands found in ~/.nexora/commands or ~/.codex/prompts", columns)}
              </Text>
              <Text {...paint(theme, theme.tone.chrome)}>
                {truncateToColumns("Run 'nexora commands list' for diagnostics", columns)}
              </Text>
            </>
          ) : (() => {
            const picker = view.commandPicker!;
            const { start, end } = slashViewport(picker.items.length, picker.index, maxSlashRows);
            const visible = picker.items.slice(start, end);
            return (
              <>
                {visible.map((item, offset) => {
                  const absolute = start + offset;
                  return (
                    <Text key={item.name} bold={absolute === picker.index}
                      {...paint(theme, absolute === picker.index ? theme.tone.header : theme.tone.chrome)}>
                      {formatCommandPickerRow(item, absolute === picker.index, columns)}
                    </Text>
                  );
                })}
                {picker.items.length <= maxSlashRows ? null : (
                  <Text {...paint(theme, theme.tone.chrome)}>
                    {truncateToColumns(`  ${start + 1}-${end} of ${picker.items.length}`, columns)}
                  </Text>
                )}
              </>
            );
          })()}
          <Text {...paint(theme, theme.tone.chrome)}>{"Enter insert · Esc cancel · j/k move"}</Text>
        </Box>
      )}
      {view.help === null ? null : (
        <Box flexDirection="column">
          {view.help.map((line, index) => (
            <Text key={`help-${index}`} bold={index === 0 || /^[A-Z][A-Za-z ]+$/u.test(line)}
              {...paint(theme, /^[A-Z][A-Za-z ]+$/u.test(line) ? theme.tone.header : "plain")}>
              {truncateToColumns(line, columns)}
            </Text>
          ))}
          <Text {...paint(theme, theme.tone.chrome)}>{"Enter or Esc closes"}</Text>
        </Box>
      )}
      {view.mcpPanel === null ? null : (
        <Box flexDirection="column">
          <Text bold {...paint(theme, theme.tone.header)}>{`mcp · ${view.mcpPanel.length} server(s)`}</Text>
          {view.mcpPanel.length === 0 ? (
            <Text>{"No MCP servers configured."}</Text>
          ) : (
            view.mcpPanel.map((server) => {
              const row = mcpPanelRow(server);
              const suffixBudget = Math.max(0, columns - displayWidth(row.prefix) - displayWidth(row.status));
              return (
                <Text key={server.name}>
                  {row.prefix}
                  <Text {...paint(theme, mcpStatusTone(row.status))}>{row.status}</Text>
                  <Text {...paint(theme, "muted")}>{truncateToColumns(row.suffix, suffixBudget)}</Text>
                </Text>
              );
            })
          )}
          <Text {...paint(theme, theme.tone.chrome)}>{"Esc closes"}</Text>
        </Box>
      )}
      {view.rulePanel === null ? null : (
        <Box flexDirection="column">
          <Text bold {...paint(theme, theme.tone.header)}>{`rules · ${view.rulePanel.length} file(s)`}</Text>
          {view.rulePanel.length === 0 ? (
            <Text>{"No rules found in ~/.nexora/rules"}</Text>
          ) : (
            view.rulePanel.map((rule) => (
              <Text key={rule.name}>{truncateToColumns(`• ${rule.name}`, columns)}</Text>
            ))
          )}
          <Text {...paint(theme, theme.tone.chrome)}>{"Esc closes"}</Text>
        </Box>
      )}
      {view.permissionsPicker === null ? null : (
        <Box flexDirection="column">
          <Text bold {...paint(theme, theme.tone.header)}>{`permissions · ${view.permissionsPicker.items.length} tier(s)`}</Text>
          {view.permissionsPicker.items.map((item, index) => (
            <Text key={item.id}>
              {truncateToColumns(
                `${index === view.permissionsPicker!.index ? ">" : " "} ${item.label} — ${item.description}`,
                columns,
              )}
            </Text>
          ))}
          <Text {...paint(theme, theme.tone.chrome)}>{"Enter select · Esc cancel · j/k move"}</Text>
        </Box>
      )}
      {picker === null ? null : (
        <Box flexDirection="column">
          <Text>{`resume · ${picker.items.length} thread(s)`}</Text>
          {picker.items.map((item, index) => (
            <Text key={item.threadId}>
              {truncateToColumns(
                `${index === picker.index ? ">" : " "} ${item.threadId} · ${item.lifecycle} · ${formatUpdatedAt(item.updatedAtMs)}`,
                columns,
              )}
            </Text>
          ))}
          <Text>{"Enter resume · Esc cancel · j/k move"}</Text>
        </Box>
      )}
      <Box borderStyle="round" paddingX={1} width={Math.max(4, columns)}
        {...(theme.color ? { borderColor: toneColors[composerBorderTone] } : {})}>
        {composerText.length === 0 ? (
          <Text>
            {"> "}
            {composerCursorGlyph}
            {!modalOpen ? <Text {...paint(theme, theme.tone.chrome)}>{" "}{composerPlaceholder(view.running)}</Text> : null}
          </Text>
        ) : (
          <Box flexDirection="column">
            {composerSelectionLines(composer, composerCursorGlyph).map((line, index) => (
              <Text key={index}>
                {index === 0 ? "> " : ""}
                {line.segments.map((segment, segmentIndex) => (segment.selected
                  ? <Text key={`composer-seg-${index}-${segmentIndex}`} inverse>{segment.text}</Text>
                  : segment.text))}
              </Text>
            ))}
          </Box>
        )}
      </Box>
      {!mentionActive || activeTrigger === null ? null : (
        <Box flexDirection="column">
          {mentionItems.length === 0 ? (
            <Text {...paint(theme, "muted")}>
              {truncateToColumns(`  no files match @${activeTrigger.query}`, columns)}
            </Text>
          ) : (
            formatMentionRows(mentionItems, mentionIndex, columns).map((row, index) => {
              const absolute = mentionViewport(mentionItems.length, mentionIndex).start + index;
              return (
                <Text key={mentionItems[absolute]!.path} bold={absolute === mentionIndex}
                  {...paint(theme, absolute === mentionIndex ? theme.tone.header : theme.tone.chrome)}>
                  {row}
                </Text>
              );
            })
          )}
          <Text {...paint(theme, theme.tone.chrome)}>
            {formatMentionFooter(mentionItems.length, mentionIndex, columns)}
          </Text>
        </Box>
      )}
      {suggestions.length === 0 ? null : (
        <Box flexDirection="column">
          {formatSlashRows(suggestions, slashIndex, columns).map((row, index) => {
            const absolute = slashViewport(suggestions.length, slashIndex).start + index;
            return (
              <Text key={suggestions[absolute]!.name} bold={absolute === slashIndex}
                {...paint(theme, absolute === slashIndex ? theme.tone.header : theme.tone.chrome)}>
                {row}
              </Text>
            );
          })}
          {formatSlashFooter(suggestions.length, slashIndex, columns) === null ? null : (
            <Text {...paint(theme, theme.tone.chrome)}>{formatSlashFooter(suggestions.length, slashIndex, columns)}</Text>
          )}
        </Box>
      )}
      {view.attachments.length === 0 ? null : (
        <Text {...paint(theme, "warning")}>
          {truncateToColumns(
            `attachments: ${view.attachments.length} image(s) · ${view.attachments.join(", ")} · /detach clears`,
            columns,
          )}
        </Text>
      )}
      {!view.bypass ? null : (
        <Text bold {...paint(theme, "warning")}>{truncateToColumns("bypass — approvals auto-approved", columns)}</Text>
      )}
      <Text {...paint(theme, view.running ? "accent" : view.approval !== null ? "warning" : theme.tone.chrome)}>
        {truncateToColumns(statusLineText, columns)}
      </Text>
      <Text {...paint(theme, theme.tone.chrome)}>
        {truncateToColumns(`status: ${view.status} · projection: ${view.projection ? "on" : "off"} · durability: ${view.durabilityTier}`, columns)}
      </Text>
      <Text {...paint(theme, theme.tone.chrome)}>{contextLine}</Text>
      {usageBar === null ? null : <Text {...paint(theme, usageBarTone(view.usage))}>{usageBar}</Text>}
      {usageLine === null ? null : <Text>{usageLine}</Text>}
      {compactionLine === null ? null : <Text>{compactionLine}</Text>}
    </Box>
  );
}

export interface RenderTuiOptions {
  readonly session: TuiSessionPort;
  readonly stdin?: NodeJS.ReadStream;
  readonly stdout?: NodeJS.WriteStream;
  readonly stderr?: NodeJS.WriteStream;
  /**
   * Overrides Ink's interactivity detection. Ink treats every CI process as
   * non-interactive regardless of stream flags, which suppresses frames; tests
   * drive a fake TTY and must opt in explicitly.
   */
  readonly interactive?: boolean;
  /** Fake terminals must not replace the test runner's console. */
  readonly patchConsole?: boolean;
  readonly startupSignal?: AbortSignal;
  readonly onReady?: () => void;
  /** Ordered footer items from configuration; absent keeps the default. */
  readonly statusLine?: readonly TuiStatusItem[];
  readonly welcome?: TuiWelcome;
  /**
   * Enter the terminal's alternate screen buffer for the lifetime of the TUI
   * (Codex `alternate_screen`). Absent means on. When off, the terminal keeps
   * its scrollback and Ink's bottom-anchored repaints drift if the operator
   * scrolls; when on, the TUI owns a private screen that restores on exit.
   */
  readonly alternateScreen?: boolean;
}

const ALT_SCREEN_ENTER = "\u001b[?1049h";
const ALT_SCREEN_EXIT = "\u001b[?1049l";

/**
 * Opt-in input-readiness marker, emitted only when `NEXORA_TUI_READY_MARKER=1`.
 *
 * Ink installs stdin handling (raw mode + the readable listener) from a passive
 * effect that runs after the first frame has already been painted to stdout. A
 * PTY-driven test that writes input as soon as it sees that first frame can
 * therefore race that setup: bytes arriving before raw mode is enabled pass
 * through the cooked terminal, whose ICRNL flag rewrites the terminating `\r`
 * into `\n`, so an Enter submission is misread as a pasted newline and the
 * slash command / turn never fires.
 *
 * The marker is emitted from `onReady`, which fires from a TuiApp effect that
 * runs after `useInput`'s own effect has installed raw mode and attached the
 * readable listener — so waiting for it guarantees stdin is live.
 *
 * The sequence is a private DEC mode request (`\x1b[?2099h`) that no real
 * terminal or Ink output uses (Ink's own synchronized-output toggles are
 * `?2026h`/`?2026l`, and the mouse/alt-screen/bracketed-paste modes are
 * `?1000..1006`/`?1049`/`?2004`, so 2099 never collides); `renderScreen` in the
 * test harness ignores `h` mode sets, so the marker never changes the visible
 * screen and stays inert unless the environment variable is explicitly set.
 */
const READY_MARKER = "\u001b[?2099h";

function resolveColumns(columns: number | undefined): number {
  if (typeof columns === "number" && Number.isFinite(columns) && columns > 0) return Math.floor(columns);
  return 80;
}

export async function renderTui(options: RenderTuiOptions): Promise<number> {
  if (options.startupSignal?.aborted) return 130;
  const result = { code: 0 };
  let instance: ReturnType<typeof render> | undefined;
  const stdout = options.stdout ?? process.stdout;
  // Opt-in rendering diagnostics wrap `stdout.write` before the alternate
  // screen is entered, so the enter/exit bytes and any Ink fullscreen clear are
  // captured in the log without touching the frame itself.
  const diagnosticsHandle = startTuiRenderDiagnostics({ stdout });
  // The alternate screen only makes sense on a real terminal, and the operator
  // can opt back into the scrollback-backed default (Codex `alternate_screen`).
  const enterAltScreen = options.alternateScreen !== false && stdout.isTTY === true;
  diagnosticsHandle?.diagnostics.config({
    alternateScreen: options.alternateScreen ?? null,
    enterAltScreen,
    isTTY: stdout.isTTY === true,
  });
  if (enterAltScreen) stdout.write(ALT_SCREEN_ENTER);
  // SGR mouse reporting lets the TUI receive wheel / touchpad / button events
  // on the input stream. Only a real TTY reports them, so the sequences are
  // written just once per session and undone on every exit path below.
  const enterMouseReport = stdout.isTTY === true;
  if (enterMouseReport) stdout.write(MOUSE_REPORT_ENABLE);
  const onAbort = (): void => {
    result.code = 130;
    instance?.unmount();
  };
  const onReady = (): void => {
    if (options.startupSignal?.aborted) { onAbort(); return; }
    options.startupSignal?.removeEventListener("abort", onAbort);
    // `onReady` fires from TuiApp's effect, which runs after `useInput` has
    // installed raw mode, so the marker below guarantees stdin handling is live.
    if (process.env.NEXORA_TUI_READY_MARKER === "1" && stdout.isTTY === true) {
      stdout.write(READY_MARKER);
    }
    options.onReady?.();
  };
  options.startupSignal?.addEventListener("abort", onAbort, { once: true });
  try {
    instance = render(
      <TuiApp
        session={options.session}
        onExit={(code) => (result.code = code)}
        onReady={onReady}
        {...(options.statusLine === undefined ? {} : { statusLine: options.statusLine })}
        {...(options.welcome === undefined ? {} : { welcome: options.welcome })}
        {...(diagnosticsHandle === null ? {} : { diagnostics: diagnosticsHandle.diagnostics })}
      />,
      {
      exitOnCtrlC: false,
      // Incremental rendering rewrites only the lines that changed instead of
      // erasing and redrawing the whole frame on every repaint, which is what
      // made streaming tokens and the cursor blink visibly flash.
      incrementalRendering: true,
      ...(options.patchConsole === undefined ? {} : { patchConsole: options.patchConsole }),
      ...(options.interactive === undefined ? {} : { interactive: options.interactive }),
      ...(options.stdin ? { stdin: options.stdin } : {}),
      ...(options.stdout ? { stdout: options.stdout } : {}),
      ...(options.stderr ? { stderr: options.stderr } : {}),
    });
    if (options.startupSignal?.aborted) onAbort();
    await instance.waitUntilExit();
    return result.code;
  } finally {
    // Restore the screen and mouse mode on every exit path (normal, Ctrl+C,
    // abort, or a render that threw before mounting), after Ink has flushed its
    // own cleanup, so no terminal behaviour leaks past the session.
    if (enterMouseReport) stdout.write(MOUSE_REPORT_DISABLE);
    if (enterAltScreen) stdout.write(ALT_SCREEN_EXIT);
    diagnosticsHandle?.close();
    options.startupSignal?.removeEventListener("abort", onAbort);
  }
}
