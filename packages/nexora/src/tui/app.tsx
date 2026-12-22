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
import type { TuiEntry } from "./transcript.js";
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
import { composerSuggestion } from "./composer-suggestions.js";
import { createTheme, diffTone, runningFrame, type TuiTheme, type TuiTone } from "./theme.js";
import { wrapOsc8 } from "./linkify.js";
import {
  anchorDisplayRows,
  entryDisplayRowCount,
  expandTranscriptRows,
  formatHiddenHint,
  windowDisplayRows,
  wrappedLineCount as wrappedLineCountImpl,
  type DisplayCell,
  type DisplayCellStyle,
  type DisplayRow,
  type ViewportWindow,
} from "./transcript-rows.js";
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

/** Display rows `text` occupies after wrapping at `columns` (Ink parity). */
export function wrappedLineCount(text: string, columns: number): number {
  return wrappedLineCountImpl(text, columns);
}

/** Display rows one entry occupies in the shared row model. */
export function entryLineCount(entry: TuiEntry, columns: number): number {
  return entryDisplayRowCount(entry, columns);
}

interface DisplayCellGroup {
  readonly text: string;
  readonly style: DisplayCellStyle;
  readonly link: string | null;
}

function groupDisplayCells(cells: readonly DisplayCell[]): DisplayCellGroup[] {
  const groups: DisplayCellGroup[] = [];
  for (const cell of cells) {
    const last = groups[groups.length - 1];
    if (last !== undefined && last.style === cell.style && last.link === cell.link) {
      groups[groups.length - 1] = { text: last.text + cell.char, style: last.style, link: last.link };
    } else {
      groups.push({ text: cell.char, style: cell.style, link: cell.link });
    }
  }
  return groups;
}

function summaryStyleProps(
  style: DisplayCellStyle,
  theme: TuiTheme,
  entry: TuiEntry | undefined,
): { readonly color?: string; readonly bold?: boolean } {
  switch (style) {
    case "summary-symbol":
      return paint(theme, toolStatusTone(entry?.status));
    case "summary-verb":
      return { bold: true };
    case "summary-title":
      return { bold: true, ...paint(theme, "accent") };
    case "summary-arg":
    case "summary-suffix":
    case "hint":
      return paint(theme, "muted");
    default:
      return {};
  }
}

/** Renders one display row's cells with their per-style/link formatting. */
function renderDisplayRowCells(
  row: DisplayRow,
  theme: TuiTheme,
  entry: TuiEntry | undefined,
) {
  const groups = groupDisplayCells(row.cells);
  return groups.map((group, index) => {
    if (group.link !== null) {
      return (
        <Text key={index} {...paint(theme, "accent")} underline>
          {wrapOsc8(group.link, group.text)}
        </Text>
      );
    }
    if (group.style === "summary-verb" || group.style === "summary-title") {
      return (
        <Text key={index} {...summaryStyleProps(group.style, theme, entry)}>
          {group.text}
        </Text>
      );
    }
    if (
      group.style === "focus-prefix"
      || group.style === "summary-symbol"
      || group.style === "summary-arg"
      || group.style === "summary-suffix"
      || group.style === "hint"
    ) {
      if (group.style === "focus-prefix") {
        return (
          <Text key={index} {...paint(theme, row.focused ? "accent" : "plain")}>
            {group.text}
          </Text>
        );
      }
      return (
        <Text key={index} {...summaryStyleProps(group.style, theme, entry)}>
          {group.text}
        </Text>
      );
    }
    return (
      <Text key={index}>{group.text}</Text>
    );
  });
}

function displayRowOuterProps(
  row: DisplayRow,
  theme: TuiTheme,
  entry: TuiEntry | undefined,
): { readonly color?: string; readonly bold?: boolean; readonly inverse?: boolean } {
  if (row.part === "summary") {
    return { inverse: Boolean(theme.color && row.focused) };
  }
  if (row.part === "details") {
    const detail = entry?.details?.[row.partIndex] ?? "";
    return { ...paint(theme, diffTone(detail)) };
  }
  if (row.part === "output") {
    return { ...paint(theme, "muted") };
  }
  return {
    ...paint(theme, theme.tone[row.entryKind]),
    bold: theme.bold[row.entryKind],
    inverse: Boolean(theme.color && row.focused),
  };
}

/** Placeholder shown in an empty idle composer; shared with render tests. */
export const COMPOSER_PLACEHOLDER_IDLE = "Ask nexora anything · @ reference resources · / commands & skills";

/** Placeholder shown in an empty composer while a Turn is running. */
export const COMPOSER_PLACEHOLDER_RUNNING = "working…";

/** Placeholder hint shown in an empty composer. */
export function composerPlaceholder(running: boolean): string {
  return running ? COMPOSER_PLACEHOLDER_RUNNING : COMPOSER_PLACEHOLDER_IDLE;
}

/**
 * Display rows the composer's content occupies, mirroring the JSX: the first
 * line carries the `> ` prompt and an empty composer shows the cursor glyph plus
 * the placeholder hint. The border (2 rows) is added by the caller; here we only
 * count content wrapped at the inner width (columns minus the 2 border columns
 * and the 2 `paddingX` columns). A ghost suggestion suffix joins the last line
 * so long candidates stay inside the viewport budget too.
 */
function composerContentRows(
  composer: ComposerState,
  cursorGlyph: string,
  columns: number,
  modalOpen: boolean,
  running: boolean,
  ghostSuffix: string,
): number {
  const contentWidth = Math.max(1, columns - 4);
  let lines: readonly string[];
  if (composer.text.length === 0) {
    lines = [`> ${cursorGlyph}${modalOpen ? "" : ` ${composerPlaceholder(running)}`}`];
  } else {
    const rendered = composerLines(composer, cursorGlyph).map((line, index) => (index === 0 ? `> ${line}` : line));
    lines = ghostSuffix.length === 0
      ? rendered
      : [...rendered.slice(0, -1), `${rendered[rendered.length - 1] ?? ""}${ghostSuffix}`];
  }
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
  composerGhost: string,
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
  chromeRows += 2 + composerContentRows(composer, composerCursorGlyph, columns, modalOpen, view.running, composerGhost);
  if (suggestions.length > 0) {
    chromeRows += formatSlashRows(suggestions, slashIndex, columns).length;
    if (formatSlashFooter(suggestions.length, slashIndex, columns) !== null) chromeRows += 1;
  }
  chromeRows += mentionChromeRows;
  if (view.attachments.length > 0) chromeRows += 1;
  if (view.bypass) chromeRows += 1; // persistent bypass warning line
  chromeRows += 3; // status line, status details, context line
  if ((view.updateAvailable ?? null) !== null) chromeRows += 1;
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
  // Effective scroll offset (display rows above the bottom). It tracks the
  // session's scrollOffset while compensating for rows appended at the bottom
  // so a scrolled-up viewport keeps the same window as content streams in.
  const scrollAnchorRef = useRef({ sessionOffset: 0, effective: 0, totalRows: 0 });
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
  // Esc hides the ghost suggestion for the current draft; any edit or cursor
  // move changes the key and recomputes it.
  const [suggestionDismissedKey, setSuggestionDismissedKey] = useState("");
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
  const suggestionKey = `${composer.text}\u0000${composer.cursor}`;
  const activeSuggestion = !modalOpen
    && suggestions.length === 0
    && !mentionActive
    && suggestionDismissedKey !== suggestionKey
    && composer.text.length > 0
    ? composerSuggestion(composer, { history: session.inputHistoryEntries?.() ?? [] })
    : null;
  const ghostSuggestion = activeSuggestion !== null && activeSuggestion.ghost.length > 0
    ? activeSuggestion
    : null;

  useEffect(() => {
    setSuggestionDismissedKey((current) => (current === "" ? current : ""));
  }, [suggestionKey]);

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
      const currentOffset = scrollAnchorRef.current.effective;
      if (currentOffset < maxScrollRef.current) {
        session.scrollTranscript?.(Math.min(speed, maxScrollRef.current - currentOffset));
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
    if (key.escape && activeSuggestion !== null) {
      setSuggestionDismissedKey(suggestionKey);
      return;
    }
    if (key.tab && !key.shift && activeSuggestion !== null) {
      // Accepting fills the complete candidate (multi-line included) and never
      // submits; ghost text alone never enters the composer before Tab.
      setComposer(fromText(activeSuggestion.text));
      return;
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
      const delta = maxScrollRef.current - scrollAnchorRef.current.effective;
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
      const currentOffset = scrollAnchorRef.current.effective;
      if (currentOffset < maxScrollRef.current) {
        session.scrollTranscript?.(Math.min(visiblePageRef.current, maxScrollRef.current - currentOffset));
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
  const statusHint = baseStatusHint;
  const skippedToolsHint = view.skippedTools.length === 0 ? [] : [`${view.skippedTools.length} tools skipped (snapshot limit)`];
  const statusLineText = modalStatus ?? [...skippedToolsHint, ...statusItems, statusHint].join(" · ");

  // Composer focus visuals: the border tone carries focus (approval overrides
  // with warning), and the cursor glyph only blinks while the composer owns the
  // keyboard. When a modal is open the glyph is hidden entirely. The blink is
  // time-driven (see `cursorGlyph`), so it does not flip on every keypress.
  const borderState = composerBorderState(view.approval !== null, modalOpen);
  const composerBorderTone: TuiTone = borderState === "approval" ? "warning" : borderState === "unfocused" ? "muted" : theme.tone.header;
  const composerCursorGlyph = modalOpen ? "" : cursorGlyph(now(), theme.color);
  const composerGhost = ghostSuggestion?.ghost ?? "";
  const composerRenderLines = composerText.length === 0
    ? []
    : composerSelectionLines(composer, composerCursorGlyph);

  // Viewport budgeting: expand every entry into display rows once and slice
  // that row array for the window of rows left after fixed chrome. Offset 0
  // anchors the newest row at the bottom; each scroll step moves by exactly one
  // display row. Hidden-row edge hints are rendered as separate chrome rows so
  // they never change the content window or its movement.
  const terminalRows = typeof stdout?.rows === "number" && stdout.rows > 0 ? Math.floor(stdout.rows) : undefined;
  // History longer than one entry reserves the rightmost column for a scrollbar
  // indicator; the transcript wraps one column earlier so the two stay aligned.
  const showScrollbar = view.entries.length > 1;
  const transcriptColumns = showScrollbar ? Math.max(1, columns - 1) : columns;
  const chromeRows = chromeRowCount(view, composer, composerCursorGlyph, modalOpen, suggestions, slashIndex, columns, usageBar, usageLine, compactionLine, mentionChromeRows, composerGhost);
  const toolFocusActive = view.toolFocus.active;
  const focusedEntryId = view.toolFocus.id;
  const transcriptExpansion = useMemo(
    () => expandTranscriptRows(view.entries, {
      columns: transcriptColumns,
      toolFocusActive,
      focusedEntryId,
    }),
    [view.entries, transcriptColumns, toolFocusActive, focusedEntryId],
  );

  // Reconcile the session's scroll offset with the display-row model. When
  // scrolled up (offset > 0), rows appended at the bottom grow the distance
  // from the bottom so the visible window stays stable; offset 0 stays
  // bottom-anchored. Changes to the session offset (wheel/PgUp/jump) move the
  // effective offset by the same delta.
  const scrollAnchor = scrollAnchorRef.current;
  const totalDisplayRows = transcriptExpansion.rows.length;
  if (view.scrollOffset === 0) {
    scrollAnchor.effective = 0;
  } else {
    const delta = view.scrollOffset - scrollAnchor.sessionOffset;
    if (delta !== 0) scrollAnchor.effective = Math.max(0, scrollAnchor.effective + delta);
    const appended = Math.max(0, totalDisplayRows - scrollAnchor.totalRows);
    if (appended > 0 && scrollAnchor.effective > 0) scrollAnchor.effective += appended;
  }
  scrollAnchor.sessionOffset = view.scrollOffset;
  scrollAnchor.totalRows = totalDisplayRows;
  const effectiveScrollOffset = scrollAnchor.effective;

  let viewport: ViewportWindow = windowDisplayRows(
    transcriptExpansion.rows,
    Math.max(1, transcriptExpansion.rows.length),
    0,
  );
  let maxScrollLines = 0;
  let transcriptBudget: number | undefined;
  if (terminalRows !== undefined && view.entries.length > 0) {
    // One extra row is reserved for the jump-to-bottom hint so the scrollable
    // range stays stable whether or not the hint is currently visible.
    const budget = terminalRows - chromeRows - VIEWPORT_SAFETY_ROWS - 1;
    transcriptBudget = budget;
    maxScrollLines = Math.max(0, transcriptExpansion.rows.length - Math.max(1, budget));
    if (toolFocusActive && focusedEntryId !== null) {
      // Browse mode owns the viewport: anchor the focused entry's first display
      // row at the top and show following rows within budget.
      const focusIndex = view.entries.findIndex((entry) => entry.id === focusedEntryId);
      const startRow = focusIndex === -1
        ? -1
        : transcriptExpansion.rows.findIndex((row) => row.entryIndex === focusIndex);
      viewport = startRow === -1
        ? windowDisplayRows(transcriptExpansion.rows, budget, effectiveScrollOffset)
        : anchorDisplayRows(transcriptExpansion.rows, startRow, budget);
    } else {
      viewport = windowDisplayRows(transcriptExpansion.rows, budget, effectiveScrollOffset);
    }
  }
  maxScrollRef.current = maxScrollLines;

  // The same viewport layout used for mouse coordinate mapping and inverse
  // selection rendering; windowing and scroll offset stay in lockstep with the
  // display rows rendered above (including edge hint rows as chrome).
  const transcriptLayout = useMemo(
    () => buildTranscriptLayout(view.entries, {
      columns: transcriptColumns,
      ...(transcriptBudget === undefined || toolFocusActive
        ? {}
        : { maxRows: transcriptBudget, offsetLines: effectiveScrollOffset }),
      ...(toolFocusActive ? { toolFocusActive: true, focusedEntryId } : {}),
    }),
    [view.entries, transcriptColumns, transcriptBudget, effectiveScrollOffset, toolFocusActive, focusedEntryId],
  );
  transcriptLayoutRef.current = transcriptLayout;
  const browseLayout = useMemo(
    () => toolFocusActive
      ? buildTranscriptLayout(view.entries, {
          columns: transcriptColumns,
          toolFocusActive: true,
          focusedEntryId,
        })
      : null,
    [view.entries, transcriptColumns, toolFocusActive, focusedEntryId],
  );
  browseLayoutRef.current = browseLayout;

  const topHintText = viewport.hiddenAbove > 0
    ? formatHiddenHint(viewport.hiddenAbove, "above", transcriptColumns)
    : null;
  const bottomHintText = viewport.hiddenBelow > 0
    ? formatHiddenHint(viewport.hiddenBelow, "below", transcriptColumns)
    : null;
  // Rows the visible transcript occupies this frame (content + edge hints);
  // also the scrollbar's height and the composer coordinate offset.
  const transcriptRows = viewport.rows.length + (topHintText === null ? 0 : 1) + (bottomHintText === null ? 0 : 1);
  // PgUp/PgDn page by half a screen of visible rows.
  visiblePageRef.current = Math.max(1, Math.floor(transcriptRows / 2));
  // Scrollbar thumb: bottom while following the newest row, top at the oldest.
  const scrollbarThumbIndex = !showScrollbar || maxScrollLines === 0 || transcriptRows <= 1
    ? 0
    : Math.round((1 - Math.min(effectiveScrollOffset, maxScrollLines) / maxScrollLines) * (transcriptRows - 1));

  // Keep the session's scroll offset in sync with the compensated effective
  // offset after rows stream in below a scrolled-up viewport, so later wheel /
  // PgDn scrolls move from the visible position instead of the stale offset.
  useEffect(() => {
    const anchor = scrollAnchorRef.current;
    const diff = anchor.effective - view.scrollOffset;
    if (diff <= 0 || session.scrollTranscript === undefined) return;
    const nextOffset = view.scrollOffset + diff;
    anchor.sessionOffset = nextOffset;
    anchor.effective = nextOffset;
    session.scrollTranscript(diff);
  }, [view.scrollOffset, effectiveScrollOffset, session]);

  // Composer inner content geometry: mirror the rendered box (top border +
  // rows above the composer) so terminal mouse coordinates map to the
  // composer's 1-based content row/col (content starts at terminal col 3 after
  // the border and one-column paddingX).
  const composerContentWidth = Math.max(1, columns - 4);
  const composerRowCount = composerContentRows(composer, composerCursorGlyph, columns, modalOpen, view.running, composerGhost);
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
    const visibleEntries = new Set(viewport.rows.map((row) => row.entryIndex)).size;
    diagnostics.frame({
      frame: frame.current,
      columns,
      rows: terminalRows,
      chromeRows,
      entryCount: view.entries.length,
      visibleEntries,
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
    const highlight = selectionHighlightRows(browseLayout, keyboardSelection.anchor, keyboardSelection.focus);
    const rows: RenderSelectionRow[] = [];
    if (topHintText !== null) {
      rows.push({
        key: "selection-hint-above",
        entryIndex: null,
        segments: [{ text: topHintText, selected: false }],
      });
    }
    for (let globalIndex = viewport.startIndex; globalIndex < viewport.endIndex; globalIndex += 1) {
      const highlightRow = highlight[globalIndex];
      const layoutRow = browseLayout.rows[globalIndex];
      if (highlightRow === undefined || layoutRow === undefined) continue;
      rows.push({
        key: `selection-row-${highlightRow.row}`,
        entryIndex: layoutRow.entryIndex,
        segments: highlightCellSegments(highlightRow.cells),
      });
    }
    if (bottomHintText !== null) {
      rows.push({
        key: "selection-hint-below",
        entryIndex: null,
        segments: [{ text: bottomHintText, selected: false }],
      });
    }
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
          {selectionRows === null ? (
            <>
              {topHintText === null ? null : (
                <Text key="hidden-above" {...paint(theme, "muted")}>{topHintText}</Text>
              )}
              {viewport.rows.map((row) => {
                const entry = view.entries[row.entryIndex];
                return (
                  <Text key={row.key} {...displayRowOuterProps(row, theme, entry)}>
                    {row.cells.length === 0 ? " " : renderDisplayRowCells(row, theme, entry)}
                  </Text>
                );
              })}
              {bottomHintText === null ? null : (
                <Text key="hidden-below" {...paint(theme, "muted")}>{bottomHintText}</Text>
              )}
            </>
          ) : selectionRows.map((row) => {
            const entry = row.entryIndex === null ? undefined : view.entries[row.entryIndex];
            const rowStyle = entry === undefined
              ? paint(theme, "muted")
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
            {composerRenderLines.map((line, index) => (
              <Text key={index}>
                {index === 0 ? "> " : ""}
                {line.segments.map((segment, segmentIndex) => (segment.selected
                  ? <Text key={`composer-seg-${index}-${segmentIndex}`} inverse>{segment.text}</Text>
                  : segment.text))}
                {index === composerRenderLines.length - 1 && ghostSuggestion !== null ? (
                  <Text {...paint(theme, "muted")} dimColor>{ghostSuggestion.ghost}</Text>
                ) : null}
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
      {updateHint === null ? null : (
        <Text {...paint(theme, "accent")}>{truncateToColumns(updateHint, columns)}</Text>
      )}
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
