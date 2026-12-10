import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  isTuiRenderDebugEnabled,
  noopTuiRenderDiagnostics,
  startTuiRenderDiagnostics,
} from "../../src/tui/render-diagnostics.js";

/** A write stream with just the TTY facts the diagnostics read. */
class FakeStream {
  columns = 80;
  rows = 24;
  isTTY = true;
  readonly chunks: string[] = [];

  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    return true;
  }
}

function readLogLines(directory: string): Array<Record<string, unknown>> {
  const files = readdirSync(directory).filter((name) => name.endsWith(".log"));
  expect(files).toHaveLength(1);
  const content = readFileSync(path.join(directory, files[0]!), "utf8");
  return content.trim().split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("render diagnostics", () => {
  it("enables only for NEXORA_TUI_DEBUG=1", () => {
    expect(isTuiRenderDebugEnabled({})).toBe(false);
    expect(isTuiRenderDebugEnabled({ NEXORA_TUI_DEBUG: "0" })).toBe(false);
    expect(isTuiRenderDebugEnabled({ NEXORA_TUI_DEBUG: "true" })).toBe(false);
    expect(isTuiRenderDebugEnabled({ NEXORA_TUI_DEBUG: "1" })).toBe(true);
  });

  it("is a no-op when disabled and does not wrap stdout", () => {
    const stream = new FakeStream();
    const handle = startTuiRenderDiagnostics({ stdout: stream as unknown as NodeJS.WriteStream, env: {} });
    expect(handle).toBeNull();
    // The write path is untouched: no log file, and the bytes pass through.
    stream.write("\u001b[2J\u001b[3J\u001b[H");
    expect(stream.chunks).toEqual(["\u001b[2J\u001b[3J\u001b[H"]);
    expect(noopTuiRenderDiagnostics.frame).toBeDefined();
  });

  it("logs control sequences, frame overflow and resize, then restores write", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "nexora-tui-diag-"));
    const stream = new FakeStream();
    try {
      const handle = startTuiRenderDiagnostics({ stdout: stream as unknown as NodeJS.WriteStream, env: { NEXORA_TUI_DEBUG: "1" }, directory });
      expect(handle).not.toBeNull();
      expect(handle!.file).toMatch(/tui-debug-\d+\.log$/);

      stream.write("\u001b[?1049h");
      stream.write("\u001b[2J\u001b[3J\u001b[H" + "line1\nline2\n");
      stream.write("\u001b[?25l");
      handle!.diagnostics.frame({
        frame: 3,
        columns: 80,
        rows: 24,
        chromeRows: 10,
        entryCount: 20,
        visibleEntries: 15,
        estimatedFrameHeight: 25,
      });
      handle!.diagnostics.resize(100, 30);
      handle!.close();

      // After close, the original write is restored: no further log records.
      stream.write("\u001b[?1049h");

      const lines = readLogLines(directory);
      const events = lines.map((line) => line.event);
      expect(events).toContain("tui.start");
      expect(events).toContain("tui.alt_screen");
      expect(events).toContain("tui.clear_terminal");
      expect(events).toContain("tui.cursor");
      expect(events).toContain("tui.frame");
      expect(events).toContain("tui.resize");

      // Alt-screen enter is captured exactly once (the post-close write is not).
      expect(lines.filter((line) => line.event === "tui.alt_screen")).toHaveLength(1);
      expect(lines.find((line) => line.event === "tui.alt_screen")).toMatchObject({ direction: "enter" });

      // The fullscreen clear reports the erase sequences and the written lines.
      const clear = lines.find((line) => line.event === "tui.clear_terminal")!;
      expect(clear).toMatchObject({ level: "warn", eraseScreen: 1, eraseScrollback: 1, newlines: 2, rows: 24 });

      // Frame height at/over the terminal height is a WARN with the estimate.
      const frame = lines.find((line) => line.event === "tui.frame")!;
      expect(frame.level).toBe("warn");
      expect(frame).toMatchObject({
        rows: 24,
        chromeRows: 10,
        entryCount: 20,
        visibleEntries: 15,
        estimatedFrameHeight: 25,
        overflow: true,
      });

      // Forwarded bytes are untouched by the wrapper.
      expect(stream.chunks).toEqual([
        "\u001b[?1049h",
        "\u001b[2J\u001b[3J\u001b[H" + "line1\nline2\n",
        "\u001b[?25l",
        "\u001b[?1049h",
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reports the last estimated frame height alongside a fullscreen clear", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "nexora-tui-diag-"));
    const stream = new FakeStream();
    try {
      const handle = startTuiRenderDiagnostics({ stdout: stream as unknown as NodeJS.WriteStream, env: { NEXORA_TUI_DEBUG: "1" }, directory })!;
      handle.diagnostics.frame({
        frame: 7,
        columns: 80,
        rows: 59,
        chromeRows: 10,
        entryCount: 40,
        visibleEntries: 38,
        estimatedFrameHeight: 55,
      });
      stream.write("\u001b[2J\u001b[3J\u001b[H" + "x".repeat(40) + "\n");
      handle.close();
      const clear = readLogLines(directory).find((line) => line.event === "tui.clear_terminal")!;
      // The estimate at the time of the overflow is attached for calibration.
      expect(clear.estimatedFrameHeight).toBe(55);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("logs a non-overflow frame at debug level", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "nexora-tui-diag-"));
    const stream = new FakeStream();
    try {
      const handle = startTuiRenderDiagnostics({ stdout: stream as unknown as NodeJS.WriteStream, env: { NEXORA_TUI_DEBUG: "1" }, directory })!;
      handle.diagnostics.frame({
        frame: 1,
        columns: 80,
        rows: 24,
        chromeRows: 10,
        entryCount: 5,
        visibleEntries: 5,
        estimatedFrameHeight: 15,
      });
      handle.close();
      const frame = readLogLines(directory).find((line) => line.event === "tui.frame")!;
      expect(frame.level).toBe("debug");
      expect(frame.overflow).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
