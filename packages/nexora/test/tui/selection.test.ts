import { describe, expect, it } from "vitest";

import { entryLineCount } from "../../src/tui/app.js";
import { expandTranscriptRows, formatHiddenHint, windowDisplayRows } from "../../src/tui/transcript-rows.js";
import { parseMouseSequence } from "../../src/tui/mouse.js";
import {
  buildTranscriptLayout,
  compareSelectionAnchors,
  entryAnchorBounds,
  entryEndAnchor,
  entryStartAnchor,
  IDLE_DRAG_SELECTION,
  IDLE_KEYBOARD_SELECTION,
  moveLeft,
  moveRight,
  normalizeSelectionAnchors,
  reduceDragSelection,
  reduceKeyboardSelection,
  screenToAnchor,
  selectionHighlightRows,
  selectionText,
  selectionTextFromAnchors,
  type SelectionAnchor,
  type TranscriptLayout,
} from "../../src/tui/selection.js";
import type { TuiEntry } from "../../src/tui/transcript.js";

function agent(id: string, text: string, extra: Partial<TuiEntry> = {}): TuiEntry {
  return { id, kind: "agent", title: "agent", text, ...extra };
}

function user(id: string, text: string, extra: Partial<TuiEntry> = {}): TuiEntry {
  return { id, kind: "user", title: "user", text, ...extra };
}

function reasoning(id: string, text: string): TuiEntry {
  return { id, kind: "reasoning", title: "reasoning", text };
}

function rowText(layout: TranscriptLayout, row: number): string {
  return layout.rows[row - 1]!.cells.map((cell) => cell.char).join("");
}

describe("buildTranscriptLayout parity with app.tsx", () => {
  const entries: readonly TuiEntry[] = [
    agent("a1", "hello world"),
    user("u1", "你好世界\nsecond line"),
    reasoning("r1", "a b c d e f g"),
    user("u2", "with detail", { details: ["[1 image attached]"] }),
    {
      id: "t1",
      kind: "tool_call",
      title: "read_file",
      text: "",
      status: "ok",
      summary: "prompt.txt",
      details: ["+const x = 1;"],
      outputLines: ["hello from file", "second output"],
      expanded: true,
      command: true,
    },
    {
      id: "t2",
      kind: "tool_call",
      title: "list_dir",
      text: "",
      summary: "src",
      outputLines: ["a", "b"],
    },
  ];

  it.each([1, 2, 3, 4, 8, 10, 20, 40])("matches entryLineCount row totals at columns=%i", (columns) => {
    const layout = buildTranscriptLayout(entries, { columns });
    const expected = entries.reduce((sum, entry) => sum + entryLineCount(entry, columns), 0);
    expect(layout.rows).toHaveLength(expected);
  });

  it.each([
    { columns: 12, maxRows: 4, offsetLines: 0 },
    { columns: 12, maxRows: 4, offsetLines: 3 },
    { columns: 12, maxRows: 4, offsetLines: 999 },
    { columns: 20, maxRows: 6, offsetLines: 2 },
    { columns: 40, maxRows: 5, offsetLines: 0 },
  ])("matches the viewport row window for %o", ({ columns, maxRows, offsetLines }) => {
    const layout = buildTranscriptLayout(entries, { columns, maxRows, offsetLines });
    const expanded = expandTranscriptRows(entries, { columns });
    const window = windowDisplayRows(expanded.rows, maxRows, offsetLines);
    const hintCount = (window.hiddenAbove > 0 ? 1 : 0) + (window.hiddenBelow > 0 ? 1 : 0);
    expect(layout.rows).toHaveLength(window.rows.length + hintCount);
  });
});

describe("single-line mapping and selection", () => {
  it("maps cells to source offsets and copies inclusive cell ranges", () => {
    const layout = buildTranscriptLayout([agent("a", "hello")], { columns: 20 });
    expect(layout.rows).toHaveLength(1);
    expect(rowText(layout, 1)).toBe("  hello");
    expect(layout.rows[0]!.cells[0]).toMatchObject({ col: 1, width: 1, char: " ", anchor: null });

    expect(screenToAnchor(layout, { row: 1, col: 3 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 0,
    });
    expect(screenToAnchor(layout, { row: 1, col: 5 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 2,
    });

    expect(selectionText(layout, { row: 1, col: 3 }, { row: 1, col: 5 })).toBe("hel");
    expect(selectionText(layout, { row: 1, col: 1 }, { row: 1, col: 3 })).toBe("h");
    expect(selectionText(layout, { row: 1, col: 3 }, { row: 1, col: 40 })).toBe("hello");
    expect(selectionText(layout, { row: 1, col: 1 }, { row: 1, col: 2 })).toBe("");
  });

  it("clamps columns and rejects out-of-range rows when mapping", () => {
    const layout = buildTranscriptLayout([agent("a", "hello")], { columns: 20 });
    expect(screenToAnchor(layout, { row: 1, col: 40 })?.offset).toBe(5);
    expect(screenToAnchor(layout, { row: 0, col: 1 })).toBeNull();
    expect(screenToAnchor(layout, { row: 2, col: 1 })).toBeNull();
  });

  it("treats prefix cells as chrome that snaps to the first source character", () => {
    for (const [entry, expected] of [
      [user("u", "hi"), "> hi"],
      [agent("a", "hi"), "  hi"],
      [reasoning("r", "hi"), "~ hi"],
    ] as const) {
      const layout = buildTranscriptLayout([entry], { columns: 20 });
      expect(rowText(layout, 1)).toBe(expected);
      expect(screenToAnchor(layout, { row: 1, col: 1 })).toEqual({
        entryIndex: 0,
        part: "text",
        partIndex: 0,
        offset: 0,
      });
      expect(screenToAnchor(layout, { row: 1, col: 3 })).toEqual({
        entryIndex: 0,
        part: "text",
        partIndex: 0,
        offset: 0,
      });
    }
  });
});

describe("multi-entry and reverse drag selection", () => {
  const layout = buildTranscriptLayout([agent("a", "alpha"), user("u", "beta")], { columns: 20 });

  it("renders entries back to back and copies across entries with a newline", () => {
    expect(layout.rows).toHaveLength(2);
    expect(rowText(layout, 1)).toBe("  alpha");
    expect(rowText(layout, 2)).toBe("> beta");
    expect(selectionText(layout, { row: 1, col: 3 }, { row: 2, col: 5 })).toBe("alpha\nbet");
    expect(screenToAnchor(layout, { row: 2, col: 5 })).toEqual({
      entryIndex: 1,
      part: "text",
      partIndex: 0,
      offset: 2,
    });
  });

  it("returns the same text for a reverse drag", () => {
    expect(selectionText(layout, { row: 2, col: 5 }, { row: 1, col: 3 })).toBe("alpha\nbet");
    expect(selectionText(layout, { row: 2, col: 6 }, { row: 1, col: 5 })).toBe("pha\nbeta");
  });

  it("keeps hard newlines inside one entry without repeating its prefix", () => {
    const multiline = buildTranscriptLayout([agent("a", "one\ntwo")], { columns: 20 });
    expect(multiline.rows).toHaveLength(2);
    expect(rowText(multiline, 1)).toBe("  one");
    expect(rowText(multiline, 2)).toBe("two");
    expect(screenToAnchor(multiline, { row: 2, col: 1 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 4,
    });
    expect(selectionText(multiline, { row: 1, col: 3 }, { row: 2, col: 3 })).toBe("one\ntwo");
  });

  it("preserves blank lines when selecting across them", () => {
    const blank = buildTranscriptLayout([agent("a", "a\n\nb")], { columns: 20 });
    expect(blank.rows).toHaveLength(3);
    expect(selectionText(blank, { row: 1, col: 3 }, { row: 3, col: 1 })).toBe("a\n\nb");
  });
});

describe("wrap boundaries", () => {
  it("wraps at word boundaries and never inserts a newline for a soft wrap", () => {
    const layout = buildTranscriptLayout([agent("a", "hello world")], { columns: 9 });
    expect(layout.rows).toHaveLength(2);
    expect(rowText(layout, 1)).toBe("  hello ");
    expect(rowText(layout, 2)).toBe("world");

    expect(screenToAnchor(layout, { row: 1, col: 8 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 5,
    });
    expect(selectionText(layout, { row: 1, col: 3 }, { row: 2, col: 5 })).toBe("hello world");
    expect(selectionText(layout, { row: 1, col: 8 }, { row: 2, col: 1 })).toBe(" w");
    expect(selectionText(layout, { row: 2, col: 5 }, { row: 1, col: 3 })).toBe("hello world");
  });

  it("hard-breaks an over-wide word glyph by glyph", () => {
    const layout = buildTranscriptLayout([agent("a", "abcdefgh")], { columns: 6 });
    expect(layout.rows).toHaveLength(2);
    expect(rowText(layout, 1)).toBe("  abcd");
    expect(rowText(layout, 2)).toBe("efgh");
    expect(selectionText(layout, { row: 1, col: 3 }, { row: 2, col: 4 })).toBe("abcdefgh");
  });
});

describe("CJK width", () => {
  it("maps both cells of a double-width glyph to the same source offset", () => {
    const layout = buildTranscriptLayout([agent("a", "你好世界")], { columns: 6 });
    expect(layout.rows).toHaveLength(2);
    expect(rowText(layout, 1)).toBe("  你好");
    expect(rowText(layout, 2)).toBe("世界");

    const wide = layout.rows[0]!.cells.find((cell) => cell.char === "你");
    expect(wide).toMatchObject({ col: 3, width: 2 });

    expect(screenToAnchor(layout, { row: 1, col: 3 })?.offset).toBe(0);
    expect(screenToAnchor(layout, { row: 1, col: 4 })?.offset).toBe(0);
    expect(screenToAnchor(layout, { row: 2, col: 1 })?.offset).toBe(2);
    expect(screenToAnchor(layout, { row: 2, col: 2 })?.offset).toBe(2);
    expect(screenToAnchor(layout, { row: 2, col: 3 })?.offset).toBe(3);

    expect(selectionText(layout, { row: 1, col: 3 }, { row: 2, col: 2 })).toBe("你好世");
    expect(selectionText(layout, { row: 2, col: 1 }, { row: 2, col: 4 })).toBe("世界");
    expect(selectionText(layout, { row: 2, col: 4 }, { row: 2, col: 1 })).toBe("世界");
  });
});

describe("prefix and indent handling", () => {
  it("treats detail lines' BODY_INDENT as chrome and maps to the detail source", () => {
    const detail = "[1 image attached]";
    const layout = buildTranscriptLayout([user("u", "hi", { details: [detail] })], { columns: 40 });
    expect(layout.rows).toHaveLength(2);
    expect(rowText(layout, 1)).toBe("> hi");
    expect(rowText(layout, 2)).toBe(`    ${detail}`);

    expect(screenToAnchor(layout, { row: 2, col: 1 })).toEqual({
      entryIndex: 0,
      part: "details",
      partIndex: 0,
      offset: 0,
    });
    expect(screenToAnchor(layout, { row: 2, col: 5 })).toEqual({
      entryIndex: 0,
      part: "details",
      partIndex: 0,
      offset: 0,
    });
    expect(selectionText(layout, { row: 2, col: 5 }, { row: 2, col: 4 + detail.length })).toBe(detail);
    expect(selectionText(layout, { row: 1, col: 3 }, { row: 2, col: 4 + detail.length })).toBe(`hi\n${detail}`);
  });

  it("lays out expanded tool summaries, details and output lines with indent", () => {
    const tool: TuiEntry = {
      id: "t",
      kind: "tool_call",
      title: "read_file",
      text: "",
      status: "ok",
      summary: "prompt.txt",
      details: ["+line"],
      outputLines: ["out"],
      expanded: true,
    };
    const layout = buildTranscriptLayout([tool], { columns: 40 });
    expect(layout.rows).toHaveLength(3);
    expect(rowText(layout, 1)).toBe("✓ Called read_file prompt.txt ▾");
    expect(rowText(layout, 2)).toBe("    +line");
    expect(rowText(layout, 3)).toBe("    out");

    expect(screenToAnchor(layout, { row: 2, col: 5 })).toEqual({
      entryIndex: 0,
      part: "details",
      partIndex: 0,
      offset: 0,
    });
    expect(screenToAnchor(layout, { row: 3, col: 5 })).toEqual({
      entryIndex: 0,
      part: "output",
      partIndex: 0,
      offset: 0,
    });
    expect(selectionText(layout, { row: 2, col: 5 }, { row: 3, col: 7 })).toBe("+line\nout");
  });

  it("keeps a folded tool to its one summary row", () => {
    const tool: TuiEntry = {
      id: "t",
      kind: "tool_call",
      title: "list_dir",
      text: "",
      summary: "src",
      outputLines: ["a", "b"],
    };
    const layout = buildTranscriptLayout([tool], { columns: 40 });
    expect(layout.rows).toHaveLength(1);
    expect(rowText(layout, 1)).toBe("◌ Calling list_dir src ▸ … 2 lines");
  });
});

describe("display-row windowing, hints and truncation", () => {
  const rowText = (layout: TranscriptLayout, row: number): string =>
    layout.rows[row - 1]!.cells.map((cell) => cell.char).join("");

  it("truncates a tool summary by display width and maps its ellipsis cell", () => {
    const tool: TuiEntry = {
      id: "t",
      kind: "tool_call",
      title: "read_file",
      text: "",
      status: "ok",
      summary: "a".repeat(50),
    };
    const layout = buildTranscriptLayout([tool], { columns: 20 });
    expect(layout.rows).toHaveLength(1);
    expect(layout.rows[0]!.cells.map((cell) => cell.char).join("")).toBe("✓ Called read_file …");
    expect(selectionText(layout, { row: 1, col: 20 }, { row: 1, col: 20 })).toBe("…");
    expect(screenToAnchor(layout, { row: 1, col: 20 })).toMatchObject({ part: "summary", offset: 19 });
  });

  it("windows a wrapped over-wide line at display-row granularity without exposing hidden text", () => {
    const entry = agent("a", "0123456789abcdefghij");
    const layout = buildTranscriptLayout([entry], { columns: 10, maxRows: 2, offsetLines: 0 });
    const expanded = expandTranscriptRows([entry], { columns: 10 });
    const window = windowDisplayRows(expanded.rows, 2, 0);
    const hintCount = (window.hiddenAbove > 0 ? 1 : 0) + (window.hiddenBelow > 0 ? 1 : 0);
    expect(layout.rows).toHaveLength(window.rows.length + hintCount);
    // The full line wraps into 3 rows: prefix + 8 chars, then 10 chars, then 2.
    expect(expanded.rows.map((row) => row.text)).toEqual(["  01234567", "89abcdefgh", "ij"]);
    // Offset 0 keeps the newest 2 display rows with a real hidden-above hint.
    expect(rowText(layout, 1)).toBe(formatHiddenHint(1, "above", 10));
    expect(screenToAnchor(layout, { row: 1, col: 1 })).toBeNull();
    expect(rowText(layout, 2)).toBe("89abcdefgh");
    expect(rowText(layout, 3)).toBe("ij");
    expect(screenToAnchor(layout, { row: 2, col: 1 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 8,
    });
    expect(selectionText(layout, { row: 2, col: 1 }, { row: 2, col: 8 })).toBe("89abcdef");
    // Hidden rows are not selectable.
    expect(selectionText(layout, { row: 1, col: 1 }, { row: 1, col: 10 })).toBe("");
  });

  it("renders a bottom-anchored window with an above hint counting hidden display rows", () => {
    const entry = agent("a", "line1\nline2\nline3\nline4");
    const layout = buildTranscriptLayout([entry], { columns: 24, maxRows: 2, offsetLines: 0 });
    expect(layout.rows).toHaveLength(3);
    expect(rowText(layout, 1)).toBe("… 2 lines hidden above");
    expect(rowText(layout, 2)).toBe("line3");
    expect(rowText(layout, 3)).toBe("line4");
    expect(screenToAnchor(layout, { row: 1, col: 1 })).toBeNull();
    expect(screenToAnchor(layout, { row: 2, col: 1 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 12,
    });
    expect(screenToAnchor(layout, { row: 3, col: 1 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 18,
    });
    expect(selectionText(layout, { row: 2, col: 1 }, { row: 3, col: 5 })).toBe("line3\nline4");
  });

  it("slices the middle of a tall entry with above and below hints outside the budget", () => {
    const entry = agent("a", "l0\nl1\nl2\nl3\nl4");
    const layout = buildTranscriptLayout([entry], { columns: 24, maxRows: 3, offsetLines: 1 });
    expect(layout.rows).toHaveLength(5);
    expect(rowText(layout, 1)).toBe("… 1 line hidden above");
    expect(rowText(layout, 2)).toBe("l1");
    expect(rowText(layout, 3)).toBe("l2");
    expect(rowText(layout, 4)).toBe("l3");
    expect(rowText(layout, 5)).toBe("… 1 line hidden below");
    expect(screenToAnchor(layout, { row: 1, col: 1 })).toBeNull();
    expect(screenToAnchor(layout, { row: 2, col: 1 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 3,
    });
    expect(selectionText(layout, { row: 2, col: 1 }, { row: 4, col: 2 })).toBe("l1\nl2\nl3");
    expect(screenToAnchor(layout, { row: 5, col: 1 })).toBeNull();
  });

  it("windows an expanded tool at display-row granularity with an indented body", () => {
    const tool: TuiEntry = {
      id: "t",
      kind: "tool_call",
      title: "run",
      text: "",
      summary: "cmd",
      outputLines: ["o1", "o2", "o3", "o4"],
      expanded: true,
    };
    const layout = buildTranscriptLayout([tool], { columns: 24, maxRows: 3, offsetLines: 0 });
    const expanded = expandTranscriptRows([tool], { columns: 24 });
    expect(expanded.rows.map((row) => row.text)).toEqual([
      "◌ Calling run cmd ▾",
      "    o1",
      "    o2",
      "    o3",
      "    o4",
    ]);
    // Budget 3 at offset 0 shows the newest 3 rows (o2, o3, o4) plus the above hint.
    expect(layout.rows).toHaveLength(4);
    expect(rowText(layout, 1)).toBe("… 2 lines hidden above");
    expect(rowText(layout, 2)).toBe("    o2");
    expect(rowText(layout, 4)).toBe("    o4");
    expect(screenToAnchor(layout, { row: 1, col: 1 })).toBeNull();
    expect(screenToAnchor(layout, { row: 2, col: 5 })).toEqual({
      entryIndex: 0,
      part: "output",
      partIndex: 1,
      offset: 0,
    });
    expect(selectionText(layout, { row: 4, col: 5 }, { row: 4, col: 6 })).toBe("o4");
  });

  it("keeps the rendering layout and selection layout in lockstep across scrolling", () => {
    const entry = agent("a", "中文长段落没有空格".repeat(6));
    const columns = 12;
    const maxRows = 3;
    const expanded = expandTranscriptRows([entry], { columns });
    for (let offset = 0; offset <= expanded.rows.length - maxRows; offset += 1) {
      const window = windowDisplayRows(expanded.rows, maxRows, offset);
      const layout = buildTranscriptLayout([entry], { columns, maxRows, offsetLines: offset });
      const expectedTexts: string[] = [];
      if (window.hiddenAbove > 0) expectedTexts.push(formatHiddenHint(window.hiddenAbove, "above", columns));
      expectedTexts.push(...window.rows.map((row) => row.text));
      if (window.hiddenBelow > 0) expectedTexts.push(formatHiddenHint(window.hiddenBelow, "below", columns));
      expect(layout.rows.map((row) => row.cells.map((cell) => cell.char).join(""))).toEqual(expectedTexts);
    }
  });

  it("copies full characters when selecting across wrapped rows in a scrolled window", () => {
    const text = "abcdefghijklmnopqrstuvwxyz";
    const entry = agent("a", text);
    const columns = 10;
    const expanded = expandTranscriptRows([entry], { columns });
    expect(expanded.rows.map((row) => row.text)).toEqual([
      "  abcdefgh",
      "ijklmnopqr",
      "stuvwxyz",
    ]);
    // Scrolled to offset 0 (budget 2): rows [ijklmnopqr, stuvwxyz] plus hint above.
    const layout = buildTranscriptLayout([entry], { columns, maxRows: 2, offsetLines: 0 });
    // Row 1 is the above hint; content starts at row 2.
    const hint = layout.rows[0]!;
    expect(hint.cells.every((cell) => cell.anchor === null)).toBe(true);
    // Select from the first visible source character through the end of row 3.
    expect(selectionText(layout, { row: 2, col: 1 }, { row: 3, col: 8 })).toBe("ijklmnopqrstuvwxyz");
    // Selecting the middle of a wrapped row maps to the exact source offsets.
    expect(screenToAnchor(layout, { row: 2, col: 4 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 11,
    });
    expect(selectionText(layout, { row: 2, col: 4 }, { row: 3, col: 2 })).toBe("lmnopqrst");
  });
});

describe("mouse drag selection state machine", () => {
  it("anchors on left press, extends on motion, and finishes on release", () => {
    const pressed = reduceDragSelection(IDLE_DRAG_SELECTION, { button: 0, x: 3, y: 1, kind: "press" });
    expect(pressed).toEqual({
      phase: "dragging",
      anchor: { row: 1, col: 3 },
      current: { row: 1, col: 3 },
    });

    const dragged = reduceDragSelection(pressed, { button: 32, x: 5, y: 2, kind: "press" });
    expect(dragged).toEqual({
      phase: "dragging",
      anchor: { row: 1, col: 3 },
      current: { row: 2, col: 5 },
    });

    const released = reduceDragSelection(dragged, { button: 0, x: 6, y: 2, kind: "release" });
    expect(released).toEqual({
      phase: "done",
      anchor: { row: 1, col: 3 },
      current: { row: 2, col: 6 },
    });

    expect(reduceDragSelection(released, { button: 0, x: 1, y: 1, kind: "press" })).toEqual({
      phase: "dragging",
      anchor: { row: 1, col: 1 },
      current: { row: 1, col: 1 },
    });
  });

  it("ignores wheel events, non-left buttons, and stray motion/release", () => {
    expect(reduceDragSelection(IDLE_DRAG_SELECTION, { button: 64, x: 1, y: 1, kind: "press" })).toBe(IDLE_DRAG_SELECTION);
    expect(reduceDragSelection(IDLE_DRAG_SELECTION, { button: 65, x: 1, y: 1, kind: "press" })).toBe(IDLE_DRAG_SELECTION);
    expect(reduceDragSelection(IDLE_DRAG_SELECTION, { button: 1, x: 1, y: 1, kind: "press" })).toBe(IDLE_DRAG_SELECTION);
    expect(reduceDragSelection(IDLE_DRAG_SELECTION, { button: 2, x: 1, y: 1, kind: "press" })).toBe(IDLE_DRAG_SELECTION);
    expect(reduceDragSelection(IDLE_DRAG_SELECTION, { button: 33, x: 1, y: 1, kind: "press" })).toBe(IDLE_DRAG_SELECTION);
    expect(reduceDragSelection(IDLE_DRAG_SELECTION, { button: 34, x: 1, y: 1, kind: "press" })).toBe(IDLE_DRAG_SELECTION);
    expect(reduceDragSelection(IDLE_DRAG_SELECTION, { button: 32, x: 1, y: 1, kind: "press" })).toBe(IDLE_DRAG_SELECTION);
    expect(reduceDragSelection(IDLE_DRAG_SELECTION, { button: 0, x: 1, y: 1, kind: "release" })).toBe(IDLE_DRAG_SELECTION);

    const dragging = reduceDragSelection(IDLE_DRAG_SELECTION, { button: 0, x: 2, y: 1, kind: "press" });
    expect(reduceDragSelection(dragging, { button: 64, x: 4, y: 1, kind: "press" })).toBe(dragging);
    expect(reduceDragSelection(dragging, { button: 2, x: 4, y: 1, kind: "press" })).toBe(dragging);
    expect(reduceDragSelection(dragging, { button: 2, x: 4, y: 1, kind: "release" })).toBe(dragging);
  });

  it("integrates with parsed SGR sequences and drives selectionText", () => {
    const layout = buildTranscriptLayout([agent("a", "hello world")], { columns: 9 });
    const press = parseMouseSequence("[<0;3;1M")!;
    const motion = parseMouseSequence("[<32;5;2M")!;
    const release = parseMouseSequence("[<0;5;2m")!;

    let state = reduceDragSelection(IDLE_DRAG_SELECTION, press);
    state = reduceDragSelection(state, motion);
    expect(state.phase).toBe("dragging");
    expect(selectionText(layout, state.anchor!, state.current!)).toBe("hello world");

    state = reduceDragSelection(state, release);
    expect(state.phase).toBe("done");
    expect(state.anchor).toEqual({ row: 1, col: 3 });
    expect(state.current).toEqual({ row: 2, col: 5 });
    expect(selectionText(layout, state.anchor!, state.current!)).toBe("hello world");
  });
});

function anchor(
  entryIndex: number,
  offset: number,
  part: SelectionAnchor["part"] = "text",
  partIndex = 0,
): SelectionAnchor {
  return { entryIndex, part, partIndex, offset };
}

describe("keyboard caret movement", () => {
  it("moves one character at a time and clamps at both ends", () => {
    const layout = buildTranscriptLayout([agent("a", "hello")], { columns: 20 });
    const start = anchor(0, 0);
    expect(moveRight(layout, start)).toEqual(anchor(0, 1));
    const twice = moveRight(layout, moveRight(layout, start)!)!;
    expect(twice).toEqual(anchor(0, 2));
    expect(moveLeft(layout, twice)).toEqual(anchor(0, 1));
    expect(moveLeft(layout, anchor(0, 0))).toEqual(anchor(0, 0));
    const end = moveRight(layout, anchor(0, 5))!;
    expect(end).toEqual(anchor(0, 5));
    expect(moveLeft(layout, end)).toEqual(anchor(0, 4));
    expect(entryStartAnchor(layout, 0)).toEqual(anchor(0, 0));
    expect(entryEndAnchor(layout, 0)).toEqual(anchor(0, 5));
    expect(entryAnchorBounds(layout, 0)).toEqual({ start: anchor(0, 0), end: anchor(0, 5) });
    expect(entryAnchorBounds(layout, 1)).toBeNull();
    expect(entryStartAnchor(layout, 1)).toBeNull();
    expect(entryEndAnchor(layout, 1)).toBeNull();
  });

  it("moves by grapheme over CJK, emoji, and combining marks", () => {
    const cjk = buildTranscriptLayout([agent("a", "你好世界")], { columns: 6 });
    expect(moveRight(cjk, anchor(0, 0))).toEqual(anchor(0, 1));
    expect(moveRight(cjk, anchor(0, 1))).toEqual(anchor(0, 2));
    expect(moveLeft(cjk, anchor(0, 1))).toEqual(anchor(0, 0));
    expect(selectionTextFromAnchors(cjk, anchor(0, 0), anchor(0, 1))).toBe("你");
    expect(selectionTextFromAnchors(cjk, anchor(0, 0), anchor(0, 2))).toBe("你好");

    const emoji = buildTranscriptLayout([agent("a", "a😀e\u0301b")], { columns: 40 });
    // UTF-16 offsets: a=0, 😀=1 (len 2), e+combining=3 (len 2), b=5.
    expect(moveRight(emoji, anchor(0, 0))).toEqual(anchor(0, 1));
    expect(moveRight(emoji, anchor(0, 1))).toEqual(anchor(0, 3));
    expect(moveRight(emoji, anchor(0, 3))).toEqual(anchor(0, 5));
    expect(moveRight(emoji, anchor(0, 5))).toEqual(anchor(0, 6));
    expect(moveLeft(emoji, anchor(0, 6))).toEqual(anchor(0, 5));
    expect(moveLeft(emoji, anchor(0, 5))).toEqual(anchor(0, 3));
    expect(moveLeft(emoji, anchor(0, 3))).toEqual(anchor(0, 1));
    expect(moveLeft(emoji, anchor(0, 1))).toEqual(anchor(0, 0));
    expect(selectionTextFromAnchors(emoji, anchor(0, 1), anchor(0, 3))).toBe("😀");
    expect(selectionTextFromAnchors(emoji, anchor(0, 3), anchor(0, 5))).toBe("e\u0301");
  });

  it("moves across entry, part, empty-line, and truncated-region boundaries", () => {
    const entries = buildTranscriptLayout([agent("a", "ab"), user("u", "cd")], { columns: 20 });
    expect(moveRight(entries, anchor(0, 2))).toEqual(anchor(1, 0));
    expect(moveLeft(entries, anchor(1, 0))).toEqual(anchor(0, 2));
    expect(selectionTextFromAnchors(entries, anchor(0, 1), anchor(1, 1))).toBe("b\nc");

    const detailed = buildTranscriptLayout(
      [user("u", "hi", { details: ["detail"] })],
      { columns: 40 },
    );
    expect(moveRight(detailed, anchor(0, 2))).toEqual(anchor(0, 0, "details", 0));
    expect(moveRight(detailed, anchor(0, 0, "details", 0))).toEqual(anchor(0, 1, "details", 0));
    expect(moveLeft(detailed, anchor(0, 0, "details", 0))).toEqual(anchor(0, 2));
    expect(selectionTextFromAnchors(detailed, anchor(0, 1), anchor(0, 1, "details", 0))).toBe("i\nd");

    const multiline = buildTranscriptLayout([agent("a", "a\n\nb")], { columns: 20 });
    expect(moveRight(multiline, anchor(0, 0))).toEqual(anchor(0, 1));
    expect(moveRight(multiline, anchor(0, 1))).toEqual(anchor(0, 2));
    expect(moveRight(multiline, anchor(0, 2))).toEqual(anchor(0, 3));
    expect(moveRight(multiline, anchor(0, 3))).toEqual(anchor(0, 4));
    expect(moveLeft(multiline, anchor(0, 3))).toEqual(anchor(0, 2));
    expect(selectionTextFromAnchors(multiline, anchor(0, 0), anchor(0, 4))).toBe("a\n\nb");
    expect(selectionTextFromAnchors(multiline, anchor(0, 0), anchor(0, 3))).toBe("a\n");

    const clipped = buildTranscriptLayout(
      [agent("a", "0123456789abcdefghij")],
      { columns: 10, maxRows: 2, offsetLines: 0 },
    );
    // Rows: hidden-above hint, "89abcdefgh", "ij" -> visible source range [8, 20).
    expect(rowText(clipped, 1)).toBe(formatHiddenHint(1, "above", 10));
    expect(moveRight(clipped, anchor(0, 8))).toEqual(anchor(0, 9));
    expect(moveRight(clipped, anchor(0, 19))).toEqual(anchor(0, 20));
    expect(moveRight(clipped, anchor(0, 20))).toEqual(anchor(0, 20));
    expect(moveLeft(clipped, anchor(0, 8))).toEqual(anchor(0, 8));
    expect(entryStartAnchor(clipped, 0)).toEqual(anchor(0, 8));
    expect(entryEndAnchor(clipped, 0)).toEqual(anchor(0, 20));

    const headTruncated = buildTranscriptLayout(
      [agent("a", "line1\nline2\nline3\nline4")],
      { columns: 20, maxRows: 2, offsetLines: 0 },
    );
    expect(entryStartAnchor(headTruncated, 0)).toEqual(anchor(0, 12));
    expect(entryEndAnchor(headTruncated, 0)).toEqual(anchor(0, 23));
    expect(moveLeft(headTruncated, anchor(0, 12))).toEqual(anchor(0, 12));
    expect(selectionTextFromAnchors(headTruncated, anchor(0, 12), anchor(0, 23))).toBe("line3\nline4");

    const sliced = buildTranscriptLayout(
      [agent("a", "l0\nl1\nl2\nl3\nl4")],
      { columns: 20, maxRows: 3, offsetLines: 1 },
    );
    expect(moveRight(sliced, anchor(0, 8))).toEqual(anchor(0, 9));
    expect(selectionTextFromAnchors(sliced, anchor(0, 6), anchor(0, 11))).toBe("l2\nl3");
  });

  it("handles empty entries and empty layouts", () => {
    const layout = buildTranscriptLayout(
      [agent("a", "a"), user("u", ""), agent("b", "b")],
      { columns: 20 },
    );
    expect(layout.rows).toHaveLength(3);
    expect(moveRight(layout, anchor(0, 1))).toEqual(anchor(1, 0));
    expect(moveRight(layout, anchor(1, 0))).toEqual(anchor(2, 0));
    expect(entryAnchorBounds(layout, 1)).toEqual({ start: anchor(1, 0), end: anchor(1, 0) });
    expect(selectionTextFromAnchors(layout, anchor(0, 0), anchor(2, 1))).toBe("a\n\nb");

    const empty = buildTranscriptLayout([], { columns: 20 });
    expect(moveLeft(empty, anchor(0, 0))).toBeNull();
    expect(moveRight(empty, anchor(0, 0))).toBeNull();
    expect(entryAnchorBounds(empty, 0)).toBeNull();
    expect(selectionTextFromAnchors(empty, anchor(0, 0), anchor(0, 1))).toBe("");
    expect(selectionHighlightRows(empty, anchor(0, 0), anchor(0, 1))).toEqual([]);
    expect(reduceKeyboardSelection(IDLE_KEYBOARD_SELECTION, { direction: "right", extend: true }, empty))
      .toBe(IDLE_KEYBOARD_SELECTION);
  });
});

describe("anchor range normalization and text", () => {
  it("compares anchors in reading order across entries and parts", () => {
    expect(compareSelectionAnchors(anchor(0, 2), anchor(1, 0))).toBeLessThan(0);
    expect(compareSelectionAnchors(anchor(0, 0, "text"), anchor(0, 0, "details"))).toBeLessThan(0);
    expect(compareSelectionAnchors(anchor(0, 0, "details", 0), anchor(0, 0, "details", 1))).toBeLessThan(0);
    expect(compareSelectionAnchors(anchor(0, 0, "details"), anchor(0, 0, "output"))).toBeLessThan(0);
    expect(compareSelectionAnchors(anchor(0, 1), anchor(0, 1))).toBe(0);
    expect(normalizeSelectionAnchors(anchor(1, 2), anchor(0, 1))).toEqual({
      start: anchor(0, 1),
      end: anchor(1, 2),
    });
  });

  it("returns reading-order text for forward and reverse anchor ranges", () => {
    const layout = buildTranscriptLayout([agent("a", "alpha"), user("u", "beta")], { columns: 20 });
    const forward = selectionTextFromAnchors(layout, anchor(0, 1), anchor(1, 2));
    const reverse = selectionTextFromAnchors(layout, anchor(1, 2), anchor(0, 1));
    expect(forward).toBe("lpha\nbe");
    expect(reverse).toBe(forward);

    const empty = selectionTextFromAnchors(layout, anchor(0, 1), anchor(0, 1));
    expect(empty).toBe("");

    const tool: TuiEntry = {
      id: "t",
      kind: "tool_call",
      title: "read_file",
      text: "",
      status: "ok",
      summary: "prompt.txt",
      details: ["+line"],
      outputLines: ["out"],
      expanded: true,
    };
    const toolLayout = buildTranscriptLayout([tool], { columns: 40 });
    expect(selectionTextFromAnchors(toolLayout, entryStartAnchor(toolLayout, 0)!, entryEndAnchor(toolLayout, 0)!))
      .toBe("✓ Called read_file prompt.txt ▾\n+line\nout");
  });
});

describe("keyboard selection highlight", () => {
  it("marks source cells selected and chrome cells unselected", () => {
    const layout = buildTranscriptLayout([agent("a", "hello")], { columns: 20 });
    const rows = selectionHighlightRows(layout, anchor(0, 1), anchor(0, 3));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.cells.map((item) => [item.cell.char, item.selected])).toEqual([
      [" ", false],
      [" ", false],
      ["h", false],
      ["e", true],
      ["l", true],
      ["l", false],
      ["o", false],
    ]);
    expect(selectionHighlightRows(layout, anchor(0, 3), anchor(0, 1))[0]!.cells.map((item) => item.selected))
      .toEqual(rows[0]!.cells.map((item) => item.selected));
    expect(selectionHighlightRows(layout, null, null).flatMap((row) => row.cells).every((item) => !item.selected))
      .toBe(true);
    expect(selectionHighlightRows(layout, anchor(0, 0), anchor(0, 0)).flatMap((row) => row.cells).every((item) => !item.selected))
      .toBe(true);
  });

  it("marks double-width glyphs once and leaves other rows unselected", () => {
    const layout = buildTranscriptLayout([agent("a", "你好世界")], { columns: 6 });
    const rows = selectionHighlightRows(layout, anchor(0, 0), anchor(0, 1));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.cells.map((item) => [item.cell.char, item.cell.width, item.selected])).toEqual([
      [" ", 1, false],
      [" ", 1, false],
      ["你", 2, true],
      ["好", 2, false],
    ]);
    expect(rows[1]!.cells.map((item) => item.selected)).toEqual([false, false]);

    const emoji = buildTranscriptLayout([agent("a", "a😀b")], { columns: 20 });
    const emojiRows = selectionHighlightRows(emoji, anchor(0, 1), anchor(0, 3));
    expect(emojiRows[0]!.cells.map((item) => [item.cell.char, item.cell.width, item.selected])).toEqual([
      [" ", 1, false],
      [" ", 1, false],
      ["a", 1, false],
      ["😀", 2, true],
      ["b", 1, false],
    ]);
  });

  it("never highlights ellipsis, hint, or chrome cells", () => {
    const clipped = buildTranscriptLayout(
      [agent("a", "0123456789abcdefghij")],
      { columns: 10, maxRows: 2, offsetLines: 0 },
    );
    const rows = selectionHighlightRows(clipped, anchor(0, 8), anchor(0, 12));
    // Row 1 is the chrome hint: no anchors and never selected.
    expect(rows[0]!.cells.every((item) => item.cell.anchor === null && !item.selected)).toBe(true);
    expect(rows[1]!.cells.filter((item) => item.selected).map((item) => item.cell.char).join("")).toBe("89ab");
    expect(rows[2]!.cells.every((item) => !item.selected)).toBe(true);

    const headTruncated = buildTranscriptLayout(
      [agent("a", "line1\nline2\nline3\nline4")],
      { columns: 20, maxRows: 2, offsetLines: 0 },
    );
    const truncatedRows = selectionHighlightRows(headTruncated, anchor(0, 12), anchor(0, 23));
    expect(truncatedRows[0]!.cells.every((item) => !item.selected)).toBe(true);
    expect(truncatedRows[1]!.cells.filter((item) => item.selected).map((item) => item.cell.char).join(""))
      .toBe("line3");
    expect(truncatedRows[2]!.cells.filter((item) => item.selected).map((item) => item.cell.char).join(""))
      .toBe("line4");

    const emptyLayout = buildTranscriptLayout(
      [agent("a", "a"), user("u", ""), agent("b", "b")],
      { columns: 20 },
    );
    const spanned = selectionHighlightRows(emptyLayout, anchor(0, 0), anchor(2, 1));
    expect(spanned[1]!.cells.every((item) => !item.selected)).toBe(true);
  });
});

describe("keyboard selection reducer", () => {
  it("anchors on first Shift+arrow and keeps anchor fixed while moving focus", () => {
    const layout = buildTranscriptLayout([agent("a", "hello")], { columns: 20 });
    const start = anchor(0, 0);

    const first = reduceKeyboardSelection(
      IDLE_KEYBOARD_SELECTION,
      { direction: "right", extend: true, cursor: start },
      layout,
    );
    expect(first).toEqual({ anchor: anchor(0, 0), focus: anchor(0, 1) });
    expect(selectionTextFromAnchors(layout, first.anchor!, first.focus!)).toBe("h");

    const second = reduceKeyboardSelection(first, { direction: "right", extend: true }, layout);
    expect(second).toEqual({ anchor: anchor(0, 0), focus: anchor(0, 2) });
    expect(selectionTextFromAnchors(layout, second.anchor!, second.focus!)).toBe("he");

    const back = reduceKeyboardSelection(second, { direction: "left", extend: true }, layout);
    expect(back).toEqual({ anchor: anchor(0, 0), focus: anchor(0, 1) });
    expect(selectionTextFromAnchors(layout, back.anchor!, back.focus!)).toBe("h");

    const collapsed = reduceKeyboardSelection(back, { direction: "left", extend: true }, layout);
    expect(collapsed).toEqual({ anchor: anchor(0, 0), focus: anchor(0, 0) });
    expect(selectionTextFromAnchors(layout, collapsed.anchor!, collapsed.focus!)).toBe("");
  });

  it("starts from the focused entry start or current cursor when no selection exists", () => {
    const layout = buildTranscriptLayout([agent("a", "hello"), user("u", "world")], { columns: 20 });

    const fromEntry = reduceKeyboardSelection(
      IDLE_KEYBOARD_SELECTION,
      { direction: "right", extend: true, entryIndex: 1 },
      layout,
    );
    expect(fromEntry).toEqual({ anchor: anchor(1, 0), focus: anchor(1, 1) });
    expect(selectionTextFromAnchors(layout, fromEntry.anchor!, fromEntry.focus!)).toBe("w");

    const fromCursorLeft = reduceKeyboardSelection(
      IDLE_KEYBOARD_SELECTION,
      { direction: "left", extend: true, cursor: anchor(0, 3) },
      layout,
    );
    expect(fromCursorLeft).toEqual({ anchor: anchor(0, 3), focus: anchor(0, 2) });
    expect(selectionTextFromAnchors(layout, fromCursorLeft.anchor!, fromCursorLeft.focus!)).toBe("l");

    const clamped = reduceKeyboardSelection(
      IDLE_KEYBOARD_SELECTION,
      { direction: "left", extend: true, entryIndex: 0 },
      layout,
    );
    expect(clamped).toEqual({ anchor: anchor(0, 0), focus: anchor(0, 0) });
    expect(selectionTextFromAnchors(layout, clamped.anchor!, clamped.focus!)).toBe("");
  });

  it("moves a caret without extending and crosses entry boundaries", () => {
    const layout = buildTranscriptLayout([agent("a", "ab"), user("u", "cd")], { columns: 20 });
    const selected = { anchor: anchor(0, 0), focus: anchor(0, 2) };
    const collapsed = reduceKeyboardSelection(selected, { direction: "right", extend: false }, layout);
    expect(collapsed).toEqual({ anchor: null, focus: anchor(1, 0) });

    const sameCaret = { anchor: null, focus: anchor(0, 2) };
    expect(reduceKeyboardSelection(sameCaret, { direction: "right", extend: false }, layout))
      .toEqual({ anchor: null, focus: anchor(1, 0) });

    const crossEntry = reduceKeyboardSelection(
      { anchor: null, focus: anchor(0, 2) },
      { direction: "right", extend: true },
      layout,
    );
    expect(crossEntry).toEqual({ anchor: anchor(0, 2), focus: anchor(1, 0) });
    expect(selectionTextFromAnchors(layout, crossEntry.anchor!, crossEntry.focus!)).toBe("");

    const extendedAgain = reduceKeyboardSelection(crossEntry, { direction: "right", extend: true }, layout);
    expect(extendedAgain).toEqual({ anchor: anchor(0, 2), focus: anchor(1, 1) });
    expect(selectionTextFromAnchors(layout, extendedAgain.anchor!, extendedAgain.focus!)).toBe("c");
  });
});

describe("keyboard anchor selection parity with existing mouse selection", () => {
  it("matches selectionText for single-line, multi-entry, wrapped, CJK, and detail layouts", () => {
    const single = buildTranscriptLayout([agent("a", "hello")], { columns: 20 });
    const singleStart = screenToAnchor(single, { row: 1, col: 3 })!;
    const singleEnd = screenToAnchor(single, { row: 1, col: 5 })!;
    expect(selectionTextFromAnchors(single, singleStart, moveRight(single, singleEnd)!))
      .toBe(selectionText(single, { row: 1, col: 3 }, { row: 1, col: 5 }));
    expect(selectionTextFromAnchors(single, singleStart, moveRight(single, singleEnd)!)).toBe("hel");

    const multi = buildTranscriptLayout([agent("a", "alpha"), user("u", "beta")], { columns: 20 });
    const multiStart = screenToAnchor(multi, { row: 1, col: 3 })!;
    const multiEnd = screenToAnchor(multi, { row: 2, col: 5 })!;
    expect(selectionTextFromAnchors(multi, multiStart, moveRight(multi, multiEnd)!))
      .toBe(selectionText(multi, { row: 1, col: 3 }, { row: 2, col: 5 }));
    expect(selectionTextFromAnchors(multi, multiStart, moveRight(multi, multiEnd)!)).toBe("alpha\nbet");

    const wrapped = buildTranscriptLayout([agent("a", "hello world")], { columns: 9 });
    const wrappedStart = screenToAnchor(wrapped, { row: 1, col: 3 })!;
    const wrappedEnd = screenToAnchor(wrapped, { row: 2, col: 5 })!;
    expect(selectionTextFromAnchors(wrapped, wrappedStart, moveRight(wrapped, wrappedEnd)!))
      .toBe(selectionText(wrapped, { row: 1, col: 3 }, { row: 2, col: 5 }));
    expect(selectionTextFromAnchors(wrapped, wrappedStart, moveRight(wrapped, wrappedEnd)!)).toBe("hello world");

    const cjk = buildTranscriptLayout([agent("a", "你好世界")], { columns: 6 });
    const cjkStart = screenToAnchor(cjk, { row: 1, col: 3 })!;
    const cjkEnd = screenToAnchor(cjk, { row: 2, col: 2 })!;
    expect(selectionTextFromAnchors(cjk, cjkStart, moveRight(cjk, cjkEnd)!))
      .toBe(selectionText(cjk, { row: 1, col: 3 }, { row: 2, col: 2 }));
    expect(selectionTextFromAnchors(cjk, cjkStart, moveRight(cjk, cjkEnd)!)).toBe("你好世");

    const detailText = "[1 image attached]";
    const detailed = buildTranscriptLayout(
      [user("u", "hi", { details: [detailText] })],
      { columns: 40 },
    );
    const detailStart = screenToAnchor(detailed, { row: 1, col: 3 })!;
    const detailEnd = screenToAnchor(detailed, { row: 2, col: 4 + detailText.length })!;
    expect(selectionTextFromAnchors(detailed, detailStart, moveRight(detailed, detailEnd)!))
      .toBe(selectionText(detailed, { row: 1, col: 3 }, { row: 2, col: 4 + detailText.length }));
    expect(selectionTextFromAnchors(detailed, detailStart, moveRight(detailed, detailEnd)!))
      .toBe(`hi\n${detailText}`);
  });
});
