import { describe, expect, it } from "vitest";
import { render as renderInk } from "ink";

import { renderTui, TuiApp, type TuiSessionPort } from "../../src/tui/app.js";
import {
  MOUSE_REPORT_DISABLE,
  MOUSE_REPORT_ENABLE,
  parseMouseSequence,
} from "../../src/tui/mouse.js";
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
