import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HELP_TEXT } from "../../src/cli/help.js";
import { parseSurfaceArgs } from "../../src/cli/surface.js";
import type { CliIo, CliRunOptions } from "../../src/cli/types.js";
import { imageInputLimits } from "../../src/domain/image-input.js";
import { runCli } from "../fixtures/isolated-cli.js";
import { JPEG_IMAGE, PNG_IMAGE } from "../fixtures/image-input-fixture.js";

const roots: string[] = [];
const posixIt = it.runIf(process.platform !== "win32");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function captureInput() {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: { write: (text: string) => { out += text; } },
      stderr: { write: (text: string) => { err += text; } },
      stdin: { isTTY: true } as unknown as NodeJS.ReadStream,
    } satisfies CliIo,
    stdout: () => out,
    stderr: () => err,
  };
}

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-tui-image-"));
  roots.push(root);
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const state = path.join(root, "state");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(path.join(workspace, "images"), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(workspace, "images", "one.png"), PNG_IMAGE);
  writeFileSync(path.join(workspace, "images", "two.jpg"), JPEG_IMAGE);
  const output = captureInput();
  const options: CliRunOptions = {
    configuration: { homeDirectory: home, environment: {} },
    projection: { enabled: false },
  };
  return { workspace, state, output, options };
}

describe("tui --image parsing", () => {
  it("accepts repeatable --image values in caller order", () => {
    const parsed = parseSurfaceArgs(
      ["--workspace", "/tmp/ws", "--image", "images/one.png", "--image", "images/two.jpg"],
      "tui",
      "/tmp/state",
    );
    if ("ok" in parsed) throw new Error(parsed.error);
    expect(parsed.imagePaths).toEqual(["images/one.png", "images/two.jpg"]);

    const plain = parseSurfaceArgs(["--workspace", "/tmp/ws"], "tui");
    if ("ok" in plain) throw new Error(plain.error);
    expect(plain.imagePaths).toEqual([]);
  });

  it("rejects a missing, empty or NUL --image value", () => {
    expect(parseSurfaceArgs(["--image"], "tui")).toEqual({ ok: false, error: "--image requires a valid path" });
    expect(parseSurfaceArgs(["--image", ""], "tui")).toEqual({ ok: false, error: "--image requires a valid path" });
    expect(parseSurfaceArgs(["--image", "bad\0path"], "tui")).toEqual({ ok: false, error: "--image requires a valid path" });
  });

  it("does not accept --image on app-server", () => {
    expect(parseSurfaceArgs(["--image", "images/one.png"], "app-server")).toEqual({ ok: false, error: "Unknown app-server option" });
  });

  it("exits 2 with the stable parse error for a missing --image value", async () => {
    const output = captureInput();
    expect(await runCli(["tui", "--image"], output.io, "0.0.0")).toBe(2);
    expect(output.stderr()).toBe("--image requires a valid path\n");
    expect(output.stdout()).toBe("");
  });
});

describe("tui startup image validation and model gate", () => {
  posixIt("rejects unreadable, unsupported, over-count, oversized and over-total images before opening storage", async () => {
    const scenarios: readonly {
      readonly name: string;
      readonly prepare: (workspace: string) => readonly string[];
      readonly error: string;
    }[] = [
      { name: "unreadable", prepare: () => ["images/missing.png"], error: "image_file_unreadable" },
      {
        name: "unsupported",
        prepare: (workspace) => {
          writeFileSync(path.join(workspace, "images", "fake.png"), "not an image");
          return ["images/fake.png"];
        },
        error: "unsupported_image_format",
      },
      {
        name: "count",
        prepare: () => Array.from({ length: imageInputLimits.maxImages + 1 }, () => "images/one.png"),
        error: "image_file_count_exceeded",
      },
      {
        name: "oversized",
        prepare: (workspace) => {
          writeFileSync(path.join(workspace, "images", "large.png"), Buffer.alloc(imageInputLimits.maxImageBytes + 1));
          return ["images/large.png"];
        },
        error: "image_file_too_large",
      },
      {
        name: "total",
        prepare: (workspace) => {
          const paths: string[] = [];
          for (const name of ["a.png", "b.png", "c.png"]) {
            writeFileSync(path.join(workspace, "images", name), Buffer.alloc(400_000));
            paths.push(`images/${name}`);
          }
          return paths;
        },
        error: "image_file_total_bytes_exceeded",
      },
    ];

    for (const scenario of scenarios) {
      const env = fixture();
      const images = scenario.prepare(env.workspace);
      const code = await runCli(
        ["tui", "--workspace", env.workspace, "--state-dir", env.state, ...images.flatMap((image) => ["--image", image])],
        env.output.io,
        "0.0.0",
        env.options,
      );
      expect(code, scenario.name).toBe(2);
      expect(env.output.stderr(), scenario.name).toContain(scenario.error);
      expect(env.output.stdout(), scenario.name).toBe("");
      expect(existsSync(env.state), scenario.name).toBe(false);
    }
  }, 30_000);

  posixIt("exits 2 when the opened model cannot accept images", async () => {
    const env = fixture();
    const code = await runCli(
      ["tui", "--workspace", env.workspace, "--state-dir", env.state, "--image", "images/one.png"],
      env.output.io,
      "0.0.0",
      env.options,
    );
    expect(code).toBe(2);
    expect(env.output.stderr()).toContain("--image requires an image-capable provider");
    expect(env.output.stdout()).toBe("");
  }, 30_000);
});

describe("tui --image help", () => {
  it("documents tui startup images in help", () => {
    expect(HELP_TEXT).toContain("nexora tui --provider openai --model <id> --allow-model-network --image <path>");
    expect(HELP_TEXT).toContain("  tui --image <path>");
    expect(HELP_TEXT).toContain("Attach a bounded PNG/JPEG/WebP file to this Turn or TUI startup");
  });
});
