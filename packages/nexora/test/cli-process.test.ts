import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(packageRoot, "dist", "bin", "nexora.js");
const packageJson = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
  version: string;
};

function executeCli(args: readonly string[]) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      FORCE_COLOR: "0",
      NO_COLOR: "1",
    },
    timeout: 10_000,
    windowsHide: true,
  });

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
  it("shows help when started without arguments", () => {
    expect(executeCli([])).toEqual({
      signal: null,
      status: 0,
      stderr: "",
      stdout: expect.stringContaining("Usage:\n  nexora [options]"),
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
      stderr: "Unknown argument: unknown\nRun 'nexora --help' for usage.\n",
      stdout: "",
    });
  });
});
