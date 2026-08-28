import { describe, expect, it } from "vitest";

import { runCli, type CliIo } from "../src/cli/run-cli.js";

function createIo(): { io: CliIo; stdout: () => string; stderr: () => string } {
  let stdout = "";
  let stderr = "";

  return {
    io: {
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("runCli", () => {
  it("shows help when no arguments are provided", () => {
    const output = createIo();

    expect(runCli([], output.io, "0.0.0")).toBe(0);
    expect(output.stdout()).toContain("Usage:\n  nexora [options]");
    expect(output.stderr()).toBe("");
  });

  it("shows help for --help", () => {
    const output = createIo();

    expect(runCli(["--help"], output.io, "0.0.0")).toBe(0);
    expect(output.stdout()).toContain("Nexora Code");
  });

  it("shows the package version for --version", () => {
    const output = createIo();

    expect(runCli(["--version"], output.io, "1.2.3")).toBe(0);
    expect(output.stdout()).toBe("1.2.3\n");
  });

  it("supports the short version flag", () => {
    const output = createIo();

    expect(runCli(["-v"], output.io, "1.2.3")).toBe(0);
    expect(output.stdout()).toBe("1.2.3\n");
  });

  it("rejects unsupported arguments", () => {
    const output = createIo();

    expect(runCli(["unknown"], output.io, "0.0.0")).toBe(2);
    expect(output.stdout()).toBe("");
    expect(output.stderr()).toContain("Unknown argument: unknown");
  });
});
