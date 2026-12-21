import { describe, expect, it } from "vitest";

import {
  createClipboardWriter,
  type ClipboardCommandRunner,
  type ClipboardWriteResult,
  type StdoutWriter,
} from "../../../src/adapters/terminal/clipboard-writer.js";

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly stdin: string;
}

function fakeRunner(script: (call: Call) => Promise<ClipboardWriteResult>): {
  readonly run: ClipboardCommandRunner;
  readonly calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    run: async (program, args, stdin) => {
      calls.push({ program, args, stdin });
      return script({ program, args, stdin });
    },
  };
}

function captureStdout(): { readonly write: StdoutWriter; readonly data: string[] } {
  const data: string[] = [];
  return { data, write: (chunk) => data.push(chunk) };
}

const missing = (): never => {
  throw Object.assign(new Error("command not found"), { code: "ENOENT" });
};

const ok = async (): Promise<ClipboardWriteResult> => ({ exitCode: 0 });

function osc52(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x1b\\`;
}

describe("clipboard writer", () => {
  it("writes via pbcopy on macOS and reports ok without OSC 52", async () => {
    const { run, calls } = fakeRunner(ok);
    const out = captureStdout();
    const write = createClipboardWriter({ platform: "darwin", run, writeStdout: out.write });

    await expect(write("hello")).resolves.toEqual({ status: "ok" });
    expect(calls).toEqual([{ program: "pbcopy", args: [], stdin: "hello" }]);
    expect(out.data).toEqual([]);
  });

  it("writes via wl-copy on Wayland when WAYLAND_DISPLAY is set", async () => {
    const { run, calls } = fakeRunner(ok);
    const write = createClipboardWriter({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
      run,
    });

    await expect(write("hello")).resolves.toEqual({ status: "ok" });
    expect(calls).toEqual([{ program: "wl-copy", args: [], stdin: "hello" }]);
  });

  it("writes via xclip -selection clipboard on X11 when DISPLAY is set", async () => {
    const { run, calls } = fakeRunner(ok);
    const write = createClipboardWriter({ platform: "linux", env: { DISPLAY: ":0" }, run });

    await expect(write("hello")).resolves.toEqual({ status: "ok" });
    expect(calls).toEqual([{ program: "xclip", args: ["-selection", "clipboard"], stdin: "hello" }]);
  });

  it("writes via clip.exe on Windows", async () => {
    const { run, calls } = fakeRunner(ok);
    const write = createClipboardWriter({ platform: "win32", run });

    await expect(write("hello")).resolves.toEqual({ status: "ok" });
    expect(calls).toEqual([{ program: "clip.exe", args: [], stdin: "hello" }]);
  });

  it("reports no_command and falls back to OSC 52 when the command is missing", async () => {
    const { run, calls } = fakeRunner(() => missing());
    const out = captureStdout();
    const write = createClipboardWriter({ platform: "darwin", run, writeStdout: out.write });

    await expect(write("hello")).resolves.toEqual({ status: "no_command", program: "pbcopy" });
    expect(calls).toEqual([{ program: "pbcopy", args: [], stdin: "hello" }]);
    expect(out.data).toEqual([osc52("hello")]);
  });

  it("reports failed and falls back to OSC 52 for any other command error", async () => {
    const { run } = fakeRunner(async () => {
      throw Object.assign(new Error("boom"), { code: "clipboard_command_failed" });
    });
    const out = captureStdout();
    const write = createClipboardWriter({ platform: "darwin", run, writeStdout: out.write });

    await expect(write("hello")).resolves.toEqual({ status: "failed" });
    expect(out.data).toEqual([osc52("hello")]);
  });

  it("reports failed and falls back to OSC 52 on a non-zero exit", async () => {
    const { run } = fakeRunner(async () => ({ exitCode: 1 }));
    const out = captureStdout();
    const write = createClipboardWriter({ platform: "darwin", run, writeStdout: out.write });

    await expect(write("hello")).resolves.toEqual({ status: "failed" });
    expect(out.data).toEqual([osc52("hello")]);
  });

  it("reports failed on headless Linux but still emits OSC 52", async () => {
    const { run, calls } = fakeRunner(ok);
    const out = captureStdout();
    const write = createClipboardWriter({ platform: "linux", env: {}, run, writeStdout: out.write });

    await expect(write("hello")).resolves.toEqual({ status: "failed" });
    expect(calls).toEqual([]);
    expect(out.data).toEqual([osc52("hello")]);
  });

  it("reports unsupported_platform without running or emitting", async () => {
    const { run, calls } = fakeRunner(ok);
    const out = captureStdout();
    const write = createClipboardWriter({ platform: "freebsd", run, writeStdout: out.write });

    await expect(write("hello")).resolves.toEqual({ status: "unsupported_platform", platform: "freebsd" });
    expect(calls).toEqual([]);
    expect(out.data).toEqual([]);
  });

  it("encodes multi-byte text as UTF-8 base64 in the OSC 52 sequence", async () => {
    const text = "hello 世界 👋";
    const { run } = fakeRunner(() => missing());
    const out = captureStdout();
    const write = createClipboardWriter({ platform: "linux", env: { DISPLAY: ":0" }, run, writeStdout: out.write });

    await write(text);
    expect(out.data).toEqual([`\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x1b\\`]);
  });
});
