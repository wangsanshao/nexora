import assert from "node:assert/strict";

/**
 * Spike: cell-level diff vs line-level diff for the Ink render kernel.
 *
 * Answers two Phase-1 questions:
 *   1. Does cell-level diff emit fewer bytes than stock Ink's line-level diff
 *      for the update patterns nexora actually produces (streaming append,
 *      single-cell edits, cursor blink, spinner column)?
 *   2. Does cell-level diff avoid Ink's `clearTerminal` full-screen erase on
 *      frame grow/shrink (`\x1b[2J\x1b[3J\x1b[H`, the flicker source)?
 *
 * React-free: it diffs a terminal "screen" of cells — the same shape Ink's
 * `Output.get()` builds internally but discards by serializing to a string.
 */

const ESC = "\u001B";

// ---------------------------------------------------------------------------
// Cell model. Claude Code's fork encodes a cell as an Int32 (char codepoint +
// style pool index) so it compares with one integer; `{ch, style}` is the
// readable equivalent and identical for byte counting.
// ---------------------------------------------------------------------------
interface Cell {
  /** Single-column glyph ('' is the continuation column of a wide char). */
  readonly ch: string;
  /** Style index into STYLE_POOL, or -1 for the default terminal style. */
  readonly style: number;
}

const STYLE_POOL: ReadonlyArray<{ readonly on: string; readonly off: string }> = [
  { on: `${ESC}[32m`, off: `${ESC}[39m` }, // green
  { on: `${ESC}[1m`, off: `${ESC}[22m` }, // bold
];

interface Screen {
  /** Unpadded rows: a row is only as long as its visible content (trailing
   *  spaces are trimmed, mirroring `Output.get()`'s `.trimEnd()`). */
  readonly rows: readonly (readonly Cell[])[];
  readonly height: number;
}

/** Build a screen from plain-text rows (one default-styled cell per char). */
function screenOf(lines: readonly string[]): Screen {
  return { rows: lines.map((line) => [...line].map((ch) => ({ ch, style: -1 }))), height: lines.length };
}

// ---------------------------------------------------------------------------
// ANSI primitives, matching ansi-escapes@7 (verified in node_modules).
// ---------------------------------------------------------------------------
const cursorTo = (x: number, y?: number): string =>
  y === undefined ? `${ESC}${x + 1}G` : `${ESC}${y + 1};${x + 1}H`;
const eraseEndLine = `${ESC}K`;
const eraseDown = `${ESC}J`;
const clearTerminal = `${ESC}2J${ESC}3J${ESC}H`;

// ---------------------------------------------------------------------------
// Stock Ink 7.1.1 line-level diff (faithful port of `log-update.js`
// `createIncremental.render`, byte-relevant core). `prev`/`next` are frame
// strings carrying a trailing newline in the non-fullscreen interactive path.
// ---------------------------------------------------------------------------
function visibleLineCount(lines: readonly string[], str: string): number {
  return str.endsWith("\n") ? lines.length - 1 : lines.length;
}

function lineDiff(prev: string, next: string): string {
  // Stock `createIncremental.render` returns early via `hasChanges` when the
  // output string is unchanged, so a static frame emits zero bytes.
  if (prev === next) return "";
  const prevLines = prev.split("\n");
  const nextLines = next.split("\n");
  const prevVisible = visibleLineCount(prevLines, prev);
  const nextVisible = visibleLineCount(nextLines, next);
  const hasTrailingNewline = next.endsWith("\n");
  const previousHadTrailingNewline = prev.endsWith("\n");

  const buffer: string[] = [];
  if (nextVisible < prevVisible) {
    const extraSlot = previousHadTrailingNewline ? 1 : 0;
    buffer.push(eraseLines(prevVisible - nextVisible + extraSlot), `${ESC}${nextVisible}A`);
  } else {
    buffer.push(`${ESC}${prevLines.length - 1}A`);
  }
  for (let i = 0; i < nextVisible; i++) {
    const isLastLine = i === nextVisible - 1;
    if (nextLines[i] === prevLines[i]) {
      if (!isLastLine || hasTrailingNewline) buffer.push(`${ESC}E`);
      continue;
    }
    buffer.push(`${ESC}1G` + nextLines[i]! + eraseEndLine + (isLastLine && !hasTrailingNewline ? "" : "\n"));
  }
  return buffer.join("");
}

function eraseLines(count: number): string {
  let clear = "";
  for (let i = 0; i < count; i++) clear += `${ESC}2K` + (i < count - 1 ? `${ESC}1A` : "");
  if (count) clear += `${ESC}G`;
  return clear;
}

// ---------------------------------------------------------------------------
// Cell-level diff with a front/back double buffer and a stateful cursor.
//
// `back` is what is on the terminal; `front` is the target. Rows are walked
// top-to-bottom, changed cells are grouped into runs, and the cursor is moved
// minimally:
//   * unknown position  -> absolute `cursorTo(col, row)`
//   * same row           -> column-only `cursorTo(col)` (or nothing if adjacent)
//   * next row, col 0    -> `\n` (1 byte)
//   * otherwise          -> absolute fallback
// Shrunk rows are cleared with `eraseEndLine`; removed rows with `eraseDown`.
// `clearTerminal` is never emitted.
// ---------------------------------------------------------------------------
interface Pos {
  readonly row: number;
  readonly col: number;
}

function cellDiff(back: Screen, front: Screen): string {
  const out: string[] = [];
  let cur: Pos | null = null;

  const writeAt = (row: number, col: number, text: string): void => {
    if (text === "") return;
    if (cur === null) {
      out.push(cursorTo(col, row));
    } else if (row === cur.row) {
      if (col !== cur.col) out.push(cursorTo(col));
    } else if (row === cur.row + 1 && col === 0) {
      out.push("\n");
    } else {
      out.push(cursorTo(col, row));
    }
    out.push(text);
    cur = { row, col: col + [...text].length };
  };

  const rows = Math.max(back.height, front.height);
  for (let y = 0; y < rows; y++) {
    const backRow = back.rows[y];
    const frontRow = front.rows[y];
    if (frontRow === undefined) continue; // surplus rows erased after the loop

    if (backRow === undefined) {
      writeAt(y, 0, renderStyledRun(frontRow, 0, frontRow.length));
      continue;
    }

    const width = Math.max(backRow.length, frontRow.length);
    let start = -1;
    for (let x = 0; x <= width; x++) {
      const changed = x < width && !cellsEqual(backRow[x], frontRow[x]);
      if (changed && start === -1) start = x;
      if (!changed && start !== -1) {
        writeAt(y, start, renderStyledRun(frontRow, start, x));
        start = -1;
      }
    }
    if (frontRow.length < backRow.length) {
      out.push(cursorTo(frontRow.length) + eraseEndLine);
      cur = { row: y, col: frontRow.length };
    }
  }

  if (back.height > front.height) {
    out.push(cursorTo(0, front.height) + eraseDown);
  }
  return out.join("");
}

function cellsEqual(a: Cell | undefined, b: Cell | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return a.ch === b.ch && a.style === b.style;
}

/** Renders cells [from, to) as SGR-styled text, collapsing shared styles. */
function renderStyledRun(row: readonly Cell[], from: number, to: number): string {
  let out = "";
  let current = -1;
  for (let x = from; x < to; x++) {
    const cell = row[x];
    if (cell === undefined) continue;
    if (cell.style !== current) {
      if (current !== -1) out += STYLE_POOL[current]!.off;
      current = cell.style;
      if (current !== -1) out += STYLE_POOL[current]!.on;
    }
    out += cell.ch === "" ? " " : cell.ch;
  }
  if (current !== -1) out += STYLE_POOL[current]!.off;
  return out;
}

// ---------------------------------------------------------------------------
// Scenarios.
// ---------------------------------------------------------------------------
interface Scenario {
  readonly name: string;
  readonly prev: string;
  readonly next: string;
  readonly expect: "strictly-less" | "equal-or-less" | "zero";
}

const header = "nexora · thread-tui-123";
const sep = "─".repeat(78);
const footer = "status: ready · projection: on · durability: none";

function frame(lines: readonly string[]): string {
  return [...lines, footer].join("\n") + "\n";
}

function screensOf(str: string): Screen {
  return screenOf(str.replace(/\n$/, "").split("\n"));
}

const scenarios: Scenario[] = [
  {
    name: "static frame (no change)",
    prev: frame([header, sep, "  Ask nexora to do anything…"]),
    next: frame([header, sep, "  Ask nexora to do anything…"]),
    expect: "zero",
  },
  {
    name: "single cell change (cursor blink glyph)",
    prev: frame([header, sep, "  > ▌"]),
    next: frame([header, sep, "  > ▐"]),
    expect: "strictly-less",
  },
  {
    name: "streaming append (last line grows by one token)",
    prev: frame([header, sep, "  hello wor"]),
    next: frame([header, sep, "  hello world"]),
    expect: "strictly-less",
  },
  {
    name: "one cell changes on every line (spinner column)",
    prev: frame([header, sep, "  | item a", "  | item b", "  | item c", "  | item d"]),
    next: frame([header, sep, "  / item a", "  / item b", "  / item c", "  / item d"]),
    expect: "strictly-less",
  },
  {
    name: "frame shrink (overflow -> small; stock fires clearTerminal)",
    prev: frame([header, sep, "  a", "  b", "  c", "  d", "  e", "  f", "  g", "  h"]),
    next: frame([header, sep, "  a"]),
    expect: "strictly-less",
  },
  {
    name: "frame grow (small -> large; sequential append)",
    prev: frame([header, sep, "  a"]),
    next: frame([header, sep, "  a", "  b", "  c", "  d"]),
    expect: "equal-or-less",
  },
];

const results = scenarios.map((s) => {
  const line = Buffer.byteLength(lineDiff(s.prev, s.next));
  const cell = Buffer.byteLength(cellDiff(screensOf(s.prev), screensOf(s.next)));
  switch (s.expect) {
    case "zero":
      assert.equal(cell, 0, `${s.name}: cell diff should emit 0 bytes`);
      break;
    case "strictly-less":
      assert.ok(cell < line, `${s.name}: cell ${cell} should be < line ${line}`);
      break;
    case "equal-or-less":
      assert.ok(cell <= line, `${s.name}: cell ${cell} should be <= line ${line}`);
      break;
  }
  return { name: s.name, line, cell };
});

// ---------------------------------------------------------------------------
// The cell engine must never emit `clearTerminal` / erase-screen escapes.
// ---------------------------------------------------------------------------
const shrinkWrite = cellDiff(
  screensOf(frame([header, sep, "  a", "  b", "  c", "  d", "  e", "  f", "  g", "  h"])),
  screensOf(frame([header, sep, "  a"])),
);
assert.ok(!shrinkWrite.includes(clearTerminal), "cell diff must not emit clearTerminal");
assert.ok(!shrinkWrite.includes(`${ESC}2J`) && !shrinkWrite.includes(`${ESC}3J`), "no erase-screen escapes");

const totalLine = results.reduce((sum, r) => sum + r.line, 0);
const totalCell = results.reduce((sum, r) => sum + r.cell, 0);

console.log(JSON.stringify({
  node: process.version,
  note: "cell diff uses stateful relative cursor movement; DECSTBM scroll-region optimization is a Phase-2 refinement",
  results,
  totals: {
    line: totalLine,
    cell: totalCell,
    saved: totalLine - totalCell,
    ratio: `${((totalCell / totalLine) * 100).toFixed(1)}%`,
  },
  clearTerminalAvoided: true,
}, null, 2));
