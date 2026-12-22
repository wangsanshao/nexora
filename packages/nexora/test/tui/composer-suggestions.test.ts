import { describe, expect, it } from "vitest";

import {
  composerSuggestion,
  historyComposerSuggestion,
  type ComposerSuggestionProvider,
} from "../../src/tui/composer-suggestions.js";
import { fromText, type ComposerState } from "../../src/tui/composer.js";

describe("historyComposerSuggestion", () => {
  it("returns the matching history entry and its ghost suffix", () => {
    const suggestion = historyComposerSuggestion(fromText("hel"), ["hello world"]);
    expect(suggestion).toEqual({ text: "hello world", ghost: "lo world" });
  });

  it("does not suggest when the draft already equals the history entry", () => {
    expect(historyComposerSuggestion(fromText("hello world"), ["hello world"])).toBeNull();
  });

  it("returns null when nothing matches or the draft is empty", () => {
    expect(historyComposerSuggestion(fromText("xyz"), ["hello world"])).toBeNull();
    expect(historyComposerSuggestion(fromText(""), ["hello world"])).toBeNull();
  });

  it("does not suggest with an active selection or the cursor away from the end", () => {
    const selected: ComposerState = { text: "hel", cursor: 3, selection: { anchor: 0, focus: 3 } };
    expect(historyComposerSuggestion(selected, ["hello world"])).toBeNull();
    const midCursor: ComposerState = { text: "hello", cursor: 2 };
    expect(historyComposerSuggestion(midCursor, ["hello world"])).toBeNull();
    // A collapsed selection is not an active selection.
    const collapsed: ComposerState = { text: "hel", cursor: 3, selection: { anchor: 3, focus: 3 } };
    expect(historyComposerSuggestion(collapsed, ["hello world"])).toEqual({
      text: "hello world",
      ghost: "lo world",
    });
  });

  it("prefers the newest matching history entry", () => {
    const suggestion = historyComposerSuggestion(fromText("hel"), [
      "hello oldest",
      "hello newest",
      "something else",
    ]);
    expect(suggestion).toEqual({ text: "hello newest", ghost: "lo newest" });
  });

  it("keeps the ghost on a single line for a multi-line entry but returns the full text", () => {
    const suggestion = historyComposerSuggestion(fromText("line"), ["line one\nline two"]);
    expect(suggestion).toEqual({
      text: "line one\nline two",
      ghost: " one",
    });
    expect(suggestion?.ghost).not.toContain("\n");
  });

  it("delegates to the provider chain and returns the first non-null suggestion", () => {
    const fallback: ComposerSuggestionProvider = () => ({ text: "generated prompt", ghost: "erated prompt" });
    const provider = () => null;
    expect(composerSuggestion(fromText("hi"), { history: [] }, [provider, fallback])).toEqual({
      text: "generated prompt",
      ghost: "erated prompt",
    });
    expect(composerSuggestion(fromText("hi"), { history: [] }, [provider])).toBeNull();
  });
});
