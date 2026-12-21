import { mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import {
  createClipboardImageReader,
  type ClipboardCommandResult,
  type ClipboardCommandRunner,
} from "../../../src/adapters/images/clipboard-image-reader.js";
import { JPEG_IMAGE, PNG_IMAGE } from "../../fixtures/image-input-fixture.js";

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

const PNGF_EXPR = "the clipboard as «class PNGf»";
const FURL_PATH_EXPR = "POSIX path of (the clipboard as «class furl»)";
const MAX_CLIPBOARD_READ_BYTES = 8 * 1024 * 1024;
/** Probes that force plain-Linux behavior regardless of the host running the tests. */
const NOT_WSL = { isWslInteropRegistered: () => false, readProcVersion: () => null };

/** Extracts the temp PNG path embedded in the native Windows PowerShell script. */
function windowsTempOutputPath(script: string): string {
  const match = /\$image\.Save\('((?:[^']|'')*)'/u.exec(script);
  if (match === null) throw new Error(`no Save path in script: ${script}`);
  return match[1]!.replace(/''/gu, "'");
}

/** osascript writes data as the AppleScript literal `«data <type><hex>»`, not raw bytes. */
function macosDataOutput(type: string, bytes: Buffer): Buffer {
  return Buffer.from(`«data ${type}${bytes.toString("hex")}»`, "utf8");
}

function macosPngOutput(png: Buffer): Buffer {
  return macosDataOutput("PNGf", png);
}

async function withTempDir<T>(run: (baseDir: string) => Promise<T>): Promise<T> {
  const baseDir = await mkdtemp(path.join(tmpdir(), "nexora-clipboard-reader-test-"));
  try {
    return await run(baseDir);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
}

describe("clipboard image reader", () => {
  it("reads PNG bytes from the macOS clipboard via osascript and hex-decodes them", async () => {
    const { run, calls } = fakeRunner(async () => ({ stdout: macosPngOutput(PNG_IMAGE), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "darwin", run });

    await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });
    expect(calls).toEqual([{ program: "osascript", args: ["-e", PNGF_EXPR] }]);
  });

  it("reports no_image when PNGf is unavailable and clipboard info confirms no image types", async () => {
    const { run, calls } = fakeRunner(async ({ args }) => {
      if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
      if (args[1] === "clipboard info") return { stdout: Buffer.alloc(0), exitCode: 0 };
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });
    const read = createClipboardImageReader({ platform: "darwin", run });
    await expect(read()).resolves.toEqual({ status: "no_image" });
    expect(calls.map((call) => call.args[1])).toEqual([PNGF_EXPR, "clipboard info"]);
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

  it("reports failed when a command times out", async () => {
    const { run } = fakeRunner(async () => {
      throw Object.assign(new Error("command timed out"), { code: "ETIMEDOUT" });
    });
    const read = createClipboardImageReader({ platform: "darwin", run });
    await expect(read()).resolves.toEqual({ status: "failed" });
  });

  it("reports failed when clipboard info fails instead of misreporting no_image", async () => {
    const { run } = fakeRunner(async ({ args }) => {
      if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
      if (args[1] === "clipboard info") return { stdout: Buffer.alloc(0), exitCode: 1 };
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });
    const read = createClipboardImageReader({ platform: "darwin", run });
    await expect(read()).resolves.toEqual({ status: "failed" });
  });

  it("reports failed when clipboard info returns an unparseable non-empty payload", async () => {
    const { run } = fakeRunner(async ({ args }) => {
      if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
      if (args[1] === "clipboard info") return { stdout: Buffer.from("garbage", "utf8"), exitCode: 0 };
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });
    const read = createClipboardImageReader({ platform: "darwin", run });
    await expect(read()).resolves.toEqual({ status: "failed" });
  });

  it("reports failed when clipboard info lists only PNGf after the PNGf read failed", async () => {
    const { run } = fakeRunner(async ({ args }) => {
      if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
      if (args[1] === "clipboard info") return { stdout: Buffer.from("«class PNGf», 42\n", "utf8"), exitCode: 0 };
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });
    const read = createClipboardImageReader({ platform: "darwin", run });
    await expect(read()).resolves.toEqual({ status: "failed" });
  });

  it.each([
    {
      label: "TIFF (human-readable clipboard info name)",
      clipboardClass: "TIFF",
      clipboardInfo: "«class PNGf», 100, «class 8BPS», 200, GIF picture, 300, JPEG picture, 400, TIFF picture, 500, «class BMP », 600",
      extension: ".tiff",
      raw: Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]),
    },
    {
      label: "JPEG",
      clipboardClass: "JPEG",
      clipboardInfo: "JPEG picture, 58004, «class utf8», 5",
      extension: ".jpg",
      raw: JPEG_IMAGE,
    },
    {
      label: "GIF (human-readable clipboard info name)",
      clipboardClass: "GIFf",
      clipboardInfo: "GIF picture, 21119",
      extension: ".gif",
      raw: Buffer.from("GIF89a\x01\x00\x01\x00", "latin1"),
    },
  ])("converts $label clipboard bitmaps to PNG via sips and cleans temp files", async ({ clipboardClass, clipboardInfo, extension, raw }) => {
    await withTempDir(async (baseDir) => {
      let inputPathSeen = "";
      let inputMode = 0;
      let inputBytes: Buffer | null = null;
      const { run, calls } = fakeRunner(async ({ program, args }) => {
        if (program === "osascript") {
          if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
          if (args[1] === "clipboard info") {
            return { stdout: Buffer.from(`${clipboardInfo}\n`, "utf8"), exitCode: 0 };
          }
          if (args[1] === `the clipboard as «class ${clipboardClass}»`) {
            return { stdout: macosDataOutput(clipboardClass, raw), exitCode: 0 };
          }
          throw new Error(`unexpected osascript call: ${args.join(" ")}`);
        }
        if (program === "sips") {
          const inputPath = args[3]!;
          const outputPath = args[5]!;
          inputPathSeen = inputPath;
          inputMode = (await stat(inputPath)).mode & 0o777;
          inputBytes = await readFile(inputPath);
          await writeFile(outputPath, PNG_IMAGE);
          return { stdout: Buffer.alloc(0), exitCode: 0 };
        }
        throw new Error(`unexpected command: ${program}`);
      });

      const read = createClipboardImageReader({ platform: "darwin", run, tempDir: baseDir });
      await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });

      expect(inputPathSeen.startsWith(`${baseDir}${path.sep}`)).toBe(true);
      expect(path.extname(inputPathSeen)).toBe(extension);
      // Windows synthesizes permission bits (0666) instead of storing POSIX
      // modes, so the 0600 check only applies where the host supports them.
      if (process.platform !== "win32") expect(inputMode).toBe(0o600);
      expect(inputBytes).toEqual(raw);
      expect(calls.some((call) => call.program === "sips")).toBe(true);
      expect(await readdir(baseDir)).toEqual([]);
    });
  });

  it("reports failed and cleans up when sips conversion fails", async () => {
    await withTempDir(async (baseDir) => {
      const raw = Buffer.from([0x01, 0x02, 0x03]);
      const { run } = fakeRunner(async ({ program, args }) => {
        if (program === "osascript") {
          if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
          if (args[1] === "clipboard info") return { stdout: Buffer.from("«class TIFF», 3\n", "utf8"), exitCode: 0 };
          if (args[1] === "the clipboard as «class TIFF»") return { stdout: macosDataOutput("TIFF", raw), exitCode: 0 };
          throw new Error(`unexpected osascript call: ${args.join(" ")}`);
        }
        if (program === "sips") return { stdout: Buffer.alloc(0), exitCode: 1 };
        throw new Error(`unexpected command: ${program}`);
      });

      const read = createClipboardImageReader({ platform: "darwin", run, tempDir: baseDir });
      await expect(read()).resolves.toEqual({ status: "failed" });
      expect(await readdir(baseDir)).toEqual([]);
    });
  });

  it("reports no_command when sips is missing during bitmap conversion", async () => {
    await withTempDir(async (baseDir) => {
      const raw = Buffer.from([0x01, 0x02, 0x03]);
      const { run } = fakeRunner(async ({ program, args }) => {
        if (program === "osascript") {
          if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
          if (args[1] === "clipboard info") return { stdout: Buffer.from("«class TIFF», 3\n", "utf8"), exitCode: 0 };
          if (args[1] === "the clipboard as «class TIFF»") return { stdout: macosDataOutput("TIFF", raw), exitCode: 0 };
          throw new Error(`unexpected osascript call: ${args.join(" ")}`);
        }
        if (program === "sips") return missing();
        throw new Error(`unexpected command: ${program}`);
      });

      const read = createClipboardImageReader({ platform: "darwin", run, tempDir: baseDir });
      await expect(read()).resolves.toEqual({ status: "no_command", program: "sips" });
      expect(await readdir(baseDir)).toEqual([]);
    });
  });

  it("reads a Finder file URL from the clipboard", async () => {
    await withTempDir(async (baseDir) => {
      const imagePath = path.join(baseDir, "screen shot.png");
      await writeFile(imagePath, PNG_IMAGE);
      const { run, calls } = fakeRunner(async ({ program, args }) => {
        if (program !== "osascript") throw new Error(`unexpected command: ${program}`);
        if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
        if (args[1] === "clipboard info") {
          return { stdout: Buffer.from("«class furl», 157\n«class utf8», 32\n", "utf8"), exitCode: 0 };
        }
        if (args[1] === FURL_PATH_EXPR) return { stdout: Buffer.from(`${imagePath}\n`, "utf8"), exitCode: 0 };
        throw new Error(`unexpected osascript call: ${args.join(" ")}`);
      });

      const read = createClipboardImageReader({ platform: "darwin", run, tempDir: baseDir });
      await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });
      expect(calls.map((call) => call.args[1])).toEqual([PNGF_EXPR, "clipboard info", FURL_PATH_EXPR]);
    });
  });

  it("reads an image file from a file:// URL in clipboard text", async () => {
    await withTempDir(async (baseDir) => {
      const imagePath = path.join(baseDir, "pasted image.jpg");
      await writeFile(imagePath, JPEG_IMAGE);
      const fileUrl = pathToFileURL(imagePath).href;
      const { run } = fakeRunner(async ({ program, args }) => {
        if (program !== "osascript") throw new Error(`unexpected command: ${program}`);
        if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
        if (args[1] === "clipboard info") return { stdout: Buffer.from("«class utf8», 44\n", "utf8"), exitCode: 0 };
        if (args[1] === "the clipboard as text") return { stdout: Buffer.from(`${fileUrl}\n`, "utf8"), exitCode: 0 };
        throw new Error(`unexpected osascript call: ${args.join(" ")}`);
      });

      const read = createClipboardImageReader({ platform: "darwin", run, tempDir: baseDir });
      await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(JPEG_IMAGE) });
    });
  });

  it("reports no_image when the clipboard file URL points to a missing or non-image file", async () => {
    await withTempDir(async (baseDir) => {
      const notesPath = path.join(baseDir, "notes.txt");
      await writeFile(notesPath, "hello");
      for (const filePath of [path.join(baseDir, "missing.png"), notesPath]) {
        const { run } = fakeRunner(async ({ program, args }) => {
          if (program !== "osascript") throw new Error(`unexpected command: ${program}`);
          if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
          if (args[1] === "clipboard info") return { stdout: Buffer.from("«class furl», 157\n", "utf8"), exitCode: 0 };
          if (args[1] === FURL_PATH_EXPR) return { stdout: Buffer.from(`${filePath}\n`, "utf8"), exitCode: 0 };
          throw new Error(`unexpected osascript call: ${args.join(" ")}`);
        });
        const read = createClipboardImageReader({ platform: "darwin", run, tempDir: baseDir });
        await expect(read()).resolves.toEqual({ status: "no_image" });
      }
    });
  });

  it("reports failed when a clipboard image file exceeds the read size limit", async () => {
    await withTempDir(async (baseDir) => {
      const bigPath = path.join(baseDir, "big.png");
      const handle = await open(bigPath, "w");
      try {
        await handle.truncate(MAX_CLIPBOARD_READ_BYTES + 1);
      } finally {
        await handle.close();
      }
      const { run } = fakeRunner(async ({ program, args }) => {
        if (program !== "osascript") throw new Error(`unexpected command: ${program}`);
        if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
        if (args[1] === "clipboard info") return { stdout: Buffer.from("«class furl», 157\n", "utf8"), exitCode: 0 };
        if (args[1] === FURL_PATH_EXPR) return { stdout: Buffer.from(`${bigPath}\n`, "utf8"), exitCode: 0 };
        throw new Error(`unexpected osascript call: ${args.join(" ")}`);
      });

      const read = createClipboardImageReader({ platform: "darwin", run, tempDir: baseDir });
      await expect(read()).resolves.toEqual({ status: "failed" });
    });
  });

  it("reports failed when resolving the clipboard file URL fails", async () => {
    const { run } = fakeRunner(async ({ args }) => {
      if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
      if (args[1] === "clipboard info") return { stdout: Buffer.from("«class furl», 157\n", "utf8"), exitCode: 0 };
      if (args[1] === FURL_PATH_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });
    const read = createClipboardImageReader({ platform: "darwin", run });
    await expect(read()).resolves.toEqual({ status: "failed" });
  });

  it("reports no_image when clipboard info lists only text and the text is not an image path", async () => {
    const { run, calls } = fakeRunner(async ({ program, args }) => {
      if (program !== "osascript") throw new Error(`unexpected command: ${program}`);
      if (args[1] === PNGF_EXPR) return { stdout: Buffer.alloc(0), exitCode: 1 };
      if (args[1] === "clipboard info") return { stdout: Buffer.from("«class utf8», 5\n", "utf8"), exitCode: 0 };
      if (args[1] === "the clipboard as text") return { stdout: Buffer.from("hello", "utf8"), exitCode: 0 };
      throw new Error(`unexpected osascript call: ${args.join(" ")}`);
    });
    const read = createClipboardImageReader({ platform: "darwin", run });
    await expect(read()).resolves.toEqual({ status: "no_image" });
    expect(calls.map((call) => call.args[1])).toEqual([PNGF_EXPR, "clipboard info", "the clipboard as text"]);
  });

  it("reads X11 via xclip with the image/png target as raw bytes", async () => {
    const { run, calls } = fakeRunner(async () => ({ stdout: Buffer.from(PNG_IMAGE), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "linux", env: { DISPLAY: ":0" }, run, wslProbes: NOT_WSL });

    await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });
    expect(calls).toEqual([{ program: "xclip", args: ["-selection", "clipboard", "-t", "image/png", "-o"] }]);
  });

  it("reads Wayland via wl-paste when WAYLAND_DISPLAY is set", async () => {
    const { run, calls } = fakeRunner(async () => ({ stdout: Buffer.from(PNG_IMAGE), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }, run, wslProbes: NOT_WSL });

    await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });
    expect(calls).toEqual([{ program: "wl-paste", args: ["--type", "image/png"] }]);
  });

  it("reports no_command for the X11 command when xclip is not installed", async () => {
    const { run } = fakeRunner(() => missing());
    const read = createClipboardImageReader({ platform: "linux", env: { DISPLAY: ":0" }, run, wslProbes: NOT_WSL });
    await expect(read()).resolves.toEqual({ status: "no_command", program: "xclip" });
  });

  it("reports no_image when xclip exits non-zero", async () => {
    const { run } = fakeRunner(async () => ({ stdout: Buffer.alloc(0), exitCode: 1 }));
    const read = createClipboardImageReader({ platform: "linux", env: { DISPLAY: ":0" }, run, wslProbes: NOT_WSL });
    await expect(read()).resolves.toEqual({ status: "no_image" });
  });

  it("reports failed on headless Linux with no display server", async () => {
    const { run, calls } = fakeRunner(async () => ({ stdout: Buffer.from(PNG_IMAGE), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "linux", env: {}, run, wslProbes: NOT_WSL });
    await expect(read()).resolves.toEqual({ status: "failed" });
    expect(calls).toEqual([]);
  });

  it("reads native Windows clipboard images via PowerShell temp file and cleans it up", async () => {
    await withTempDir(async (baseDir) => {
      let outputPathSeen = "";
      const { run, calls } = fakeRunner(async ({ program, args }) => {
        expect(program).toBe("powershell.exe");
        expect(args.slice(0, 3)).toEqual(["-NoProfile", "-STA", "-Command"]);
        expect(args).toHaveLength(4);
        const script = args[3]!;
        expect(script).toContain("System.Windows.Forms.Clipboard]::GetImage()");
        expect(script).toContain("[System.Drawing.Imaging.ImageFormat]::Png");
        outputPathSeen = windowsTempOutputPath(script);
        await writeFile(outputPathSeen, PNG_IMAGE);
        return { stdout: Buffer.alloc(0), exitCode: 0 };
      });

      const read = createClipboardImageReader({ platform: "win32", run, tempDir: baseDir });
      await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });
      expect(calls).toHaveLength(1);
      expect(outputPathSeen.startsWith(`${baseDir}${path.sep}`)).toBe(true);
      expect(await readdir(baseDir)).toEqual([]);
    });
  });

  it("reports no_image when the Windows clipboard has no bitmap", async () => {
    await withTempDir(async (baseDir) => {
      const { run } = fakeRunner(async () => ({ stdout: Buffer.alloc(0), exitCode: 2 }));
      const read = createClipboardImageReader({ platform: "win32", run, tempDir: baseDir });
      await expect(read()).resolves.toEqual({ status: "no_image" });
      expect(await readdir(baseDir)).toEqual([]);
    });
  });

  it("reports failed when the Windows PowerShell command exits non-zero", async () => {
    await withTempDir(async (baseDir) => {
      const { run } = fakeRunner(async () => ({ stdout: Buffer.alloc(0), exitCode: 3 }));
      const read = createClipboardImageReader({ platform: "win32", run, tempDir: baseDir });
      await expect(read()).resolves.toEqual({ status: "failed" });
      expect(await readdir(baseDir)).toEqual([]);
    });
  });

  it("reports failed when the Windows PowerShell command throws", async () => {
    await withTempDir(async (baseDir) => {
      const { run } = fakeRunner(async () => {
        throw Object.assign(new Error("boom"), { code: "clipboard_command_failed" });
      });
      const read = createClipboardImageReader({ platform: "win32", run, tempDir: baseDir });
      await expect(read()).resolves.toEqual({ status: "failed" });
      expect(await readdir(baseDir)).toEqual([]);
    });
  });

  it("reports no_command when powershell.exe is missing on Windows", async () => {
    await withTempDir(async (baseDir) => {
      const { run } = fakeRunner(() => missing());
      const read = createClipboardImageReader({ platform: "win32", run, tempDir: baseDir });
      await expect(read()).resolves.toEqual({ status: "no_command", program: "powershell.exe" });
      expect(await readdir(baseDir)).toEqual([]);
    });
  });

  it("reports failed when the Windows PowerShell command times out", async () => {
    await withTempDir(async (baseDir) => {
      const { run } = fakeRunner(async () => {
        throw Object.assign(new Error("command timed out"), { code: "clipboard_command_timeout" });
      });
      const read = createClipboardImageReader({ platform: "win32", run, tempDir: baseDir });
      await expect(read()).resolves.toEqual({ status: "failed" });
      expect(await readdir(baseDir)).toEqual([]);
    });
  });

  it("reports failed for a malformed or missing Windows output file", async () => {
    await withTempDir(async (baseDir) => {
      for (const mode of ["missing", "empty", "not-png"] as const) {
        const { run } = fakeRunner(async ({ args }) => {
          const outputPath = windowsTempOutputPath(args[3]!);
          if (mode === "empty") await writeFile(outputPath, Buffer.alloc(0));
          if (mode === "not-png") await writeFile(outputPath, Buffer.from("not a png", "utf8"));
          return { stdout: Buffer.alloc(0), exitCode: 0 };
        });
        const read = createClipboardImageReader({ platform: "win32", run, tempDir: baseDir });
        await expect(read()).resolves.toEqual({ status: "failed" });
        expect(await readdir(baseDir)).toEqual([]);
      }
    });
  });

  it.each([
    { label: "WSL_DISTRO_NAME", env: { WSL_DISTRO_NAME: "Ubuntu" } },
    { label: "WSL_INTEROP", env: { WSL_INTEROP: "/run/WSL/1_interop" } },
  ])("reads the Windows clipboard via powershell.exe in WSL detected by $label", async ({ env }) => {
    const base64 = Buffer.from(PNG_IMAGE).toString("base64");
    const { run, calls } = fakeRunner(async () => ({ stdout: Buffer.from(base64, "utf8"), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "linux", env, run });

    await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.program).toBe("powershell.exe");
    expect(calls[0]!.args.slice(0, 3)).toEqual(["-NoProfile", "-STA", "-Command"]);
    expect(calls[0]!.args[3]).toContain("System.Windows.Forms.Clipboard]::GetImage()");
    expect(calls[0]!.args[3]).toContain("[Convert]::ToBase64String");
  });

  it.each([
    {
      label: "binfmt_misc WSLInterop marker",
      wslProbes: { isWslInteropRegistered: () => true, readProcVersion: () => null },
    },
    {
      label: "/proc/version mentioning Microsoft",
      wslProbes: {
        isWslInteropRegistered: () => false,
        readProcVersion: () => "Linux version 5.15.153.1-microsoft-standard-WSL2 (root@foo)\n",
      },
    },
    {
      label: "/proc/version mentioning WSL",
      wslProbes: { isWslInteropRegistered: () => false, readProcVersion: () => "Linux version 4.4.0-19041-Microsoft #1 WSL\n" },
    },
  ])("detects WSL from host probes: $label", async ({ wslProbes }) => {
    const base64 = Buffer.from(PNG_IMAGE).toString("base64");
    const { run, calls } = fakeRunner(async () => ({ stdout: Buffer.from(base64, "utf8"), exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "linux", env: {}, run, wslProbes });

    await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });
    expect(calls.map((call) => call.program)).toEqual(["powershell.exe"]);
  });

  it("reports no_image / failed / no_command for WSL PowerShell failures", async () => {
    const cases = [
      { stdout: Buffer.alloc(0), exitCode: 2, expected: { status: "no_image" } },
      { stdout: Buffer.alloc(0), exitCode: 3, expected: { status: "failed" } },
      { stdout: Buffer.from("not base64!!", "utf8"), exitCode: 0, expected: { status: "failed" } },
      { stdout: Buffer.from(Buffer.from("hello").toString("base64"), "utf8"), exitCode: 0, expected: { status: "failed" } },
      { stdout: Buffer.alloc(0), exitCode: 0, expected: { status: "failed" } },
    ];
    for (const testCase of cases) {
      const { run } = fakeRunner(async () => ({ stdout: testCase.stdout, exitCode: testCase.exitCode }));
      const read = createClipboardImageReader({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" }, run });
      await expect(read()).resolves.toEqual(testCase.expected);
    }

    const { run: missingRun } = fakeRunner(() => missing());
    const missingRead = createClipboardImageReader({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" }, run: missingRun });
    await expect(missingRead()).resolves.toEqual({ status: "no_command", program: "powershell.exe" });

    const { run: timeoutRun } = fakeRunner(async () => {
      throw Object.assign(new Error("command timed out"), { code: "clipboard_command_timeout" });
    });
    const timeoutRead = createClipboardImageReader({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" }, run: timeoutRun });
    await expect(timeoutRead()).resolves.toEqual({ status: "failed" });
  });

  it("decodes UTF-16LE base64 stdout from WSL powershell.exe", async () => {
    const base64 = Buffer.from(PNG_IMAGE).toString("base64");
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(base64, "utf16le")]);
    const { run } = fakeRunner(async () => ({ stdout: utf16, exitCode: 0 }));
    const read = createClipboardImageReader({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" }, run });
    await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });
  });

  it("keeps plain Linux behavior when WSL probes and env markers are absent", async () => {
    const { run, calls } = fakeRunner(async () => ({ stdout: Buffer.from(PNG_IMAGE), exitCode: 0 }));
    const read = createClipboardImageReader({
      platform: "linux",
      env: { DISPLAY: ":0" },
      run,
      wslProbes: { isWslInteropRegistered: () => false, readProcVersion: () => "Linux version 6.8.0-generic\n" },
    });
    await expect(read()).resolves.toEqual({ status: "ok", content: new Uint8Array(PNG_IMAGE) });
    expect(calls).toEqual([{ program: "xclip", args: ["-selection", "clipboard", "-t", "image/png", "-o"] }]);
  });
});
