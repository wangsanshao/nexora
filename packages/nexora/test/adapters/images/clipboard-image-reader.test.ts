import { describe, expect, it } from "vitest";

import {
  createClipboardImageReader,
  type ClipboardCommandResult,
  type ClipboardCommandRunner,
} from "../../../src/adapters/images/clipboard-image-reader.js";
import { PNG_IMAGE } from "../../fixtures/image-input-fixture.js";

interface Call {
  readonly program: string;
  readonly args: readonly string[];
}

function fakeRunner(script: (call: Call) => Promise<ClipboardCommandResult>): {
  readonly run: ClipboardCommandRunner;
  readonly calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    run: async (program, args) => {
      calls.push({ program, args });
      return script({ program, args });
    },
  };
}

const missing = (): never => {
  throw Object.assign(new Error("command not found"), { code: "ENOENT" });
};

/** osascript writes data as the AppleScript literal `«data PNGf<hex>»`, not raw bytes. */
function macosPngOutput(png: Buffer): Buffer {
  return Buffer.from(`«data PNGf${png.toString("hex")}»`, "utf8");
}

describe("clipboard image reader", () => {
  it("reads PNG bytes from the macOS clipboard via osascript and hex-decodes them", async () => {
    const { run, calls } = fakeRunner(async () => ({ stdout: macosPngOutput(PNG_IMAGE), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "darwin", run });

    await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });
    expect(calls).toEqual([{ program: "osascript", args: ["-e", "the clipboard as «class PNGf»"] }]);
  });

  it("reports no_image when osascript exits non-zero", async () => {
    const { run } = fakeRunner(async () => ({ stdout: Buffer.alloc(0), exitCode: 1 }));
    const read = createClipboardImageReader({ platform: "darwin", run });
    await expect(read()).resolves.toEqual({ status: "no_image" });
  });

  it("reports no_image for an empty successful read", async () => {
    const { run } = fakeRunner(async () => ({ stdout: Buffer.alloc(0), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "darwin", run });
    await expect(read()).resolves.toEqual({ status: "no_image" });
  });

  it("reports failed when the macOS data literal cannot be decoded", async () => {
    const { run } = fakeRunner(async () => ({ stdout: Buffer.from("not a data literal", "utf8"), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "darwin", run });
    await expect(read()).resolves.toEqual({ status: "failed" });
  });

  it("reports no_command when the system command is missing", async () => {
    const { run } = fakeRunner(() => missing());
    const read = createClipboardImageReader({ platform: "darwin", run });
    await expect(read()).resolves.toEqual({ status: "no_command", program: "osascript" });
  });

  it("reports failed for any other command failure", async () => {
    const { run } = fakeRunner(async () => {
      throw Object.assign(new Error("boom"), { code: "clipboard_command_failed" });
    });
    const read = createClipboardImageReader({ platform: "darwin", run });
    await expect(read()).resolves.toEqual({ status: "failed" });
  });

  it("reads X11 via xclip with the image/png target as raw bytes", async () => {
    const { run, calls } = fakeRunner(async () => ({ stdout: Buffer.from(PNG_IMAGE), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "linux", env: { DISPLAY: ":0" }, run });

    await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });
    expect(calls).toEqual([{ program: "xclip", args: ["-selection", "clipboard", "-t", "image/png", "-o"] }]);
  });

  it("reads Wayland via wl-paste when WAYLAND_DISPLAY is set", async () => {
    const { run, calls } = fakeRunner(async () => ({ stdout: Buffer.from(PNG_IMAGE), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }, run });

    await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });
    expect(calls).toEqual([{ program: "wl-paste", args: ["--type", "image/png"] }]);
  });

  it("reports no_command for the X11 command when xclip is not installed", async () => {
    const { run } = fakeRunner(() => missing());
    const read = createClipboardImageReader({ platform: "linux", env: { DISPLAY: ":0" }, run });
    await expect(read()).resolves.toEqual({ status: "no_command", program: "xclip" });
  });

  it("reports failed on headless Linux with no display server", async () => {
    const { run, calls } = fakeRunner(async () => ({ stdout: Buffer.from(PNG_IMAGE), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "linux", env: {}, run });
    await expect(read()).resolves.toEqual({ status: "failed" });
    expect(calls).toEqual([]);
  });

  it("reports unsupported_platform for Windows (deferred to a later phase)", async () => {
    const { run, calls } = fakeRunner(async () => ({ stdout: Buffer.from(PNG_IMAGE), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "win32", run });
    await expect(read()).resolves.toEqual({ status: "unsupported_platform", platform: "win32" });
    expect(calls).toEqual([]);
  });
});
