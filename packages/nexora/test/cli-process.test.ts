import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(packageRoot, "dist", "bin", "nexora.js");
const packageJson = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
  version: string;
};

function executeCli(args: readonly string[]) {
  const home = mkdtempSync(path.join(tmpdir(), "nexora-process-home-"));
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      NEXORA_MODEL: undefined,
      FORCE_COLOR: "0",
      NO_COLOR: "1",
    },
    timeout: 10_000,
    windowsHide: true,
  });

  rmSync(home, { recursive: true, force: true });
  if (result.error) {
    throw result.error;
  }

  return {
    signal: result.signal,
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  };
}

describe("nexora executable", () => {
  it("starts the TUI when started without arguments (degrades to a TTY hint without a TTY)", () => {
    expect(executeCli([])).toEqual({
      signal: null,
      status: 2,
      stderr: expect.stringContaining("tui_requires_tty"),
      stdout: "",
    });
  });

  it("shows help for --help", () => {
    expect(executeCli(["--help"])).toEqual({
      signal: null,
      status: 0,
      stderr: "",
      stdout: expect.stringContaining("Nexora Code"),
    });
  });

  it("reads the installed package version", () => {
    expect(executeCli(["--version"])).toEqual({
      signal: null,
      status: 0,
      stderr: "",
      stdout: `${packageJson.version}\n`,
    });
  });

  it("keeps errors off stdout and returns the usage exit code", () => {
    expect(executeCli(["unknown"])).toEqual({
      signal: null,
      status: 2,
      stderr: "Unknown argument. Run 'nexora --help' for usage.\n",
      stdout: "",
    });
  });

  it("advertises the candidate exit codes in help", () => {
    const result = executeCli(["--help"]);

    expect(result.status).toBe(0);
    for (const line of [
      "0    success",
      "1    runtime failure (tool, projection or storage)",
      "2    usage or validation error",
      "130  interrupted by Ctrl+C",
    ]) {
      expect(result.stdout).toContain(line);
    }
  });

  // Windows fails closed on the state directory before reaching the tool, so
  // this exercises the runtime-failure path only where exec can run.
  it.skipIf(process.platform === "win32")("returns the runtime exit code for a failed exec", () => {
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-process-"));
    try {
      const result = executeCli([
        "exec",
        "--workspace",
        root,
        "--state-dir",
        path.join(root, "state"),
        "missing.txt",
      ]);

      expect(result.signal).toBeNull();
      expect(result.status).toBe(1);
      // stdout stays protocol-only even on failure; diagnostics go to stderr.
      const lines = result.stdout.trimEnd().split("\n").filter((line) => line.length > 0);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ protocol: "nexora.public.draft", type: "turn" });
      expect(result.stdout).not.toContain("missing.txt");
      expect(result.stderr.length).toBeGreaterThan(0);
      expect(result.stderr).not.toContain("missing.txt");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
