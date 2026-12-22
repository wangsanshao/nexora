import { describe, expect, it } from "vitest";
import { render as renderInk } from "ink";

import { TuiApp, entryLineCount, truncateEntryToRows, windowEntriesFrom, windowTranscriptByLines, wrappedLineCount } from "../../src/tui/app.js";
import type { TuiSessionPort } from "../../src/tui/app.js";
import type { TuiSessionView } from "../../src/tui/session.js";
import type { TuiEntry } from "../../src/tui/transcript.js";
import { FakeStdin, FakeStdout, stripAnsi, waitForFrame } from "./render-harness.js";

/** Ink throttles its output, so frames need a real timer flush, not a microtask. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

function baseView(overrides: Partial<TuiSessionView> = {}): TuiSessionView {
  return {
    threadId: "thread-viewport-1",
    status: "idle",
    running: false,
    entries: [],
    notice: null,
    approval: null,
    picker: null,
    modelPicker: null,
    model: { provider: "scripted", id: "scripted-chat" },
    projection: true,
    durabilityVerified: false,
    durabilityTier: "none",
    usage: { modelName: "scripted-chat", estimatedTokens: null, availableTokens: null, compactAtRatio: null, compaction: null, exact: null },
    attachments: [],
    help: null,
    mcpPanel: null,
    mcpLogin: null,
    skillPicker: null,
    commandPicker: null,
    rulePanel: null,
    permissionsPicker: null,
    toolFocus: { active: false, id: null },
    skippedTools: [],
    scrollOffset: 0,
    scrollSpeed: 3,
    bypass: false,
    ...overrides,
  };
}

function agent(id: string, text: string): TuiEntry {
  return { id, kind: "agent", title: "agent", text };
}

/** A minimal stateful port so render tests can drive PgUp/PgDn scrolling. */
function scrollSession(entries: readonly TuiEntry[]): { session: TuiSessionPort; view: () => TuiSessionView } {
  let view = baseView({ entries });
  const listeners = new Set<() => void>();
  const session = {
    view: () => view,
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    scrollTranscript: (delta: number) => {
      view = { ...view, scrollOffset: Math.max(0, view.scrollOffset + delta) };
      for (const listener of listeners) listener();
    },
    jumpToBottom: () => {
      view = { ...view, scrollOffset: 0 };
      for (const listener of listeners) listener();
    },
    submit: () => undefined,
    interrupt: () => undefined,
    approve: () => undefined,
    deny: () => undefined,
    openPicker: () => undefined,
    movePicker: () => false,
    closePicker: () => undefined,
    confirmPicker: () => false,
    close: () => undefined,
  } as unknown as TuiSessionPort;
  return { session, view: () => view };
}

/** The shared render options for a fixed-size fake terminal. */
function renderViewport(rows: number, session: TuiSessionPort) {
  const stdout = new FakeStdout(80);
  stdout.rows = rows;
  const stdin = new FakeStdin();
  const stderr = new FakeStdout(80);
  const instance = renderInk(
    <TuiApp session={session} onExit={() => undefined} />,
    {
      exitOnCtrlC: false,
      interactive: true,
      patchConsole: false,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
    },
  );
  return { instance, stdout, stdin };
}

/** The most recent non-empty rendered frame, for "currently on screen" checks. */
function lastContentFrame(stdout: FakeStdout): string {
  for (let index = stdout.frames.length - 1; index >= 0; index -= 1) {
    const stripped = stripAnsi(stdout.frames[index] ?? "");
    if (stripped.length > 0) return stripped;
  }
  return "";
}

describe("wrappedLineCount", () => {
  it("counts one row per hard newline", () => {
    expect(wrappedLineCount("a\nbb\nccc", 80)).toBe(3);
  });

  it("wraps long lines at the terminal width", () => {
    expect(wrappedLineCount("a".repeat(25), 10)).toBe(3);
  });

  it("counts wide CJK glyphs as two columns", () => {
    expect(wrappedLineCount("你".repeat(6), 10)).toBe(2);
  });

  it("never reports fewer than one row", () => {
    expect(wrappedLineCount("", 80)).toBe(1);
  });

  it("word-wraps at spaces instead of packing greedily by width", () => {
    // 11 columns wide, width 6: ceil(11/6)=2, but wrap-ansi breaks at words.
    expect(wrappedLineCount("aaa bbb ccc", 6)).toBe(3);
  });

  it("hard-breaks an over-wide word across rows", () => {
    expect(wrappedLineCount("a".repeat(25), 10)).toBe(3);
    expect(wrappedLineCount("你".repeat(6), 10)).toBe(2);
  });

  it("wraps a wide glyph that cannot fit the row tail", () => {
    // 9 single columns + a 2-wide glyph = 11 columns: the glyph wraps whole.
    expect(wrappedLineCount("aaaaaaaaa你", 10)).toBe(2);
  });

  it("wraps a whole word to the next row when it does not fit", () => {
    // "hello" (5) then "world" (5): "hello world" is 11 > 10, so two rows.
    expect(wrappedLineCount("hello world", 10)).toBe(2);
  });
});

describe("entryLineCount", () => {
  it("counts a folded tool as a single summary row", () => {
    const entry: TuiEntry = { id: "t", kind: "tool_call", title: "read_file", text: "", details: ["a"], outputLines: ["b"] };
    expect(entryLineCount(entry, 80)).toBe(1);
  });

  it("adds diff details and output preview once a tool is expanded", () => {
    const entry: TuiEntry = {
      id: "t", kind: "tool_call", title: "read_file", text: "",
      expanded: true, details: ["- a", "+ b"], outputLines: ["out"],
    };
    expect(entryLineCount(entry, 80)).toBe(4);
  });

  it("wraps a long agent entry text", () => {
    // "  " + 41 chars = 43 columns wide -> ceil(43/20) = 3 rows.
    expect(entryLineCount(agent("a", "x".repeat(41)), 20)).toBe(3);
  });
});

describe("windowTranscriptByLines", () => {
  it("keeps the newest rows when the budget is limited at offset 0", () => {
    const entries = [agent("0", "m0"), agent("1", "m1"), agent("2", "m2"), agent("3", "m3")];
    // 4 rows, budget 2: offset 0 shows the newest two rows [2,3].
    expect(windowTranscriptByLines(entries, 2, 80, 0).map((entry) => entry.id)).toEqual(["2", "3"]);
  });

  it("returns the same array when everything fits", () => {
    const entries = [agent("0", "m0"), agent("1", "m1")];
    expect(windowTranscriptByLines(entries, 10, 80, 0)).toBe(entries);
  });

  it("keeps the newest entry when the budget is non-positive instead of clearing", () => {
    expect(windowTranscriptByLines([agent("0", "m0")], 0, 80, 0).map((entry) => entry.id)).toEqual(["0"]);
    const entries = [agent("0", "m0"), agent("1", "m1")];
    expect(windowTranscriptByLines(entries, 0, 80, 0).map((entry) => entry.id)).toEqual(["1"]);
  });

  it("scrolling up by rows reveals older history", () => {
    const entries = Array.from({ length: 6 }, (_, index) => agent(String(index), `m${index}`));
    // One row per entry: offset 0 shows the last 3, offset 2 shows [1,2,3].
    expect(windowTranscriptByLines(entries, 3, 80, 0).map((entry) => entry.id)).toEqual(["3", "4", "5"]);
    expect(windowTranscriptByLines(entries, 3, 80, 2).map((entry) => entry.id)).toEqual(["1", "2", "3"]);
  });

  it("clamps the offset so the oldest row is reachable and never empties", () => {
    const entries = [agent("0", "m0"), agent("1", "m1"), agent("2", "m2")];
    // offset beyond the top clamps to the top row.
    expect(windowTranscriptByLines(entries, 1, 80, 99).map((entry) => entry.id)).toEqual(["0"]);
    // A negative offset behaves like follow-the-newest.
    expect(windowTranscriptByLines(entries, 1, 80, -5).map((entry) => entry.id)).toEqual(["2"]);
    expect(windowTranscriptByLines([], 1, 80, 0)).toEqual([]);
  });

  it("follows the newest rows as new entries are appended at offset 0", () => {
    const before = [agent("0", "m0"), agent("1", "m1"), agent("2", "m2")];
    expect(windowTranscriptByLines(before, 2, 80, 0).map((entry) => entry.id)).toEqual(["1", "2"]);
    const after = [...before, agent("3", "m3")];
    // Offset still 0: the window advances to the newest rows.
    expect(windowTranscriptByLines(after, 2, 80, 0).map((entry) => entry.id)).toEqual(["2", "3"]);
  });

  it("keeps the operator's place when scrolled up while entries stream in", () => {
    const before = [agent("0", "m0"), agent("1", "m1"), agent("2", "m2"), agent("3", "m3")];
    // Scrolled up two rows (of four): the window shows the rows that are two up.
    expect(windowTranscriptByLines(before, 2, 80, 2).map((entry) => entry.id)).toEqual(["0", "1"]);
    const after = [...before, agent("4", "m4"), agent("5", "m5")];
    // Six rows total, offset still 2: window bottom = 6-2 = 4, so rows [2,4) = [2,3].
    expect(windowTranscriptByLines(after, 2, 80, 2).map((entry) => entry.id)).toEqual(["2", "3"]);
  });

  it("truncates a single over-tall entry at its head while following, keeping within budget", () => {
    const long = agent("long", Array.from({ length: 40 }, (_, index) => `x${index}`).join("\n"));
    const entries = [agent("0", "m0"), agent("1", "m1"), long];
    // Following the newest: the tall entry's newest rows are kept, truncated to fit.
    const follow = windowTranscriptByLines(entries, 10, 80, 0);
    expect(follow.map((entry) => entry.id)).toEqual(["long"]);
    expect(entryLineCount(follow[0]!, 80)).toBeLessThanOrEqual(10);
    // Scrolling up one row keeps the same tall entry visible (now middle-sliced).
    expect(windowTranscriptByLines(entries, 10, 80, 1).map((entry) => entry.id)).toEqual(["long"]);
  });

  it("cuts a tall entry at the top while scrolling up through it", () => {
    const long = agent("long", Array.from({ length: 6 }, (_, index) => `line-${index}`).join("\n"));
    const entries = [long, agent("b", "m1"), agent("c", "m2")];
    // totalLines = 8, budget 3 => maxOffset 5. Offset 1: window bottom = 7, top = 4.
    // long [0,6): visible rows [4,6), head hidden, tail kept; b [6,7) fully visible.
    const window = windowTranscriptByLines(entries, 3, 80, 1);
    expect(window.map((entry) => entry.id)).toEqual(["long", "b"]);
    // The tall entry is head-truncated: its newest lines survive, the oldest drop.
    const longVisible = window.find((entry) => entry.id === "long")!;
    expect(longVisible.text).toContain("line-5");
    expect(longVisible.text).not.toContain("line-0");
    expect(entryLineCount(longVisible, 80)).toBeLessThanOrEqual(2);
  });

  it("cuts a tall entry at the bottom when scrolled to the oldest rows", () => {
    const long = agent("long", Array.from({ length: 6 }, (_, index) => `line-${index}`).join("\n"));
    const entries = [long, agent("tail", "m1")];
    // totalLines = 7, budget 3 => maxOffset 4. Offset 4 (top): window [0,3).
    const window = windowTranscriptByLines(entries, 3, 80, 4);
    expect(window.map((entry) => entry.id)).toEqual(["long"]);
    // Tail-truncated: the oldest lines of the entry survive, the newest drop.
    const longVisible = window[0]!;
    expect(longVisible.text).toContain("line-0");
    expect(longVisible.text).not.toContain("line-5");
    expect(entryLineCount(longVisible, 80)).toBeLessThanOrEqual(3);
  });

  it("keeps a middle slice when a single entry is taller than the whole viewport", () => {
    const long = agent("long", Array.from({ length: 40 }, (_, index) => `line-${index}`).join("\n"));
    const entries = [long];
    // One 40-row entry, budget 10 => maxOffset 30. Offset 10 keeps the middle.
    const window = windowTranscriptByLines(entries, 10, 80, 10);
    expect(window.map((entry) => entry.id)).toEqual(["long"]);
    const sliced = window[0]!;
    expect(entryLineCount(sliced, 80)).toBeLessThanOrEqual(10);
    // A single top notice marks the hidden head; the first source line is
    // dropped and the notice is present. The last line is still reachable by
    // scrolling further (it is not shown in this window slice).
    expect(sliced.text).toContain("lines hidden");
    expect(sliced.text).not.toContain("line-0");
    expect(sliced.text).not.toContain("line-39");
  });

  it("scrolls a single tall entry by exactly one row per step without jumping", () => {
    const long = agent("long", Array.from({ length: 100 }, (_, index) => `line-${index}`).join("\n"));
    const entries = [long];
    // Following the newest (offset 0) keeps the tail: the newest line is on the
    // bottom row and the top row is the truncation notice.
    const atBottom = windowTranscriptByLines(entries, 10, 80, 0)[0]!;
    expect(atBottom.text).toContain("line-99");
    expect(atBottom.text).toContain("lines hidden");

    // Scrolling up by one row must shift the content by exactly one row, not
    // jump two rows when the "… N lines hidden" notice switches sides.
    const oneUp = windowTranscriptByLines(entries, 10, 80, 1)[0]!;
    const twoUp = windowTranscriptByLines(entries, 10, 80, 2)[0]!;
    const threeUp = windowTranscriptByLines(entries, 10, 80, 3)[0]!;

    // Each frame keeps exactly one notice line and moves the newest visible
    // content up by exactly one source row per offset step.
    for (const [offset, frame] of [[1, oneUp], [2, twoUp], [3, threeUp]] as const) {
      const lines = frame.text.split("\n");
      expect(lines.filter((line) => line.includes("hidden"))).toHaveLength(1);
      expect(lines.at(-1)).toBe(`line-${100 - 1 - offset}`);
    }
  });

  it("keeps the tail of the newest partial entry when following a growing stream", () => {
    // A streaming assistant reply is the last entry and grows past the budget;
    // following (offset 0) must keep its tail (newest lines) on screen, with
    // the truncation notice at the top — never cutting the bottom.
    const make = (lines: number) => [
      agent("user", "prompt"),
      agent("partial", Array.from({ length: lines }, (_, index) => `line-${index}`).join("\n")),
    ];
    for (const size of [5, 12, 40]) {
      const window = windowTranscriptByLines(make(size), 8, 80, 0);
      const partial = window.find((entry) => entry.id === "partial");
      expect(partial).toBeDefined();
      const lines = partial!.text.split("\n");
      // The newest line is always the last rendered line (bottom anchored).
      expect(lines.at(-1)).toBe(`line-${size - 1}`);
      // The notice (when present) sits at the top, not the bottom.
      const noticeIndex = lines.findIndex((line) => line.includes("hidden"));
      if (noticeIndex !== -1) expect(noticeIndex).toBe(0);
    }
  });
});

describe("truncateEntryToRows", () => {
  const longText = (lines: number): string => Array.from({ length: lines }, (_, index) => `line-${index}`).join("\n");

  it("leaves an entry unchanged when it already fits", () => {
    const entry = agent("a", "hello");
    expect(truncateEntryToRows(entry, 80, 10)).toBe(entry);
  });

  it("truncates an over-tall agent entry to the budget, keeping the newest lines", () => {
    const entry = agent("a", longText(89));
    const truncated = truncateEntryToRows(entry, 80, 37);
    expect(entryLineCount(truncated, 80)).toBeLessThanOrEqual(37);
    // The newest content is kept, the oldest dropped, and a notice is shown.
    expect(truncated.text).toContain("line-88");
    expect(truncated.text).not.toContain("line-0");
    expect(truncated.text).toContain("53 lines hidden");
  });

  it("never truncates an entry below one visible row", () => {
    const truncated = truncateEntryToRows(agent("a", longText(89)), 80, 1);
    expect(entryLineCount(truncated, 80)).toBe(1);
  });

  it("truncates a tool output preview by rows, adding a notice", () => {
    const entry: TuiEntry = {
      id: "t", kind: "tool_call", title: "run", text: "", expanded: true,
      details: [], outputLines: longText(89).split("\n"),
    };
    const truncated = truncateEntryToRows(entry, 80, 37);
    expect(entryLineCount(truncated, 80)).toBeLessThanOrEqual(37);
    expect(truncated.outputLines?.[0]).toContain("lines hidden");
    expect(truncated.outputLines).toContain("line-88");
    expect(truncated.outputLines).not.toContain("line-0");
  });

  it("bounds an expanded tool's diff details and output preview together", () => {
    const entry: TuiEntry = {
      id: "t", kind: "tool_call", title: "apply_patch", text: "", expanded: true,
      details: Array.from({ length: 20 }, (_, index) => `- diff ${index}`),
      outputLines: Array.from({ length: 20 }, (_, index) => `out ${index}`),
    };
    const truncated = truncateEntryToRows(entry, 80, 12);
    expect(entryLineCount(truncated, 80)).toBeLessThanOrEqual(12);
  });

  it("clips a single over-wide line so it wraps to at most the budget", () => {
    // One line with no newlines that would wrap far beyond the budget.
    const entry = agent("a", "x".repeat(1000));
    const truncated = truncateEntryToRows(entry, 80, 5);
    expect(entryLineCount(truncated, 80)).toBeLessThanOrEqual(5);
  });
});

describe("windowEntriesFrom", () => {
  it("anchors the focused entry at the top and drops the overflowing tail", () => {
    const entries = Array.from({ length: 5 }, (_, index) => agent(String(index), `m${index}`));
    expect(windowEntriesFrom(entries, 2, 2, 80).map((entry) => entry.id)).toEqual(["2", "3"]);
  });

  it("keeps the anchored entry even when the budget cannot hold it", () => {
    const entries = [agent("0", "m0"), agent("1", "m1")];
    expect(windowEntriesFrom(entries, 0, 0, 80).map((entry) => entry.id)).toEqual(["0"]);
  });

  it("returns empty for an out-of-range start index", () => {
    const entries = [agent("0", "m0")];
    expect(windowEntriesFrom(entries, 5, 10, 80)).toEqual([]);
    expect(windowEntriesFrom(entries, -1, 10, 80)).toEqual([]);
    expect(windowEntriesFrom([], 0, 10, 80)).toEqual([]);
  });
});

describe("transcript viewport virtualization", () => {
  it("drops the oldest entries so the frame never overflows the terminal", async () => {
    const entries = Array.from({ length: 20 }, (_, index) =>
      agent(`agent-${String(index).padStart(2, "0")}`, `message-${String(index).padStart(2, "0")}`),
    );
    const session = {
      view: () => baseView({ entries }),
      onChange: () => () => undefined,
      submit: () => undefined,
      interrupt: () => undefined,
      approve: () => undefined,
      deny: () => undefined,
      openPicker: () => undefined,
      movePicker: () => false,
      closePicker: () => undefined,
      confirmPicker: () => false,
      close: () => undefined,
    } as unknown as TuiSessionPort;

    const stdout = new FakeStdout(80);
    stdout.rows = 12; // A short viewport that 20 entries would otherwise overflow.
    const stdin = new FakeStdin();
    const stderr = new FakeStdout(80);

    const instance = renderInk(
      <TuiApp session={session} onExit={() => undefined} />,
      {
        exitOnCtrlC: false,
        interactive: true,
        patchConsole: false,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
      },
    );

    await instance.waitUntilRenderFlush();
    await waitForFrame(() => stdout.frames.some((frame) => stripAnsi(frame).includes("message-19")));
    await flush();

    const content = stripAnsi(stdout.frames.find((frame) => stripAnsi(frame).includes("message-19")) ?? "");
    // The newest entries are kept, the oldest are virtualized away.
    expect(content).toContain("message-19");
    expect(content).not.toContain("message-00");
    expect(content).not.toContain("message-01");

    // The frame stays at or below the terminal height, so Ink never takes its
    // fullscreen overflow path that clears the whole screen between frames.
    expect(content.replace(/\n$/, "").split("\n").length).toBeLessThanOrEqual(12);
    const clearTerminal = "\u001b[2J\u001b[3J\u001b[H";
    expect(stdout.frames.some((frame) => frame.includes(clearTerminal))).toBe(false);

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it("pages back through history with PgUp and returns to the newest with PgDn", async () => {
    const entries = Array.from({ length: 8 }, (_, index) =>
      agent(`agent-${String(index).padStart(2, "0")}`, `message-${String(index).padStart(2, "0")}`),
    );
    const { session } = scrollSession(entries);
    const { instance, stdout, stdin } = renderViewport(12, session);

    await instance.waitUntilRenderFlush();
    await waitForFrame(() => stdout.frames.some((frame) => stripAnsi(frame).includes("message-07")));
    await flush();

    // PgUp reveals the oldest entries; the newest scrolls out of the window.
    for (let i = 0; i < 8 && !lastContentFrame(stdout).includes("message-00"); i += 1) {
      stdin.feed("\u001b[5~");
      await flush();
    }
    const up = lastContentFrame(stdout);
    expect(up).toContain("message-00");
    expect(up).not.toContain("message-07");

    // PgDn returns to the newest; the oldest scrolls out again.
    for (let i = 0; i < 8 && !lastContentFrame(stdout).includes("message-07"); i += 1) {
      stdin.feed("\u001b[6~");
      await flush();
    }
    const down = lastContentFrame(stdout);
    expect(down).toContain("message-07");
    expect(down).not.toContain("message-00");

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it("keeps the newest entry and the composer when the chrome fills the terminal", async () => {
    const entries = [agent("agent-0", "message-0"), agent("agent-1", "message-1")];
    const session = {
      view: () => baseView({ entries }),
      onChange: () => () => undefined,
    } as unknown as TuiSessionPort;
    const { instance, stdout } = renderViewport(9, session);

    await instance.waitUntilRenderFlush();
    await waitForFrame(() => stdout.frames.some((frame) => stripAnsi(frame).includes("message-1")));
    await flush();

    // A full chrome must not clear the transcript: the newest entry stays and
    // the composer/status footer remain below it.
    const content = stripAnsi(stdout.frames.find((frame) => stripAnsi(frame).includes("message-1")) ?? "");
    expect(content).toContain("message-1");
    expect(content).toContain("Ask nexora");

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it("truncates a single over-tall entry so the frame stays within the terminal", async () => {
    const text = Array.from({ length: 89 }, (_, index) => `line-${String(index).padStart(2, "0")}`).join("\n");
    const entries = [agent("agent-0", text)];
    const session = {
      view: () => baseView({ entries }),
      onChange: () => () => undefined,
    } as unknown as TuiSessionPort;
    const { instance, stdout } = renderViewport(59, session);

    await instance.waitUntilRenderFlush();
    await waitForFrame(() => stdout.frames.some((frame) => stripAnsi(frame).includes("line-88")));
    await flush();

    const content = stripAnsi(stdout.frames.find((frame) => stripAnsi(frame).includes("line-88")) ?? "");
    // The newest line is kept, the oldest is truncated away, and a notice shows.
    expect(content).toContain("line-88");
    expect(content).not.toContain("line-00");
    expect(content).toContain("lines hidden");
    // The frame stays at or below the terminal height, so Ink never takes its
    // fullscreen overflow clear path.
    expect(content.replace(/\n$/, "").split("\n").length).toBeLessThanOrEqual(59);
    const clearTerminal = "\u001b[2J\u001b[3J\u001b[H";
    expect(stdout.frames.some((frame) => frame.includes(clearTerminal))).toBe(false);

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it("keeps a focused tool visible even when it falls outside the scroll window", async () => {
    const tool: TuiEntry = { id: "tool-old", kind: "tool_call", title: "read_file", text: "", status: "ok", summary: "old.txt" };
    const entries = [
      agent("a-0", "m0"),
      agent("a-1", "m1"),
      tool,
      agent("a-2", "m2"),
      agent("a-3", "m3"),
      agent("a-4", "m4"),
    ];
    const session = {
      view: () => baseView({ entries, toolFocus: { active: true, id: "tool-old" } }),
      onChange: () => () => undefined,
    } as unknown as TuiSessionPort;
    const { instance, stdout } = renderViewport(12, session);

    await instance.waitUntilRenderFlush();
    await waitForFrame(() => stdout.frames.some((frame) => stripAnsi(frame).includes("read_file")));
    await flush();

    const content = stripAnsi(stdout.frames.find((frame) => stripAnsi(frame).includes("read_file")) ?? "");
    // The focused tool (older than the newest entries) is anchored on screen,
    // and the frame still stays within the terminal height.
    expect(content).toContain("read_file");
    expect(content).toContain("›");
    expect(content.replace(/\n$/, "").split("\n").length).toBeLessThanOrEqual(12);

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });
});

describe("transcript jump and page controls", () => {
  it("jumps to the oldest rows with Ctrl+Home and the newest with Ctrl+End", async () => {
    const entries = Array.from({ length: 8 }, (_, index) => agent(`a${index}`, `m${index}`));
    const { session } = scrollSession(entries);
    const { instance, stdout, stdin } = renderViewport(12, session);

    await instance.waitUntilRenderFlush();
    await waitForFrame(() => stdout.frames.some((frame) => stripAnsi(frame).includes("m7")));
    await flush();

    // Ctrl+Home: jump to the oldest rows (8 rows - 1 budget = 7).
    stdin.feed("\u001b[1;5H");
    await flush();
    expect(session.view().scrollOffset).toBe(7);
    expect(lastContentFrame(stdout)).toContain("m0");
    expect(lastContentFrame(stdout)).not.toContain("m7");

    // Ctrl+End: jump back to the newest rows.
    stdin.feed("\u001b[1;5F");
    await flush();
    expect(session.view().scrollOffset).toBe(0);
    expect(lastContentFrame(stdout)).toContain("m7");

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it("shows the jump-to-bottom hint while scrolled up and Enter returns to the newest", async () => {
    const entries = Array.from({ length: 8 }, (_, index) => agent(`a${index}`, `m${index}`));
    const { session } = scrollSession(entries);
    const { instance, stdout, stdin } = renderViewport(12, session);

    await instance.waitUntilRenderFlush();
    await waitForFrame(() => stdout.frames.some((frame) => stripAnsi(frame).includes("m7")));
    await flush();

    // Not scrolled: no hint.
    expect(lastContentFrame(stdout)).not.toContain("Jump to bottom");

    // Scroll up a page; the hint appears.
    stdin.feed("\u001b[5~");
    await flush();
    expect(session.view().scrollOffset).toBeGreaterThan(0);
    expect(lastContentFrame(stdout)).toContain("Jump to bottom");

    // Enter on an empty composer jumps back, clearing the hint.
    stdin.feed("\r");
    await flush();
    expect(session.view().scrollOffset).toBe(0);
    expect(lastContentFrame(stdout)).not.toContain("Jump to bottom");

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it("pages up and down by half the visible rows", async () => {
    const entries = Array.from({ length: 12 }, (_, index) => agent(`a${index}`, `m${index}`));
    const { session } = scrollSession(entries);
    const { instance, stdout, stdin } = renderViewport(12, session);

    await instance.waitUntilRenderFlush();
    await waitForFrame(() => stdout.frames.some((frame) => stripAnsi(frame).includes("m11")));
    await flush();

    // A 12-row terminal leaves a 2-row transcript budget, so PgUp pages by 1.
    expect(session.view().scrollOffset).toBe(0);
    stdin.feed("\u001b[5~");
    await flush();
    const afterUp = session.view().scrollOffset;
    expect(afterUp).toBeGreaterThan(0);

    stdin.feed("\u001b[6~");
    await flush();
    expect(session.view().scrollOffset).toBe(0);

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });
});
