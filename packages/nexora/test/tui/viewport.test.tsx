import { describe, expect, it } from "vitest";
import { render as renderInk } from "ink";

import { TuiApp, entryLineCount, fitTranscriptEntries, wrappedLineCount } from "../../src/tui/app.js";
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
    rulePanel: null,
    toolFocus: { active: false, id: null },
    skippedTools: [],
    ...overrides,
  };
}

function agent(id: string, text: string): TuiEntry {
  return { id, kind: "agent", title: "agent", text };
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

describe("fitTranscriptEntries", () => {
  it("keeps the newest entries when the row budget is limited", () => {
    const entries = [agent("0", "m0"), agent("1", "m1"), agent("2", "m2"), agent("3", "m3")];
    expect(fitTranscriptEntries(entries, 2, 80).map((entry) => entry.id)).toEqual(["2", "3"]);
  });

  it("returns the same array when everything fits", () => {
    const entries = [agent("0", "m0"), agent("1", "m1")];
    expect(fitTranscriptEntries(entries, 10, 80)).toBe(entries);
  });

  it("drops everything when the budget is non-positive", () => {
    expect(fitTranscriptEntries([agent("0", "m0")], 0, 80)).toEqual([]);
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
});
