import { describe, expect, it } from "vitest";
import { render as renderInk } from "ink";

import { TuiApp, type TuiSessionPort } from "../../src/tui/app.js";
import type { TuiSessionView } from "../../src/tui/session.js";
import type { TuiEntry } from "../../src/tui/transcript.js";
import { FakeStdin, FakeStdout, renderScreen, stripAnsi, waitForFrame } from "./render-harness.js";

const ESC = "\u001B";
const ST = `${ESC}\\`;
const OSC8_PREFIX = `${ESC}]8;;`;

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

function baseView(entries: readonly TuiEntry[]): TuiSessionView {
  return {
    threadId: "thread-link-1",
    status: "idle",
    running: false,
    entries,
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
  };
}

function entry(kind: TuiEntry["kind"], text: string): TuiEntry {
  return { id: `${kind}-1`, kind, title: kind, text };
}

function sessionFor(view: TuiSessionView): TuiSessionPort {
  return {
    view: () => view,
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
}

async function renderEntries(
  entries: readonly TuiEntry[],
  options: { readonly cellDiff?: "1" | "0"; readonly columns?: number } = {},
): Promise<string> {
  const previous = process.env.NEXORA_TUI_CELL_DIFF;
  if (options.cellDiff === "0") process.env.NEXORA_TUI_CELL_DIFF = "0";
  else delete process.env.NEXORA_TUI_CELL_DIFF;
  try {
    const stdout = new FakeStdout(options.columns ?? 80);
    const stdin = new FakeStdin();
    const stderr = new FakeStdout(80);
    const instance = renderInk(
      <TuiApp session={sessionFor(baseView(entries))} onExit={() => undefined} />,
      {
        exitOnCtrlC: false,
        interactive: true,
        patchConsole: false,
        incrementalRendering: true,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
      },
    );
    try {
      await waitForFrame(() => stdout.frames.length > 0);
      await flush();
      return stdout.frames.join("");
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
      instance.cleanup();
      if (previous === undefined) delete process.env.NEXORA_TUI_CELL_DIFF;
      else process.env.NEXORA_TUI_CELL_DIFF = previous;
    }
  } finally {
    if (previous === undefined) delete process.env.NEXORA_TUI_CELL_DIFF;
    else process.env.NEXORA_TUI_CELL_DIFF = previous;
  }
}

describe("transcript link rendering", () => {
  it("wraps markdown links in OSC 8 and shows only the label on screen", async () => {
    const raw = await renderEntries([entry("agent", "read [the docs](https://example.com/docs) now")]);

    expect(raw).toContain(`${OSC8_PREFIX}https://example.com/docs${ST}the docs${OSC8_PREFIX}${ST}`);

    const screen = renderScreen(raw);
    expect(screen).toContain("read the docs now");
    expect(screen).not.toContain("https://");
    expect(screen).not.toContain("]8;");
  });

  it("wraps bare URLs in OSC 8 for user and reasoning entries too", async () => {
    for (const kind of ["user", "agent", "reasoning"] as const) {
      const raw = await renderEntries([entry(kind, "visit https://example.com/a now")]);
      expect(raw).toContain(`${OSC8_PREFIX}https://example.com/a${ST}https://example.com/a${OSC8_PREFIX}${ST}`);
      const screen = renderScreen(raw);
      expect(screen).toContain("visit https://example.com/a now");
      expect(screen).not.toContain("]8;");
      expect(stripAnsi(raw)).toContain("https://example.com/a");
    }
  });

  it("does not emit OSC 8 sequences for text without links", async () => {
    const raw = await renderEntries([entry("agent", "plain text with no targets")]);
    expect(raw).not.toContain(OSC8_PREFIX);
    expect(renderScreen(raw)).toContain("plain text with no targets");
  });

  it("passes OSC 8 through both cell-diff and line-diff paths with matching visible text", async () => {
    const text = "see [docs](https://example.com/docs) and https://example.org/x";
    const screens: string[] = [];
    for (const cellDiff of ["1", "0"] as const) {
      const raw = await renderEntries([entry("agent", text)], { cellDiff });
      expect(raw).toContain(`${OSC8_PREFIX}https://example.com/docs${ST}docs${OSC8_PREFIX}${ST}`);
      expect(raw).toContain(`${OSC8_PREFIX}https://example.org/x${ST}https://example.org/x${OSC8_PREFIX}${ST}`);
      const screen = renderScreen(raw);
      expect(screen).toContain("see docs and https://example.org/x");
      expect(screen).not.toContain("]8;");
      // The markdown target never leaks as visible text.
      expect(screen).not.toContain("/docs");
      screens.push(screen);
    }
    expect(screens[0]).toBe(screens[1]);
  });
});
