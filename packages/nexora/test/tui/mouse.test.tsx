import { describe, expect, it } from "vitest";
import { render as renderInk } from "ink";

import { renderTui, TuiApp, type TuiSessionPort } from "../../src/tui/app.js";
import {
  MOUSE_REPORT_DISABLE,
  MOUSE_REPORT_ENABLE,
  parseMouseSequence,
} from "../../src/tui/mouse.js";
import type { TuiApprovalRequest } from "../../src/tui/approval-controller.js";
import type { TuiSessionView } from "../../src/tui/session.js";
import type { TuiEntry } from "../../src/tui/transcript.js";
import { FakeStdin, FakeStdout, stripAnsi } from "./render-harness.js";

/** Ink throttles its output, so input-driven repaints need a real timer flush. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

function baseView(overrides: Partial<TuiSessionView> = {}): TuiSessionView {
  return {
    threadId: "thread-mouse-1",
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

/** A stateful session that mirrors the real `TuiSession.scrollTranscript` clamp. */
function scrollSession(entries: readonly TuiEntry[]) {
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

/** Stateful drag-selection session with a clipboard spy and notice feedback. */
function dragSession(
  entries: readonly TuiEntry[],
  overrides: Partial<TuiSessionView> = {},
) {
  let view = baseView({ entries, ...overrides });
  const listeners = new Set<() => void>();
  const copied: string[] = [];
  const emit = (): void => {
    for (const listener of listeners) listener();
  };
  const update = (overrides: Partial<TuiSessionView>): void => {
    view = { ...view, ...overrides };
    emit();
  };
  const session = {
    view: () => view,
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    scrollTranscript: (delta: number) => {
      view = { ...view, scrollOffset: Math.max(0, view.scrollOffset + delta) };
      emit();
    },
    copyText: async (text: string) => {
      copied.push(text);
      view = { ...view, notice: { text: "Copied to clipboard", tone: "success" } };
      emit();
      return { status: "ok" };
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
  return { session, copied, view: () => view, update };
}

async function mountMouseApp(
  entries: readonly TuiEntry[],
  options: { readonly columns?: number; readonly rows?: number; readonly overrides?: Partial<TuiSessionView> } = {},
) {
  const env = dragSession(entries, options.overrides ?? {});
  const stdout = new FakeStdout(options.columns ?? 80);
  stdout.rows = options.rows ?? 24;
  const stdin = new FakeStdin();
  const stderr = new FakeStdout(options.columns ?? 80);
  const instance = renderInk(
    <TuiApp session={env.session} onExit={() => undefined} />,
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
  await flush();
  return { ...env, stdin, stdout, instance };
}

describe("parseMouseSequence", () => {
  it("parses a wheel-up press, with or without the leading ESC", () => {
    expect(parseMouseSequence("[<64;10;20M")).toEqual({ button: 64, x: 10, y: 20, kind: "press" });
    expect(parseMouseSequence("\u001b[<64;10;20M")).toEqual({ button: 64, x: 10, y: 20, kind: "press" });
  });

  it("parses a wheel-down press", () => {
    expect(parseMouseSequence("[<65;3;40M")).toEqual({ button: 65, x: 3, y: 40, kind: "press" });
  });

  it("parses a button release", () => {
    expect(parseMouseSequence("[<0;1;1m")).toEqual({ button: 0, x: 1, y: 1, kind: "release" });
  });

  it("parses a left-button drag as a motion button code", () => {
    expect(parseMouseSequence("[<32;8;9M")).toEqual({ button: 32, x: 8, y: 9, kind: "press" });
  });

  it("returns null for non-mouse input", () => {
    expect(parseMouseSequence("hello")).toBeNull();
    expect(parseMouseSequence("")).toBeNull();
    expect(parseMouseSequence("[<64;10;20X")).toBeNull();
    expect(parseMouseSequence("[<a;b;cM")).toBeNull();
    expect(parseMouseSequence("[<64;10M")).toBeNull();
  });
});

describe("TuiApp mouse scrolling", () => {
  it("scrolls history up on wheel-up and down on wheel-down by rows", async () => {
    // 8 one-row entries in a short viewport (12 rows): total 8 rows, budget 2,
    // so maxScrollLines is 6. The wheel scrolls `scrollSpeed` (3) rows per notch.
    const entries = Array.from({ length: 8 }, (_, index) => agent(`a${index}`, `m${index}`));
    const { session } = scrollSession(entries);
    const stdout = new FakeStdout(80);
    stdout.rows = 12;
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
    // Import of the component happens lazily in this test file; ensure the
    // input handler is installed before feeding mouse bytes.
    await instance.waitUntilRenderFlush();
    await flush();

    // Wheel up: page toward older history by `scrollSpeed` (3) rows at a time.
    stdin.feed("\u001b[<64;10;20M");
    await flush();
    expect(session.view().scrollOffset).toBe(3);

    stdin.feed("\u001b[<64;10;20M");
    await flush();
    expect(session.view().scrollOffset).toBe(6);

    // Clamped at the oldest row: 8 rows - 1 budget = 7.
    stdin.feed("\u001b[<64;10;20M");
    await flush();
    expect(session.view().scrollOffset).toBe(7);

    // Wheel down returns toward the newest row.
    stdin.feed("\u001b[<65;10;20M");
    await flush();
    expect(session.view().scrollOffset).toBe(4);

    stdin.feed("\u001b[<65;10;20M");
    await flush();
    expect(session.view().scrollOffset).toBe(1);

    stdin.feed("\u001b[<65;10;20M");
    await flush();
    expect(session.view().scrollOffset).toBe(0);

    // A release event carries no scroll action.
    stdin.feed("\u001b[<64;10;20m");
    await flush();
    expect(session.view().scrollOffset).toBe(0);

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it("does not leak a mouse sequence into the composer", async () => {
    const { session } = scrollSession([agent("a0", "m0"), agent("a1", "m1")]);
    const stdout = new FakeStdout(80);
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
    await flush();

    stdin.feed("\u001b[<64;10;20M");
    await flush();

    // The wheel byte was consumed as a scroll, never inserted as composer text.
    const frames = stdout.frames.map((frame) => stripAnsi(frame));
    expect(frames.some((frame) => frame.includes("[<64;10;20M"))).toBe(false);

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });
});

describe("TuiApp mouse drag selection", () => {
  it("highlights on drag, does not copy on release, and copies the selection on right-click", async () => {
    const app = await mountMouseApp([agent("a", "hello world")]);
    try {
      // Transcript starts on terminal row 3 (header + separator). Agent text
      // starts at column 3 after the two-column `  ` prefix.
      app.stdin.feed("\u001b[<0;3;3M");
      app.stdin.feed("\u001b[<32;7;3M");
      await flush();
      expect(app.copied).toEqual([]);

      // Releasing finishes the selection but leaves copying to right-click.
      app.stdin.feed("\u001b[<0;7;3m");
      await flush();
      expect(app.copied).toEqual([]);

      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual(["hello"]);
      expect(app.stdout.frames.map((frame) => stripAnsi(frame)).join("")).toContain("! Copied to clipboard");

      // The selection survives the copy and can be copied again.
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual(["hello", "hello"]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it("maps scrolled coordinates using scrollOffset", async () => {
    const entries = Array.from({ length: 8 }, (_, index) => agent(`a${index}`, `m${index}`));
    const app = await mountMouseApp(entries, { rows: 18 });
    try {
      // One wheel notch scrolls up by scrollSpeed (3) rows. The window shows
      // an above-hint row first (terminal row 3), then content `m1` at
      // terminal row 4 — not the newest `m4` or top `m0`.
      app.stdin.feed("\u001b[<64;10;20M");
      await flush();
      expect(app.view().scrollOffset).toBe(3);

      // The edge hint row is chrome and maps to no source text.
      app.stdin.feed("\u001b[<0;3;3M");
      app.stdin.feed("\u001b[<0;5;3m");
      await flush();
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual([]);

      app.stdin.feed("\u001b[<0;3;4M");
      app.stdin.feed("\u001b[<32;4;4M");
      app.stdin.feed("\u001b[<0;4;4m");
      await flush();
      expect(app.copied).toEqual([]);
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual(["m1"]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it("reserves the scrollbar column when mapping wrapped rows", async () => {
    // With two entries a one-column scrollbar shows, so content wraps at 9
    // columns: row 1 is `  0123456`, row 2 starts with `7`. A taller terminal
    // keeps that transcript visible while the wrapped placeholder fills chrome.
    const app = await mountMouseApp([
      agent("a", "0123456789"),
      agent("b", "x"),
    ], { columns: 10, rows: 40 });
    try {
      app.stdin.feed("\u001b[<0;1;4M");
      app.stdin.feed("\u001b[<0;1;4m");
      await flush();
      expect(app.copied).toEqual([]);
      app.stdin.feed("\u001b[<2;5;5M");
      await flush();
      expect(app.copied).toEqual(["7"]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it("selects across entries and rows", async () => {
    const app = await mountMouseApp([agent("a", "alpha"), agent("b", "beta")]);
    try {
      app.stdin.feed("\u001b[<0;3;3M");
      app.stdin.feed("\u001b[<32;5;4M");
      app.stdin.feed("\u001b[<0;5;4m");
      await flush();
      expect(app.copied).toEqual([]);
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual(["alpha\nbet"]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it("does not copy an empty selection", async () => {
    const app = await mountMouseApp([agent("a", "hi")]);
    try {
      // Column 1 is only the prefix chrome; releasing on the same cell selects
      // no source text.
      app.stdin.feed("\u001b[<0;1;3M");
      app.stdin.feed("\u001b[<0;1;3m");
      await flush();
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual([]);
      expect(app.stdout.frames.map((frame) => stripAnsi(frame)).join("")).not.toContain("! Copied to clipboard");
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it("clears the old selection on a click elsewhere and replaces it on a new drag", async () => {
    const app = await mountMouseApp([agent("a", "hello world")]);
    try {
      app.stdin.feed("\u001b[<0;3;3M");
      app.stdin.feed("\u001b[<32;7;3M");
      app.stdin.feed("\u001b[<0;7;3m");
      await flush();
      // A click on the header clears the transcript selection.
      app.stdin.feed("\u001b[<0;1;1M");
      app.stdin.feed("\u001b[<0;1;1m");
      await flush();
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual([]);

      // A new drag replaces the previous selection.
      app.stdin.feed("\u001b[<0;3;3M");
      app.stdin.feed("\u001b[<0;7;3m");
      app.stdin.feed("\u001b[<0;9;3M");
      app.stdin.feed("\u001b[<32;13;3M");
      app.stdin.feed("\u001b[<0;13;3m");
      await flush();
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual(["world"]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it("ignores non-left buttons and wheel releases", async () => {
    const app = await mountMouseApp([agent("a", "hello")]);
    try {
      app.stdin.feed("\u001b[<2;3;3M");
      app.stdin.feed("\u001b[<2;7;3m");
      app.stdin.feed("\u001b[<64;3;3m");
      await flush();
      expect(app.copied).toEqual([]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it("ignores right-click while an overlay is open, keeping the selection afterwards", async () => {
    const overlays: ReadonlyArray<{
      readonly label: string;
      readonly open: Partial<TuiSessionView>;
      readonly close: Partial<TuiSessionView>;
    }> = [
      { label: "help", open: { help: ["help line"] }, close: { help: null } },
      {
        label: "approval",
        open: { approval: { title: "approval · read_file (read)", target: null } as TuiApprovalRequest },
        close: { approval: null },
      },
      { label: "resume picker", open: { picker: { items: [], index: 0 } }, close: { picker: null } },
      { label: "model picker", open: { modelPicker: { items: [], index: 0 } }, close: { modelPicker: null } },
      { label: "skill picker", open: { skillPicker: { items: [], index: 0 } }, close: { skillPicker: null } },
      { label: "permissions picker", open: { permissionsPicker: { items: [], index: 0 } }, close: { permissionsPicker: null } },
      { label: "mcp panel", open: { mcpPanel: [] }, close: { mcpPanel: null } },
      { label: "rule panel", open: { rulePanel: [] }, close: { rulePanel: null } },
    ];
    const app = await mountMouseApp([agent("a", "hello")]);
    try {
      app.stdin.feed("\u001b[<0;3;3M");
      app.stdin.feed("\u001b[<32;7;3M");
      app.stdin.feed("\u001b[<0;7;3m");
      await flush();
      expect(app.copied).toEqual([]);

      for (const overlay of overlays) {
        app.update(overlay.open);
        await flush();
        app.stdin.feed("\u001b[<2;10;10M");
        await flush();
        expect(app.copied, overlay.label).toEqual([]);

        app.update(overlay.close);
        await flush();
        app.stdin.feed("\u001b[<2;10;10M");
        await flush();
        expect(app.copied, overlay.label).toEqual(["hello"]);
        // Clear the spy and keep exercising the same retained selection.
        app.copied.length = 0;
      }
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it.each([
    { label: "a modal dialog", overrides: { help: ["help line"] } },
    { label: "keyboard tool focus", overrides: { toolFocus: { active: true, id: null } } },
    { label: "a running Turn", overrides: { running: true, status: "sampling" as const } },
  ])("ignores drag selection while $label is active", async ({ overrides }) => {
    const app = await mountMouseApp([agent("a", "hello")], { overrides });
    try {
      app.stdin.feed("\u001b[<0;3;3M");
      app.stdin.feed("\u001b[<32;7;3M");
      app.stdin.feed("\u001b[<0;7;3m");
      await flush();
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual([]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });
});

describe("TuiApp composer mouse selection", () => {
  it("selects composer text with left drag, keeps the highlight, and copies on right-click", async () => {
    const app = await mountMouseApp([agent("a", "hello world")]);
    try {
      app.stdin.feed("hello world");
      await flush();
      // Composer content row 1 is terminal row 6 (header 1, separator 2,
      // transcript 3, separator 4, top border 5). Content column 1 starts at
      // terminal column 3 after the border and paddingX; the `> ` prefix takes
      // content columns 1-2, so `h` is at content column 3 / terminal column 5.
      app.stdin.feed("\u001b[<0;5;6M");
      app.stdin.feed("\u001b[<32;7;6M");
      app.stdin.feed("\u001b[<0;7;6m");
      await flush();
      expect(app.copied).toEqual([]);

      app.stdin.feed("\u001b[<2;10;6M");
      await flush();
      expect(app.copied).toEqual(["hel"]);
      expect(app.stdout.frames.map((frame) => stripAnsi(frame)).join("")).toContain("! Copied to clipboard");

      // The composer selection stays highlighted after copying.
      app.stdin.feed("\u001b[<2;10;6M");
      await flush();
      expect(app.copied).toEqual(["hel", "hel"]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it("maps composer text across soft-wrapped rows and ignores border/padding presses", async () => {
    const app = await mountMouseApp([agent("a", "x")], { columns: 12 });
    try {
      app.stdin.feed("abcdefghij");
      await flush();
      // A press on the border/padding does not start a composer selection.
      app.stdin.feed("\u001b[<0;1;6M");
      app.stdin.feed("\u001b[<32;5;6M");
      app.stdin.feed("\u001b[<0;5;6m");
      await flush();
      app.stdin.feed("\u001b[<2;5;6M");
      await flush();
      expect(app.copied).toEqual([]);

      // Content width is 8: row 1 holds `> abcdef` (f at content col 8) and
      // row 2 holds `ghij` (g at content col 1). Drag d..g across the soft wrap.
      app.stdin.feed("\u001b[<0;8;6M");
      app.stdin.feed("\u001b[<32;3;7M");
      app.stdin.feed("\u001b[<0;3;7m");
      await flush();
      app.stdin.feed("\u001b[<2;5;6M");
      await flush();
      expect(app.copied).toEqual(["defg"]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it("maps composer mouse selection across explicit newlines", async () => {
    const app = await mountMouseApp([agent("a", "hello world")]);
    try {
      app.stdin.feed("ab");
      app.stdin.feed("\u001b[13;2u"); // Shift+Enter -> hard newline
      app.stdin.feed("cd");
      await flush();
      // Row 1 is `> ab▌`, row 2 is `cd` with the cursor at its end.
      app.stdin.feed("\u001b[<0;5;6M"); // `a`: content col 3 -> terminal col 5
      app.stdin.feed("\u001b[<32;4;7M"); // `d`: row 2 content col 2 -> terminal col 4
      app.stdin.feed("\u001b[<0;4;7m");
      await flush();
      app.stdin.feed("\u001b[<2;5;6M");
      await flush();
      expect(app.copied).toEqual(["ab\ncd"]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it("clears a composer selection when a transcript drag starts", async () => {
    const app = await mountMouseApp([agent("a", "hello world")]);
    try {
      app.stdin.feed("alpha beta");
      await flush();
      // Select "al" in the composer first.
      app.stdin.feed("\u001b[<0;5;6M");
      app.stdin.feed("\u001b[<32;6;6M");
      app.stdin.feed("\u001b[<0;6;6m");
      await flush();
      // Starting a transcript selection clears the composer selection.
      app.stdin.feed("\u001b[<0;3;3M");
      app.stdin.feed("\u001b[<32;7;3M");
      app.stdin.feed("\u001b[<0;7;3m");
      await flush();
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual(["hello"]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it("clears a transcript selection when a composer drag starts", async () => {
    const app = await mountMouseApp([agent("a", "hello world")]);
    try {
      app.stdin.feed("alpha beta");
      await flush();
      // Select "hello" in the transcript, then "al" in the composer.
      app.stdin.feed("\u001b[<0;3;3M");
      app.stdin.feed("\u001b[<32;7;3M");
      app.stdin.feed("\u001b[<0;7;3m");
      app.stdin.feed("\u001b[<0;5;6M");
      app.stdin.feed("\u001b[<32;6;6M");
      app.stdin.feed("\u001b[<0;6;6m");
      await flush();
      // Typing replaces the composer selection without touching the clipboard.
      app.stdin.feed("X");
      await flush();
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual([]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });

  it("copies a browse-mode keyboard selection with right-click", async () => {
    const app = await mountMouseApp([agent("a", "hello world")], {
      overrides: { toolFocus: { active: true, id: "a" } },
    });
    try {
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual([]);

      app.stdin.feed("\u001b[1;2C"); // Shift+Right -> select "h"
      await flush();
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual(["h"]);

      app.stdin.feed("\u001b[1;2C"); // Shift+Right -> select "he"
      await flush();
      app.stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(app.copied).toEqual(["h", "he"]);
    } finally {
      app.instance.unmount();
      await app.instance.waitUntilExit();
      app.instance.cleanup();
    }
  });
});

describe("renderTui mouse reporting", () => {
  async function runWith(stdout: FakeStdout): Promise<string[]> {
    const session = {
      view: () => baseView(),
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
    const stdin = new FakeStdin();
    let ready!: () => void;
    const mounted = new Promise<void>((resolve) => { ready = resolve; });
    const running = renderTui({ session, interactive: true, patchConsole: false,
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: new FakeStdout(80) as unknown as NodeJS.WriteStream, onReady: ready });
    await mounted;
    stdin.feed("\u0003");
    expect(await running).toBe(130);
    return stdout.protocol;
  }

  it("enables SGR mouse reporting on a TTY and disables it on exit", async () => {
    const protocol = await runWith(new FakeStdout(80));
    expect(protocol).toContain(MOUSE_REPORT_ENABLE);
    expect(protocol).toContain(MOUSE_REPORT_DISABLE);
    expect(protocol.indexOf(MOUSE_REPORT_ENABLE)).toBeLessThan(protocol.indexOf(MOUSE_REPORT_DISABLE));
  });

  it("does not write mouse sequences when stdout is not a TTY", async () => {
    const stdout = new FakeStdout(80);
    stdout.isTTY = false;
    const protocol = await runWith(stdout);
    expect(protocol).not.toContain(MOUSE_REPORT_ENABLE);
    expect(protocol).not.toContain(MOUSE_REPORT_DISABLE);
  });
});
