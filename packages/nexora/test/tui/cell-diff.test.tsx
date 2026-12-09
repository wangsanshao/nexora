import { describe, expect, it } from "vitest";
import { Text, render as renderInk } from "ink";

import { FakeStdin, FakeStdout } from "./render-harness.js";

/**
 * Ink throttles its output, so a rerender needs a real timer flush before the
 * diff reaches the stream.
 */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

const clearTerminal = "\u001b[2J\u001b[3J\u001b[H";

function renderLine(stdout: FakeStdout, stdin: FakeStdin, text: string) {
  const stderr = new FakeStdout(80);
  const instance = renderInk(<Text>{text}</Text>, {
    exitOnCtrlC: false,
    interactive: true,
    patchConsole: false,
    incrementalRendering: true,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
  });
  return instance;
}

describe("cell-level diff", () => {
  it("writes only the changed cell for a single-cell edit and never clears the terminal", async () => {
    const stdout = new FakeStdout(80);
    const stdin = new FakeStdin();
    const line = "a".repeat(40);

    const instance = renderLine(stdout, stdin, line);
    await instance.waitUntilRenderFlush();
    await flush();

    // Isolate the edit delta from the initial full frame + cursor hide.
    stdout.frames.length = 0;

    const changed = "a".repeat(20) + "X" + "a".repeat(19);
    instance.rerender(<Text>{changed}</Text>);
    await instance.waitUntilRenderFlush();
    await flush();

    expect(stdout.frames.length).toBeGreaterThan(0);
    const delta = stdout.frames.join("");
    // A cell-level diff writes the one changed glyph plus cursor/position
    // escapes, never the whole 40-column line. The line itself is 40 bytes, so
    // the delta must be strictly smaller than a full-line rewrite.
    expect(Buffer.byteLength(delta)).toBeLessThan(40);
    expect(delta).toContain("X");
    expect(delta).not.toContain(clearTerminal);

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it("emits zero output for a static frame", async () => {
    const stdout = new FakeStdout(80);
    const stdin = new FakeStdin();
    const line = "a".repeat(40);

    const instance = renderLine(stdout, stdin, line);
    await instance.waitUntilRenderFlush();
    await flush();

    stdout.frames.length = 0;
    instance.rerender(<Text>{line}</Text>);
    await instance.waitUntilRenderFlush();
    await flush();

    expect(stdout.frames).toHaveLength(0);

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it("falls back to the line-level diff when NEXORA_TUI_CELL_DIFF=0", async () => {
    process.env.NEXORA_TUI_CELL_DIFF = "0";
    try {
      const stdout = new FakeStdout(80);
      const stdin = new FakeStdin();
      const line = "a".repeat(40);

      const instance = renderLine(stdout, stdin, line);
      await instance.waitUntilRenderFlush();
      await flush();

      stdout.frames.length = 0;
      const changed = "a".repeat(20) + "X" + "a".repeat(19);
      instance.rerender(<Text>{changed}</Text>);
      await instance.waitUntilRenderFlush();
      await flush();

      const delta = stdout.frames.join("");
      // The line-level diff rewrites the whole changed line, so the delta is
      // at least as large as the 40-column line itself.
      expect(Buffer.byteLength(delta)).toBeGreaterThanOrEqual(40);

      instance.unmount();
      await instance.waitUntilExit();
      instance.cleanup();
    } finally {
      delete process.env.NEXORA_TUI_CELL_DIFF;
    }
  });
});
