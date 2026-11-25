import { describe, expect, it } from "vitest";

import {
  composerBorderState,
  composerLines,
  CURSOR_BLINK_HALF_PERIOD_MS,
  cursorColumn,
  cursorGlyph,
  cursorLineIndex,
  deleteAfter,
  deleteBefore,
  deleteToLineEnd,
  deleteToLineStart,
  deleteWordBefore,
  fromText,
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
} from "../../src/tui/composer.js";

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
