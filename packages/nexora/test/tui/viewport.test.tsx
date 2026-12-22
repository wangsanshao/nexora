import { describe, expect, it } from "vitest";
import { render as renderInk } from "ink";

import { COMPOSER_PLACEHOLDER_IDLE, TuiApp, entryLineCount, wrappedLineCount } from "../../src/tui/app.js";
import {
  expandTranscriptRows,
  formatHiddenHint,
  windowDisplayRows,
  type DisplayRow,
} from "../../src/tui/transcript-rows.js";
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

describe("display-row viewport windowing", () => {
  const expand = (entries: readonly TuiEntry[], columns = 80) =>
    expandTranscriptRows(entries, { columns });

  const rowTexts = (rows: readonly DisplayRow[]): string[] => rows.map((row) => row.text);

  it("keeps the newest rows when the budget is limited at offset 0", () => {
    const entries = [agent("0", "m0"), agent("1", "m1"), agent("2", "m2"), agent("3", "m3")];
    const rows = expand(entries).rows;
    const window = windowDisplayRows(rows, 2, 0);
    // Four one-row entries, budget 2: offset 0 shows the newest two.
    expect(window.rows.map((row) => row.entryId)).toEqual(["2", "3"]);
    expect(window.hiddenAbove).toBe(2);
    expect(window.hiddenBelow).toBe(0);
    expect(window.rows).toHaveLength(Math.min(rows.length, 2));
  });

  it("returns every row when everything fits", () => {
    const entries = [agent("0", "m0"), agent("1", "m1")];
    const rows = expand(entries).rows;
    const window = windowDisplayRows(rows, 10, 0);
    expect(window.rows).toBe(rows);
    expect(window.hiddenAbove).toBe(0);
    expect(window.hiddenBelow).toBe(0);
  });

  it("keeps the newest row when the budget is non-positive instead of clearing", () => {
    const single = expand([agent("0", "m0")]).rows;
    expect(rowTexts(windowDisplayRows(single, 0, 0).rows)).toEqual(["  m0"]);
    const entries = expand([agent("0", "m0"), agent("1", "m1")]).rows;
    expect(windowDisplayRows(entries, 0, 0).rows.map((row) => row.text)).toEqual(["  m1"]);
  });

  it("scrolling up by one row moves the content by exactly one display row", () => {
    const entries = Array.from({ length: 6 }, (_, index) => agent(String(index), `m${index}`));
    const rows = expand(entries).rows;
    expect(rowTexts(windowDisplayRows(rows, 3, 0).rows)).toEqual(["  m3", "  m4", "  m5"]);
    expect(rowTexts(windowDisplayRows(rows, 3, 1).rows)).toEqual(["  m2", "  m3", "  m4"]);
    expect(rowTexts(windowDisplayRows(rows, 3, 2).rows)).toEqual(["  m1", "  m2", "  m3"]);
  });

  it("clamps the offset so the oldest row is reachable and never empties", () => {
    const rows = expand([agent("0", "m0"), agent("1", "m1"), agent("2", "m2")]).rows;
    expect(rowTexts(windowDisplayRows(rows, 1, 99).rows)).toEqual(["  m0"]);
    expect(rowTexts(windowDisplayRows(rows, 1, -5).rows)).toEqual(["  m2"]);
    expect(expand([], 80).rows).toEqual([]);
  });

  it("follows the newest rows as new entries are appended at offset 0", () => {
    const before = expand([agent("0", "m0"), agent("1", "m1"), agent("2", "m2")]).rows;
    expect(rowTexts(windowDisplayRows(before, 2, 0).rows)).toEqual(["  m1", "  m2"]);
    const after = expand([agent("0", "m0"), agent("1", "m1"), agent("2", "m2"), agent("3", "m3")]).rows;
    expect(rowTexts(windowDisplayRows(after, 2, 0).rows)).toEqual(["  m2", "  m3"]);
  });

  it("wraps a long no-space CJK paragraph into display rows and scrolls one row per step", () => {
    // One source line, no spaces: 20 CJK glyphs -> 10 display rows at width 20.
    const text = "中文长段落".repeat(4);
    const rows = expand([agent("long", text)], 20).rows;
    expect(rows.length).toBeGreaterThan(1);
    // Every rendered display row fits within the column budget.
    for (const row of rows) {
      const width = row.cells.reduce((sum, cell) => sum + cell.width, 0);
      expect(width).toBeLessThanOrEqual(20);
    }
    // First row carries the entry prefix (2 columns) + 9 CJK glyphs (18 cols).
    expect(rows[0]!.text).toBe(`  ${text.slice(0, 9)}`);
    expect(rows[1]!.text).toBe(text.slice(9, 19));

    const budget = 4;
    let previous: readonly DisplayRow[] = [];
    for (let offset = 0; offset <= rows.length - budget; offset += 1) {
      const window = windowDisplayRows(rows, budget, offset);
      expect(window.rows).toHaveLength(Math.min(rows.length, budget));
      expect(window.hiddenAbove).toBe(rows.length - budget - offset);
      expect(window.hiddenBelow).toBe(offset);
      expect(window.hiddenAbove + window.rows.length + window.hiddenBelow).toBe(rows.length);
      if (offset > 0) {
        // The newer stop joined the bottom and the oldest dropped off the top:
        // each offset step moves content by exactly one display row.
        expect(window.rows.slice(0, -1).map((row) => row.text)).toEqual(previous.slice(1).map((row) => row.text));
        expect(window.rows.at(-1)!.text).toBe(rows[rows.length - offset]!.text);
      }
      previous = window.rows;
    }
  });

  it("shows the real content when only one row fits instead of only a hint", () => {
    const rows = expand([agent("long", "abcdefghijklmnopqrstuvwxyz")], 10).rows;
    const window = windowDisplayRows(rows, 1, 0);
    expect(window.rows).toHaveLength(1);
    expect(window.rows[0]!.text.length).toBeGreaterThan(0);
    expect(window.rows[0]!.text).not.toContain("hidden");
    expect(window.hiddenAbove).toBe(rows.length - 1);
    expect(formatHiddenHint(window.hiddenAbove, "above", 24)).toBe(
      `… ${rows.length - 1} line${rows.length - 1 === 1 ? "" : "s"} hidden above`,
    );
    // Zero hidden rows never renders a "0 lines hidden" hint.
    expect(formatHiddenHint(0, "above", 20)).toBe("");
  });

  it("windows mixed entries (text, reasoning, folded/expanded tools, details) within budget", () => {
    const entries: readonly TuiEntry[] = [
      { id: "u", kind: "user", title: "user", text: "你好".repeat(12) },
      { id: "r", kind: "reasoning", title: "reasoning", text: "thinking hard about layout" },
      {
        id: "folded",
        kind: "tool_call",
        title: "read_file",
        text: "",
        status: "ok",
        summary: "a.txt",
        details: ["- old", "+ new"],
        outputLines: ["out1", "out2"],
      },
      {
        id: "expanded",
        kind: "tool_call",
        title: "apply_patch",
        text: "",
        status: "ok",
        summary: "1 file",
        expanded: true,
        details: ["src/a.ts (+1 -1)", "- world", "+ 你好世界".repeat(8)],
        outputLines: ["line-a", "line-b"],
      },
      agent("a", "最后一段很长中文".repeat(6)),
    ];
    const rows = expand(entries, 16).rows;
    const budget = 5;
    for (let offset = 0; offset <= rows.length - budget; offset += 1) {
      const window = windowDisplayRows(rows, budget, offset);
      expect(window.rows.length).toBeLessThanOrEqual(budget);
      expect(window.rows).toHaveLength(budget);
      expect(window.hiddenAbove + window.rows.length + window.hiddenBelow).toBe(rows.length);
      expect(window.hiddenAbove).toBe(rows.length - budget - offset);
      expect(window.hiddenBelow).toBe(offset);
      const shown = new Set(window.rows.map((row) => row.lineId));
      const skipped = rows.filter((row) => !shown.has(row.lineId));
      // Hidden counts describe skipped display rows, counting each row once.
      expect(window.hiddenAbove + window.hiddenBelow).toBe(rows.length - window.rows.length);
      expect(skipped.length).toBeGreaterThan(0);
    }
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
    expect(content).toContain(COMPOSER_PLACEHOLDER_IDLE);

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


describe("display-row transcript viewport integration", () => {
  function transcriptLines(frame: string): string[] {
    const lines = stripAnsi(frame).replace(/\n$/, "").split("\n");
    const end = lines.findIndex((line, index) => index >= 2 && /^─+$/.test(line));
    return lines
      .slice(2, end === -1 ? undefined : end)
      .filter((line) => !line.startsWith("↑ Jump to bottom"));
  }

  function isHintLine(line: string): boolean {
    return /hidden (above|below)/.test(line);
  }

  function stripScrollbar(line: string): string {
    return line.replace(/\s*[│█]$/u, "");
  }

  function mutableScrollSession(initial: readonly TuiEntry[]) {
    let view = baseView({ entries: initial });
    const listeners = new Set<() => void>();
    const notify = (): void => {
      for (const listener of listeners) listener();
    };
    const session = {
      view: () => view,
      onChange: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      scrollTranscript: (delta: number) => {
        view = { ...view, scrollOffset: Math.max(0, view.scrollOffset + delta) };
        notify();
      },
      jumpToBottom: () => {
        view = { ...view, scrollOffset: 0 };
        notify();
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
    return {
      session,
      setEntries: (entries: readonly TuiEntry[]) => {
        view = { ...view, entries };
        notify();
      },
      setScrollOffset: (scrollOffset: number) => {
        view = { ...view, scrollOffset };
        notify();
      },
    };
  }

  it("scrolls a long no-space CJK paragraph one display row per offset with stable frame height", async () => {
    const text = "中文长段落没有空格".repeat(60);
    const entries = [agent("long", text)];
    const { session } = scrollSession(entries);
    const { instance, stdout } = renderViewport(24, session);
    try {
      await instance.waitUntilRenderFlush();
      await waitForFrame(() => stdout.frames.some((frame) => stripAnsi(frame).includes("中文")));
      await flush();

      const columns = 80;
      const expectedRows = expandTranscriptRows(entries, { columns }).rows;
      expect(expectedRows.length).toBeGreaterThan(4);
      const first = transcriptLines(lastContentFrame(stdout));
      expect(first.length).toBeLessThanOrEqual(24);
      // Offset 0: bottom-anchored content plus a hidden-above hint.
      expect(first.filter(isHintLine).every((line) => line.includes("hidden above"))).toBe(true);
      expect(first.some((line) => line.includes("hidden below"))).toBe(false);
      const contentAtBottom = first.filter((line) => !isHintLine(line));
      expect(contentAtBottom.at(-1)).toBe(expectedRows.at(-1)!.text);
      const budget = contentAtBottom.length;
      expect(budget).toBeGreaterThan(0);

      let previousContent = contentAtBottom;
      for (let offset = 1; offset <= 3; offset += 1) {
        session.scrollTranscript?.(1);
        await flush();
        const frame = lastContentFrame(stdout);
        const lines = transcriptLines(frame);
        expect(lines.length).toBeLessThanOrEqual(24);
        const content = lines.filter((line) => !isHintLine(line));
        expect(content).toHaveLength(Math.min(expectedRows.length, budget));
        // Each offset step shifts the content window by exactly one row:
        // an older row enters at the top and the newest leaves the bottom.
        expect(content.slice(1)).toEqual(previousContent.slice(0, -1));
        const window = windowDisplayRows(expectedRows, budget, offset);
        expect(content).toEqual(window.rows.map((row) => row.text));
        expect(lines.filter(isHintLine).join("\n")).toContain(`${window.hiddenAbove} line`);
        previousContent = content;
      }
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
      instance.cleanup();
    }
  });

  it("streaming appends keep offset 0 bottom-anchored and offset > 0 window-stable", async () => {
    const initial = Array.from({ length: 20 }, (_, index) => agent(`a${index}`, `msg-${String(index).padStart(2, "0")}`));
    const mutable = mutableScrollSession(initial);
    const { instance, stdout } = renderViewport(24, mutable.session);
    try {
      await instance.waitUntilRenderFlush();
      await waitForFrame(() => stdout.frames.some((frame) => stripAnsi(frame).includes("msg-19")));
      await flush();

      // Offset 0 follows the newest row as content streams in.
      mutable.setEntries([...initial, agent("new", "msg-new")]);
      await flush();
      expect(lastContentFrame(stdout)).toContain("msg-new");
      expect(lastContentFrame(stdout)).toContain("msg-19");

      // Scrolled up: the visible source rows stay stable while newer rows are
      // appended below (hidden count grows instead of shifting the window).
      mutable.setScrollOffset(3);
      await flush();
      const beforeLines = transcriptLines(lastContentFrame(stdout));
      const beforeContent = beforeLines.filter((line) => !isHintLine(line)).map(stripScrollbar);
      expect(beforeContent.length).toBeGreaterThan(0);

      mutable.setEntries([...initial, agent("new", "msg-new"), agent("newer", "msg-newer")]);
      await flush();
      const afterFrame = stripAnsi(lastContentFrame(stdout));
      const afterLines = transcriptLines(afterFrame);
      const afterContent = afterLines.filter((line) => !isHintLine(line)).map(stripScrollbar);
      expect(afterContent).toEqual(beforeContent);
      expect(afterFrame).not.toContain("msg-newer");
      expect(afterFrame).toContain("hidden below");
      expect(afterFrame).not.toContain("0 lines hidden");
      expect(afterFrame.replace(/\n$/, "").split("\n").length).toBeLessThanOrEqual(24);
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
      instance.cleanup();
    }
  });
});
