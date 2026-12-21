import { describe, expect, it } from "vitest";

import {
  composerBorderState,
  composerLines,
  composerPointToOffset,
  composerSelectionFromDrag,
  composerSelectionFromPoints,
  composerSelectionLines,
  composerSelectionRange,
  CURSOR_BLINK_HALF_PERIOD_MS,
  cursorColumn,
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
  nextBoundary,
  prevBoundary,
  reduceComposerDragSelection,
  selectedComposerText,
  type ComposerState,
} from "../../src/tui/composer.js";
import { parseMouseSequence } from "../../src/tui/mouse.js";

describe("grapheme boundaries", () => {
  it("steps over ASCII characters one at a time", () => {
    expect(prevBoundary("abc", 1)).toBe(0);
    expect(nextBoundary("abc", 1)).toBe(2);
  });

  it("treats a wide CJK glyph as a single boundary", () => {
    expect(nextBoundary("你好", 0)).toBe(1);
    expect(prevBoundary("你好", 2)).toBe(1);
  });

  it("never splits a surrogate-pair emoji", () => {
    expect(nextBoundary("🙂a", 0)).toBe(2);
    expect(prevBoundary("a🙂", 3)).toBe(1);
  });

  it("never splits a combining sequence", () => {
    // "e" + combining acute accent is one grapheme.
    expect(nextBoundary("e\u0301x", 0)).toBe(2);
    expect(prevBoundary("xe\u0301", 3)).toBe(1);
  });

  it("treats a ZWJ emoji sequence as one grapheme", () => {
    const family = "👨‍👩‍👧"; // single grapheme, multiple code points
    expect(nextBoundary(`x${family}y`, 1)).toBe(1 + family.length);
  });
});

describe("editing", () => {
  it("inserts at the cursor and advances past the input", () => {
    expect(insertText(fromText("ab"), "X")).toEqual({ text: "abX", cursor: 3 });
    const state = { text: "ab", cursor: 1 };
    expect(insertText(state, "X")).toEqual({ text: "aXb", cursor: 2 });
  });

  it("deletes the grapheme before the cursor", () => {
    expect(deleteBefore({ text: "ab", cursor: 2 })).toEqual({ text: "a", cursor: 1 });
    // Emoji is deleted whole, not as two code units.
    expect(deleteBefore({ text: "a🙂", cursor: 3 })).toEqual({ text: "a", cursor: 1 });
    expect(deleteBefore({ text: "ab", cursor: 0 })).toEqual({ text: "ab", cursor: 0 });
  });

  it("deletes the grapheme after the cursor", () => {
    expect(deleteAfter({ text: "ab", cursor: 0 })).toEqual({ text: "b", cursor: 0 });
    expect(deleteAfter({ text: "🙂a", cursor: 0 })).toEqual({ text: "a", cursor: 0 });
    expect(deleteAfter({ text: "ab", cursor: 2 })).toEqual({ text: "ab", cursor: 2 });
  });

  it("moves left and right by grapheme", () => {
    expect(moveLeft({ text: "你好", cursor: 2 })).toEqual({ text: "你好", cursor: 1 });
    expect(moveRight({ text: "你好", cursor: 1 })).toEqual({ text: "你好", cursor: 2 });
  });
});

describe("line navigation", () => {
  it("locates the cursor line and display column", () => {
    const text = "ab\ncd";
    expect(cursorLineIndex(text, 0)).toBe(0);
    expect(cursorLineIndex(text, 4)).toBe(1);
    expect(cursorColumn(text, 1)).toBe(1);
    // CJK glyphs are two columns wide.
    expect(cursorColumn("你好", 2)).toBe(4);
  });

  it("moves to line start and end", () => {
    expect(moveLineStart({ text: "ab\ncd", cursor: 5 })).toEqual({ text: "ab\ncd", cursor: 3 });
    expect(moveLineEnd({ text: "ab\ncd", cursor: 1 })).toEqual({ text: "ab\ncd", cursor: 2 });
  });

  it("moves up and down across hard newlines, preserving the column", () => {
    const state = { text: "ab\ncd", cursor: 5 }; // end of "cd"
    expect(moveVertical(state, -1)).toEqual({ text: "ab\ncd", cursor: 2 });
    expect(moveVertical({ text: "ab\ncd", cursor: 1 }, 1)).toEqual({ text: "ab\ncd", cursor: 4 });
  });

  it("clamps the column to the end of a shorter line when moving vertically", () => {
    const state = { text: "abcd\nef", cursor: 4 }; // end of "abcd" (column 4)
    expect(moveVertical(state, 1)).toEqual({ text: "abcd\nef", cursor: 7 });
  });

  it("does not move vertically on a single line", () => {
    const state = { text: "abc", cursor: 1 };
    expect(moveVertical(state, 1)).toEqual(state);
    expect(moveVertical(state, -1)).toEqual(state);
  });
});

describe("word movement", () => {
  it("moves to the start of the previous word", () => {
    expect(moveWordLeft({ text: "one two", cursor: 7 })).toEqual({ text: "one two", cursor: 4 });
  });

  it("moves to the end of the next word", () => {
    expect(moveWordRight({ text: "one two", cursor: 0 })).toEqual({ text: "one two", cursor: 3 });
  });

  it("deletes the previous word including its trailing space", () => {
    expect(deleteWordBefore({ text: "one two", cursor: 7 })).toEqual({ text: "one ", cursor: 4 });
  });
});

describe("kill commands", () => {
  it("deletes to the end of the line keeping the newline", () => {
    expect(deleteToLineEnd({ text: "ab\ncd", cursor: 1 })).toEqual({ text: "a\ncd", cursor: 1 });
  });

  it("deletes to the start of the line", () => {
    expect(deleteToLineStart({ text: "ab\ncd", cursor: 4 })).toEqual({ text: "ab\nd", cursor: 3 });
  });
});

describe("rendering", () => {
  it("places the cursor glyph on the right line and column", () => {
    expect(composerLines({ text: "ab\ncd", cursor: 1 }, "▌")).toEqual(["a▌b", "cd"]);
    expect(composerLines({ text: "ab\ncd", cursor: 4 }, "▌")).toEqual(["ab", "c▌d"]);
  });

  it("keeps CJK and emoji glyphs intact around the cursor", () => {
    expect(composerLines({ text: "你好", cursor: 1 }, "▌")).toEqual(["你▌好"]);
    expect(composerLines({ text: "🙂好", cursor: 2 }, "▌")).toEqual(["🙂▌好"]);
  });
});

describe("cursor glyph", () => {
  it("blinks on a time cadence when colour is on", () => {
    const p = CURSOR_BLINK_HALF_PERIOD_MS;
    expect(cursorGlyph(0, true)).toBe("▌");
    expect(cursorGlyph(p - 1, true)).toBe("▌");
    expect(cursorGlyph(p, true)).toBe(" ");
    expect(cursorGlyph(2 * p - 1, true)).toBe(" ");
    expect(cursorGlyph(2 * p, true)).toBe("▌");
  });

  it("degrades to a steady block when colour is off", () => {
    expect(cursorGlyph(0, false)).toBe("▌");
    expect(cursorGlyph(CURSOR_BLINK_HALF_PERIOD_MS, false)).toBe("▌");
    expect(cursorGlyph(5_000, false)).toBe("▌");
  });
});

describe("border state", () => {
  it("maps approval, unfocused and focused", () => {
    expect(composerBorderState(true, false)).toBe("approval");
    expect(composerBorderState(false, true)).toBe("unfocused");
    expect(composerBorderState(false, false)).toBe("focused");
  });
});

describe("composer selection model", () => {
  it("normalizes anchor/focus and extracts selected text", () => {
    const state = { text: "hello", cursor: 4, selection: { anchor: 4, focus: 1 } };
    expect(composerSelectionRange(state)).toEqual({ start: 1, end: 4 });
    expect(selectedComposerText(state)).toBe("ell");
    expect(selectedComposerText({ text: "hello", cursor: 0 })).toBe("");
    expect(composerSelectionRange({ text: "hello", cursor: 2, selection: { anchor: 2, focus: 2 } })).toBeNull();
  });

  it("snaps selection endpoints to grapheme boundaries", () => {
    const emoji = "a🙂b"; // a = 0..1, 🙂 = 1..3, b = 3..4
    const splitSurrogate = { text: emoji, cursor: 3, selection: { anchor: 0, focus: 2 } };
    expect(composerSelectionRange(splitSurrogate)).toEqual({ start: 0, end: 1 });
    expect(selectedComposerText(splitSurrogate)).toBe("a");
    const cjk = { text: "你好🙂", cursor: 0, selection: { anchor: 0, focus: 1 } };
    expect(selectedComposerText(cjk)).toBe("你");
  });

  it("extends and shrinks selection with Shift+Right/Left", () => {
    const base = { text: "abc", cursor: 1 };
    const right = extendSelectionRight(base);
    expect(right).toEqual({ text: "abc", cursor: 2, selection: { anchor: 1, focus: 2 } });
    expect(selectedComposerText(right)).toBe("b");
    const rightTwice = extendSelectionRight(right);
    expect(rightTwice.selection).toEqual({ anchor: 1, focus: 3 });
    expect(selectedComposerText(rightTwice)).toBe("bc");
    const leftOnce = extendSelectionLeft(rightTwice);
    expect(leftOnce.selection).toEqual({ anchor: 1, focus: 2 });
    expect(leftOnce.cursor).toBe(2);
    const collapsed = extendSelectionLeft(leftOnce);
    expect(collapsed).toEqual({ text: "abc", cursor: 1 });
    expect(collapsed.selection).toBeUndefined();
  });

  it("extends backwards with Shift+Left and shrinks with Shift+Right", () => {
    const base = { text: "abcd", cursor: 2 };
    const left = extendSelectionLeft(base);
    expect(left).toEqual({ text: "abcd", cursor: 1, selection: { anchor: 2, focus: 1 } });
    expect(selectedComposerText(left)).toBe("b");
    const leftTwice = extendSelectionLeft(left);
    expect(selectedComposerText(leftTwice)).toBe("ab");
    const rightOnce = extendSelectionRight(leftTwice);
    expect(rightOnce.selection).toEqual({ anchor: 2, focus: 1 });
    const collapsed = extendSelectionRight(rightOnce);
    expect(collapsed).toEqual({ text: "abcd", cursor: 2 });
    expect(collapsed.selection).toBeUndefined();
  });

  it("steps over CJK, emoji and combining sequences by grapheme", () => {
    const text = "a你🙂e\u0301";
    let state: ComposerState = { text, cursor: text.length };
    state = extendSelectionLeft(state);
    expect(selectedComposerText(state)).toBe("e\u0301");
    state = extendSelectionLeft(state);
    expect(selectedComposerText(state)).toBe("🙂e\u0301");
    state = extendSelectionLeft(state);
    expect(selectedComposerText(state)).toBe("你🙂e\u0301");
    state = extendSelectionLeft(state);
    expect(selectedComposerText(state)).toBe("a你🙂e\u0301");
    state = extendSelectionLeft(state);
    expect(state.selection).toEqual({ anchor: text.length, focus: 0 });
    for (const expected of ["你🙂e\u0301", "🙂e\u0301", "e\u0301", ""]) {
      state = extendSelectionRight(state);
      expect(selectedComposerText(state)).toBe(expected);
    }
    expect(state.selection).toBeUndefined();
    expect(state.cursor).toBe(text.length);
  });

  it("selects across hard newlines", () => {
    let state: ComposerState = { text: "ab\ncd", cursor: 4 };
    state = extendSelectionLeft(state);
    expect(selectedComposerText(state)).toBe("c");
    state = extendSelectionLeft(state);
    expect(selectedComposerText(state)).toBe("\nc");
    state = extendSelectionLeft(state);
    expect(selectedComposerText(state)).toBe("b\nc");
    state = extendSelectionLeft(state);
    expect(selectedComposerText(state)).toBe("ab\nc");
  });
});

describe("composer selection clearing and editing", () => {
  const selected: ComposerState = {
    text: "hello",
    cursor: 3,
    selection: { anchor: 1, focus: 3 },
  };

  it("clears selection on normal movement", () => {
    const moved = [
      moveLeft(selected),
      moveRight(selected),
      moveVertical(selected, -1),
      moveVertical(selected, 1),
      moveLineStart(selected),
      moveLineEnd(selected),
      moveWordLeft(selected),
      moveWordRight(selected),
    ];
    for (const next of moved) expect(next.selection).toBeUndefined();
  });

  it("replaces the selection on insert", () => {
    const next = insertText(selected, "XY");
    expect(next).toEqual({ text: "hXYlo", cursor: 3 });
    expect(next.selection).toBeUndefined();
    expect(insertText(selected, "")).toEqual({ text: "hlo", cursor: 1 });
  });

  it("deletes the selection on Backspace and Delete", () => {
    expect(deleteBefore(selected)).toEqual({ text: "hlo", cursor: 1 });
    expect(deleteAfter(selected)).toEqual({ text: "hlo", cursor: 1 });
  });

  it("clears selection on Ctrl kill commands while keeping their edits", () => {
    const word = { text: "one two", cursor: 7, selection: { anchor: 1, focus: 3 } };
    expect(deleteWordBefore(word)).toEqual({ text: "one ", cursor: 4 });
    const lineEnd = { text: "ab\ncd", cursor: 1, selection: { anchor: 1, focus: 2 } };
    expect(deleteToLineEnd(lineEnd)).toEqual({ text: "a\ncd", cursor: 1 });
    const lineStart = { text: "ab\ncd", cursor: 4, selection: { anchor: 1, focus: 2 } };
    expect(deleteToLineStart(lineStart)).toEqual({ text: "ab\nd", cursor: 3 });
    expect(deleteWordBefore({ text: "one", cursor: 0, selection: { anchor: 0, focus: 1 } }).selection).toBeUndefined();
  });
});

describe("composer selection rendering", () => {
  it("splits selected segments while keeping composerLines text", () => {
    const state: ComposerState = { text: "hello", cursor: 5, selection: { anchor: 1, focus: 4 } };
    const lines = composerSelectionLines(state, "▌");
    expect(lines.map((line) => line.text)).toEqual(composerLines(state, "▌"));
    expect(lines[0]!.segments).toEqual([
      { text: "h", selected: false },
      { text: "ell", selected: true },
      { text: "o▌", selected: false },
    ]);
  });

  it("keeps the cursor glyph unselected when a selection spans it", () => {
    const state: ComposerState = { text: "abcd", cursor: 2, selection: { anchor: 0, focus: 4 } };
    const lines = composerSelectionLines(state, "▌");
    expect(lines[0]!.text).toBe(composerLines(state, "▌")[0]);
    expect(lines[0]!.text).toBe("ab▌cd");
    expect(lines[0]!.segments).toEqual([
      { text: "ab", selected: true },
      { text: "▌", selected: false },
      { text: "cd", selected: true },
    ]);
  });

  it("highlights across explicit newlines", () => {
    const state: ComposerState = { text: "ab\ncd", cursor: 5, selection: { anchor: 1, focus: 5 } };
    const lines = composerSelectionLines(state, "▌");
    expect(lines.map((line) => line.text)).toEqual(composerLines(state, "▌"));
    expect(lines.map((line) => line.text)).toEqual(["ab", "cd▌"]);
    expect(lines[0]!.segments).toEqual([
      { text: "a", selected: false },
      { text: "b", selected: true },
    ]);
    expect(lines[1]!.segments).toEqual([
      { text: "cd", selected: true },
      { text: "▌", selected: false },
    ]);
  });

  it("keeps CJK and emoji graphemes whole in selection segments", () => {
    const state: ComposerState = { text: "你好🙂", cursor: 1, selection: { anchor: 0, focus: 6 } };
    const lines = composerSelectionLines(state, "▌");
    expect(lines[0]!.text).toBe("你▌好🙂");
    expect(lines[0]!.segments).toEqual([
      { text: "你", selected: true },
      { text: "▌", selected: false },
      { text: "好🙂", selected: true },
    ]);
  });
});

describe("composer mouse coordinate mapping", () => {
  it("maps prefix, explicit newline and cursor glyph columns to offsets", () => {
    const state: ComposerState = { text: "ab\ncd", cursor: 5 };
    const options = { columns: 10, prefixWidth: 2, cursorGlyphWidth: 1 };
    // Rendered rows: "> ab" and "cd▌".
    expect(composerPointToOffset(state, { row: 1, col: 1 }, options)).toBe(0);
    expect(composerPointToOffset(state, { row: 1, col: 2 }, options)).toBe(0);
    expect(composerPointToOffset(state, { row: 1, col: 3 }, options)).toBe(0);
    expect(composerPointToOffset(state, { row: 1, col: 4 }, options)).toBe(1);
    expect(composerPointToOffset(state, { row: 2, col: 1 }, options)).toBe(3);
    expect(composerPointToOffset(state, { row: 2, col: 2 }, options)).toBe(4);
    expect(composerPointToOffset(state, { row: 2, col: 3 }, options)).toBe(5);
    expect(composerPointToOffset(state, { row: 2, col: 9 }, options)).toBe(5);
    expect(composerPointToOffset(state, { row: 3, col: 1 }, options)).toBeNull();
    expect(composerPointToOffset(state, { row: 0, col: 1 }, options)).toBeNull();
  });

  it("accounts for a cursor block occupying a column", () => {
    const state: ComposerState = { text: "abc", cursor: 1 };
    const options = { columns: 10, prefixWidth: 0, cursorGlyphWidth: 1 };
    // Rendered: "a▌bc".
    expect(composerPointToOffset(state, { row: 1, col: 1 }, options)).toBe(0);
    expect(composerPointToOffset(state, { row: 1, col: 2 }, options)).toBe(1);
    expect(composerPointToOffset(state, { row: 1, col: 3 }, options)).toBe(1);
    expect(composerPointToOffset(state, { row: 1, col: 4 }, options)).toBe(2);
    expect(composerPointToOffset(state, { row: 1, col: 5 }, options)).toBe(3);
  });

  it("handles blank explicit lines", () => {
    const state: ComposerState = { text: "ab\n\ncd", cursor: 6 };
    const options = { columns: 10, prefixWidth: 0, cursorGlyphWidth: 0 };
    expect(composerPointToOffset(state, { row: 1, col: 1 }, options)).toBe(0);
    expect(composerPointToOffset(state, { row: 2, col: 1 }, options)).toBe(3);
    expect(composerPointToOffset(state, { row: 3, col: 1 }, options)).toBe(4);
    expect(composerPointToOffset(state, { row: 3, col: 2 }, options)).toBe(5);
  });

  it("soft-wraps CJK wide glyphs by display width", () => {
    const state: ComposerState = { text: "你好世界", cursor: 0 };
    const options = { columns: 4, prefixWidth: 0, cursorGlyphWidth: 1 };
    // Rendered rows: "▌你", "好世", "界".
    expect(composerPointToOffset(state, { row: 1, col: 1 }, options)).toBe(0);
    expect(composerPointToOffset(state, { row: 1, col: 2 }, options)).toBe(0);
    expect(composerPointToOffset(state, { row: 1, col: 3 }, options)).toBe(0);
    expect(composerPointToOffset(state, { row: 2, col: 1 }, options)).toBe(1);
    expect(composerPointToOffset(state, { row: 2, col: 2 }, options)).toBe(1);
    expect(composerPointToOffset(state, { row: 2, col: 3 }, options)).toBe(2);
    expect(composerPointToOffset(state, { row: 2, col: 4 }, options)).toBe(2);
    expect(composerPointToOffset(state, { row: 3, col: 1 }, options)).toBe(3);
    expect(composerPointToOffset(state, { row: 3, col: 2 }, options)).toBe(3);
    expect(composerPointToOffset(state, { row: 3, col: 4 }, options)).toBe(4);
  });

  it("wraps content off the first row when the prefix consumes the width", () => {
    const state: ComposerState = { text: "abcd", cursor: 4 };
    const options = { columns: 4, prefixWidth: 2, cursorGlyphWidth: 0 };
    // Rendered rows: "> " then "abcd".
    expect(composerPointToOffset(state, { row: 1, col: 1 }, options)).toBe(0);
    expect(composerPointToOffset(state, { row: 1, col: 4 }, options)).toBe(0);
    expect(composerPointToOffset(state, { row: 2, col: 1 }, options)).toBe(0);
    expect(composerPointToOffset(state, { row: 2, col: 4 }, options)).toBe(3);
  });

  it("soft-wraps long words glyph by glyph and words at spaces", () => {
    const longWord: ComposerState = { text: "abcdef", cursor: 6 };
    const longOptions = { columns: 4, prefixWidth: 0, cursorGlyphWidth: 0 };
    expect(composerPointToOffset(longWord, { row: 1, col: 4 }, longOptions)).toBe(3);
    expect(composerPointToOffset(longWord, { row: 2, col: 2 }, longOptions)).toBe(5);

    const words: ComposerState = { text: "ab cd ef", cursor: 8 };
    const wordOptions = { columns: 6, prefixWidth: 0, cursorGlyphWidth: 0 };
    expect(composerPointToOffset(words, { row: 1, col: 6 }, wordOptions)).toBe(5);
    expect(composerPointToOffset(words, { row: 2, col: 1 }, wordOptions)).toBe(6);
    expect(composerPointToOffset(words, { row: 2, col: 2 }, wordOptions)).toBe(7);
  });
});

describe("composer mouse drag selection", () => {
  const options = { columns: 20, prefixWidth: 0, cursorGlyphWidth: 1 };

  it("selects inclusive endpoint glyphs and supports reverse drags", () => {
    const state: ComposerState = { text: "hello", cursor: 5 };
    const forward = composerSelectionFromPoints(state, { row: 1, col: 1 }, { row: 1, col: 3 }, options);
    expect(forward).toEqual({ anchor: 0, focus: 3 });
    expect(selectedComposerText({ ...state, selection: forward! })).toBe("hel");
    const reverse = composerSelectionFromPoints(state, { row: 1, col: 3 }, { row: 1, col: 1 }, options);
    expect(reverse).toEqual({ anchor: 0, focus: 3 });
    expect(selectedComposerText({ ...state, selection: reverse! })).toBe("hel");
    const click = composerSelectionFromPoints(state, { row: 1, col: 1 }, { row: 1, col: 1 }, options);
    expect(selectedComposerText({ ...state, selection: click! })).toBe("h");
    const toEnd = composerSelectionFromPoints(state, { row: 1, col: 1 }, { row: 1, col: 20 }, options);
    expect(selectedComposerText({ ...state, selection: toEnd! })).toBe("hello");
  });

  it("returns null for a drag wholly inside the prefix", () => {
    const state: ComposerState = { text: "hello", cursor: 5 };
    const prefixed = { columns: 20, prefixWidth: 2, cursorGlyphWidth: 0 };
    expect(composerSelectionFromPoints(state, { row: 1, col: 1 }, { row: 1, col: 2 }, prefixed)).toBeNull();
    expect(composerSelectionFromPoints(state, { row: 1, col: 3 }, { row: 1, col: 3 }, prefixed)).toEqual({
      anchor: 0,
      focus: 1,
    });
  });

  it("selects across explicit newlines including the newline", () => {
    const state: ComposerState = { text: "ab\ncd", cursor: 5 };
    const flat = { columns: 20, prefixWidth: 0, cursorGlyphWidth: 0 };
    const selection = composerSelectionFromPoints(state, { row: 1, col: 2 }, { row: 2, col: 2 }, flat);
    expect(selection).toEqual({ anchor: 1, focus: 5 });
    expect(selectedComposerText({ ...state, selection: selection! })).toBe("b\ncd");
  });

  it("selects across CJK soft wraps without inserting newlines", () => {
    const state: ComposerState = { text: "你好世界", cursor: 0 };
    const cjkOptions = { columns: 4, prefixWidth: 0, cursorGlyphWidth: 1 };
    const selection = composerSelectionFromPoints(state, { row: 1, col: 2 }, { row: 2, col: 1 }, cjkOptions);
    expect(selection).toEqual({ anchor: 0, focus: 2 });
    expect(selectedComposerText({ ...state, selection: selection! })).toBe("你好");
    const clamped = composerSelectionFromPoints(state, { row: 0, col: 0 }, { row: 99, col: 99 }, cjkOptions);
    expect(clamped).toEqual({ anchor: 0, focus: 4 });
    expect(selectedComposerText({ ...state, selection: clamped! })).toBe("你好世界");
  });
});

describe("composer drag selection state machine", () => {
  it("anchors on press, extends on motion, finishes on release", () => {
    let drag = IDLE_COMPOSER_DRAG_SELECTION;
    drag = reduceComposerDragSelection(drag, parseMouseSequence("\u001b[<0;2;1M")!);
    expect(drag).toEqual({ phase: "dragging", anchor: { row: 1, col: 2 }, current: { row: 1, col: 2 } });
    drag = reduceComposerDragSelection(drag, parseMouseSequence("\u001b[<32;4;1M")!);
    expect(drag).toEqual({ phase: "dragging", anchor: { row: 1, col: 2 }, current: { row: 1, col: 4 } });
    drag = reduceComposerDragSelection(drag, parseMouseSequence("\u001b[<0;4;1m")!);
    expect(drag).toEqual({ phase: "done", anchor: { row: 1, col: 2 }, current: { row: 1, col: 4 } });
    const afterDone = reduceComposerDragSelection(drag, parseMouseSequence("\u001b[<32;5;1M")!);
    expect(afterDone).toBe(drag);
  });

  it("ignores wheel, non-left buttons and stray motion/release events", () => {
    const idle = IDLE_COMPOSER_DRAG_SELECTION;
    expect(reduceComposerDragSelection(idle, { button: 64, x: 1, y: 1, kind: "press" })).toBe(idle);
    expect(reduceComposerDragSelection(idle, { button: 2, x: 1, y: 1, kind: "press" })).toBe(idle);
    expect(reduceComposerDragSelection(idle, { button: 32, x: 2, y: 1, kind: "press" })).toBe(idle);
    expect(reduceComposerDragSelection(idle, { button: 0, x: 2, y: 1, kind: "release" })).toBe(idle);
  });

  it("maps a completed drag state to a composer selection", () => {
    const state: ComposerState = { text: "hello", cursor: 5 };
    const options = { columns: 20, prefixWidth: 0, cursorGlyphWidth: 1 };
    let drag = reduceComposerDragSelection(
      IDLE_COMPOSER_DRAG_SELECTION,
      { button: 0, x: 1, y: 1, kind: "press" },
    );
    drag = reduceComposerDragSelection(drag, { button: 32, x: 3, y: 1, kind: "press" });
    drag = reduceComposerDragSelection(drag, { button: 0, x: 3, y: 1, kind: "release" });
    const selection = composerSelectionFromDrag(state, drag, options);
    expect(selection).toEqual({ anchor: 0, focus: 3 });
    expect(selectedComposerText({ ...state, selection: selection! })).toBe("hel");
    expect(composerSelectionFromDrag(state, IDLE_COMPOSER_DRAG_SELECTION, options)).toBeNull();
  });
});
