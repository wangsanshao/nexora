import { describe, expect, it } from "vitest";

import { entryLineCount, windowTranscriptByLines } from "../../src/tui/app.js";
import { parseMouseSequence } from "../../src/tui/mouse.js";
import {
  buildTranscriptLayout,
  IDLE_DRAG_SELECTION,
  reduceDragSelection,
  screenToAnchor,
  selectionText,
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
  ])("matches windowTranscriptByLines layout for %o", ({ columns, maxRows, offsetLines }) => {
    const layout = buildTranscriptLayout(entries, { columns, maxRows, offsetLines });
    const visible = windowTranscriptByLines(entries, maxRows, columns, offsetLines);
    const expected = visible.reduce((sum, entry) => sum + entryLineCount(entry, columns), 0);
    expect(layout.rows).toHaveLength(expected);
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

describe("truncation", () => {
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

  it("clips an over-wide line to the row budget without exposing hidden text", () => {
    const entry = agent("a", "0123456789abcdefghij");
    const layout = buildTranscriptLayout([entry], { columns: 10, maxRows: 2, offsetLines: 0 });
    const visible = windowTranscriptByLines([entry], 2, 10, 0);
    const expectedRows = visible.reduce((sum, item) => sum + entryLineCount(item, 10), 0);
    expect(layout.rows).toHaveLength(expectedRows);
    expect(layout.rows).toHaveLength(1);
    expect(rowText(layout, 1)).toBe("  0123456…");

    expect(screenToAnchor(layout, { row: 1, col: 3 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 0,
    });
    // The ellipsis cell is chrome and snaps to the end boundary of the kept prefix.
    expect(layout.rows[0]!.cells.at(-1)?.anchor).toBeNull();
    expect(screenToAnchor(layout, { row: 1, col: 10 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 7,
    });
    expect(selectionText(layout, { row: 1, col: 3 }, { row: 1, col: 10 })).toBe("0123456");
    expect(selectionText(layout, { row: 1, col: 3 }, { row: 1, col: 40 })).toBe("0123456");
  });

  it("renders a head-truncated entry with a chrome hint and maps kept source lines", () => {
    const entry = agent("a", "line1\nline2\nline3\nline4");
    const layout = buildTranscriptLayout([entry], { columns: 20, maxRows: 2, offsetLines: 0 });
    const visible = windowTranscriptByLines([entry], 2, 20, 0);
    const expectedRows = visible.reduce((sum, item) => sum + entryLineCount(item, 20), 0);
    expect(layout.rows).toHaveLength(expectedRows);
    expect(layout.rows).toHaveLength(2);
    expect(rowText(layout, 1)).toBe("  … 3 lines hidden");
    expect(rowText(layout, 2)).toBe("line4");

    expect(screenToAnchor(layout, { row: 1, col: 1 })).toBeNull();
    expect(screenToAnchor(layout, { row: 2, col: 1 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 18,
    });
    expect(selectionText(layout, { row: 2, col: 1 }, { row: 2, col: 5 })).toBe("line4");
    expect(selectionText(layout, { row: 1, col: 1 }, { row: 2, col: 5 })).toBe("line4");
  });

  it("slices the middle of a tall entry with hints above and hidden tail below", () => {
    const entry = agent("a", "l0\nl1\nl2\nl3\nl4");
    const layout = buildTranscriptLayout([entry], { columns: 20, maxRows: 3, offsetLines: 1 });
    const visible = windowTranscriptByLines([entry], 3, 20, 1);
    const expectedRows = visible.reduce((sum, item) => sum + entryLineCount(item, 20), 0);
    expect(layout.rows).toHaveLength(expectedRows);
    expect(layout.rows).toHaveLength(3);
    expect(rowText(layout, 1)).toBe("  … 2 lines hidden");
    expect(rowText(layout, 2)).toBe("l2");
    expect(rowText(layout, 3)).toBe("l3");

    expect(screenToAnchor(layout, { row: 2, col: 1 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 6,
    });
    expect(screenToAnchor(layout, { row: 3, col: 2 })).toEqual({
      entryIndex: 0,
      part: "text",
      partIndex: 0,
      offset: 10,
    });
    expect(selectionText(layout, { row: 2, col: 1 }, { row: 3, col: 2 })).toBe("l2\nl3");
  });

  it("truncates an expanded tool's output with an indented chrome hint", () => {
    const tool: TuiEntry = {
      id: "t",
      kind: "tool_call",
      title: "run",
      text: "",
      summary: "cmd",
      outputLines: ["o1", "o2", "o3", "o4"],
      expanded: true,
    };
    const layout = buildTranscriptLayout([tool], { columns: 20, maxRows: 3, offsetLines: 0 });
    const visible = windowTranscriptByLines([tool], 3, 20, 0);
    const expectedRows = visible.reduce((sum, item) => sum + entryLineCount(item, 20), 0);
    expect(layout.rows).toHaveLength(expectedRows);
    expect(layout.rows).toHaveLength(3);
    expect(rowText(layout, 2)).toBe("    … 3 lines hidden");
    expect(rowText(layout, 3)).toBe("    o4");
    expect(screenToAnchor(layout, { row: 2, col: 1 })).toBeNull();
    expect(screenToAnchor(layout, { row: 3, col: 5 })).toEqual({
      entryIndex: 0,
      part: "output",
      partIndex: 3,
      offset: 0,
    });
    expect(selectionText(layout, { row: 3, col: 5 }, { row: 3, col: 6 })).toBe("o4");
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
