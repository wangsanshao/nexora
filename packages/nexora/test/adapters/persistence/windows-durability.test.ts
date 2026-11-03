import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createWindowsDurability,
  parseAclReport,
  readWindowsAclReport,
  type WindowsDurabilityCommandResult,
} from "../../../src/adapters/persistence/windows-durability.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-win-durability-"));
  roots.push(root);
  return root;
}

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

function ok(): WindowsDurabilityCommandResult {
  return { status: 0, stdout: "", stderr: "" };
}

function fakeRunner(options: { failCompile?: boolean; failInvoke?: boolean } = {}) {
  const calls: Call[] = [];
  return {
    calls,
    run(command: string, args: readonly string[], env: NodeJS.ProcessEnv): WindowsDurabilityCommandResult {
      calls.push({ command, args: [...args], env });
      if (command.endsWith("csc.exe")) {
        if (options.failCompile) return { status: 1, stdout: "", stderr: "csc failed" };
        const output = args.find((arg) => arg.startsWith("/out:"));
        if (!output) return { status: 1, stdout: "", stderr: "no /out" };
        const outputPath = output.slice("/out:".length);
        mkdirSync(path.dirname(outputPath), { recursive: true });
        writeFileSync(outputPath, "exe");
        return ok();
      }
      const script = args.at(-1) ?? "";
      if (script.includes("Add-Type")) {
        if (options.failCompile) return { status: 1, stdout: "", stderr: "csc not found" };
        writeFileSync(String(env["NEXORA_DURABILITY_ASSEMBLY"]), "assembly");
        return ok();
      }
      if (options.failInvoke) return { status: 5, stdout: "", stderr: "access denied" };
      return ok();
    },
  };
}

describe("Windows durability helper", () => {
  it("compiles the console helper once and reuses it per call", () => {
    const cache = tempDir();
    const executable = path.join(cache, "NexoraVolume.v2.exe");
    const runner = fakeRunner();
    const helper = createWindowsDurability({
      run: runner.run,
      platform: "win32",
      cacheDirectory: cache,
      cscPath: () => "C:\\csc.exe",
    });

    helper.flushDirectory("C:\\state");
    helper.flushDirectory("C:\\state");

    const compiles = runner.calls.filter((call) => call.command.endsWith("csc.exe"));
    expect(compiles).toHaveLength(1);
    expect(existsSync(executable)).toBe(true);
    expect(runner.calls.filter((call) => call.command === executable).map((call) => call.args)).toEqual([
      ["flush", "C:\\state"],
      ["flush", "C:\\state"],
    ]);
  });

  it("falls back to the PowerShell assembly when csc is unavailable", () => {
    const runner = fakeRunner();
    const helper = createWindowsDurability({
      run: runner.run,
      platform: "win32",
      cacheDirectory: tempDir(),
      cscPath: () => null,
    });

    helper.flushDirectory("C:\\state");
    helper.flushDirectory("C:\\state");

    const compiles = runner.calls.filter((call) => (call.args.at(-1) ?? "").includes("Add-Type"));
    expect(compiles).toHaveLength(1);
    const invokes = runner.calls.filter((call) => (call.args.at(-1) ?? "").includes("[NexoraVolume]::FlushDirectory("));
    expect(invokes).toHaveLength(2);
    expect(invokes[0]?.env["NEXORA_DURABILITY_ARG_0"]).toBe("C:\\state");
  });

  it("passes both paths to the write-through rename", () => {
    const runner = fakeRunner();
    const helper = createWindowsDurability({
      run: runner.run,
      platform: "win32",
      cacheDirectory: tempDir(),
      cscPath: () => "C:\\csc.exe",
    });

    helper.renameWriteThrough("C:\\a.tmp", "C:\\a.done");

    expect(runner.calls.at(-1)?.args).toEqual(["rename", "C:\\a.tmp", "C:\\a.done"]);
  });

  it("fails closed when compilation fails", () => {
    const helper = createWindowsDurability({
      run: fakeRunner({ failCompile: true }).run,
      platform: "win32",
      cacheDirectory: tempDir(),
      cscPath: () => null,
    });

    expect(() => helper.flushDirectory("C:\\state")).toThrow("compilation failed");
  });

  it("fails closed when the helper returns a non-zero code", () => {
    const helper = createWindowsDurability({
      run: fakeRunner({ failInvoke: true }).run,
      platform: "win32",
      cacheDirectory: tempDir(),
      cscPath: () => "C:\\csc.exe",
    });

    expect(() => helper.flushDirectory("C:\\state")).toThrow("failed with code 5");
  });

  it("refuses to run off Windows", () => {
    const helper = createWindowsDurability({ run: fakeRunner().run, platform: "darwin" });
    expect(() => helper.flushDirectory("/tmp")).toThrow("only available on Windows");
    expect(readWindowsAclReport("/tmp", { platform: "darwin" })).toBeNull();
  });

  it("parses the ACL report emitted by the helper", () => {
    const report = parseAclReport(
      [
        "USER:S-1-5-21-1",
        "OWNER:S-1-5-32-544",
        "OWNER_ALLOWED:True",
        "PROTECTED:False",
        "ACE:S-1-5-21-1:Allow:FullControl:True:ContainerInherit, ObjectInherit",
      ].join("\r\n"),
    );

    expect(report).toEqual({
      userSid: "S-1-5-21-1",
      ownerSid: "S-1-5-32-544",
      ownerAllowed: true,
      protectedAcl: false,
      aces: [
        {
          sid: "S-1-5-21-1",
          accessType: "Allow",
          rights: "FullControl",
          inherited: true,
          inheritanceFlags: "ContainerInherit, ObjectInherit",
        },
      ],
    });
    expect(parseAclReport("OWNER:S-1")).toBeNull();
  });
});

describe.runIf(process.platform === "win32")("Windows durability helper on the real system", () => {
  it("flushes a directory and performs a write-through rename", () => {
    const root = tempDir();
    const directory = path.join(root, "state");
    mkdirSync(directory, { recursive: true });
    const helper = createWindowsDurability({ cacheDirectory: path.join(root, "cache") });

    const firstStarted = Date.now();
    helper.flushDirectory(directory);
    const firstMs = Date.now() - firstStarted;

    const secondStarted = Date.now();
    helper.flushDirectory(directory);
    const secondMs = Date.now() - secondStarted;

    const from = path.join(directory, "from.tmp");
    const to = path.join(directory, "to.done");
    writeFileSync(from, "probe\n");
    helper.renameWriteThrough(from, to);

    expect(existsSync(to)).toBe(true);
    expect(existsSync(from)).toBe(false);
    expect(secondMs).toBeLessThan(5_000);
    expect(firstMs).toBeGreaterThanOrEqual(secondMs);
  }, 120_000);
});
