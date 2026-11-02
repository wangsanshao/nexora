import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createWindowsDurability,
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

function ok(stdout = ""): WindowsDurabilityCommandResult {
  return { status: 0, stdout, stderr: "" };
}

/**
 * Simulates the PowerShell invocations. The compile step is expected to write
 * the assembly file (PowerShell's Add-Type -OutputAssembly does that), so the
 * fake creates it before reporting success.
 */
function fakeRunner(options: { failCompile?: boolean; failInvoke?: boolean } = {}) {
  const calls: Call[] = [];
  return {
    calls,
    run(command: string, args: readonly string[], env: NodeJS.ProcessEnv): WindowsDurabilityCommandResult {
      calls.push({ command, args: [...args], env });
      const script = args.at(-1) ?? "";
      if (script.includes("Add-Type -TypeDefinition")) {
        if (options.failCompile) return { status: 1, stdout: "", stderr: "csc not found" };
        mkdirSync(path.dirname(String(env["NEXORA_DURABILITY_ASSEMBLY"])), { recursive: true });
        writeFileSync(String(env["NEXORA_DURABILITY_ASSEMBLY"]), "assembly");
        return ok();
      }
      if (options.failInvoke) return { status: 5, stdout: "", stderr: "access denied" };
      return ok();
    },
  };
}

describe("Windows durability helper", () => {
  it("compiles once and then reuses the cached assembly", () => {
    const cache = tempDir();
    const runner = fakeRunner();
    const helper = createWindowsDurability({ run: runner.run, platform: "win32", cacheDirectory: cache });

    helper.flushDirectory("C:\\state");
    helper.flushDirectory("C:\\state");

    const compiles = runner.calls.filter((call) => (call.args.at(-1) ?? "").includes("Add-Type"));
    expect(compiles).toHaveLength(1);
    expect(compiles[0]?.env["NEXORA_DURABILITY_SOURCE"]).toContain("CreateFileW");
    expect(existsSync(path.join(cache, "NexoraVolume.dll"))).toBe(true);

    const invokes = runner.calls.filter((call) => !(call.args.at(-1) ?? "").includes("Add-Type"));
    expect(invokes).toHaveLength(2);
    expect(invokes[0]?.args.at(-1)).toContain("[NexoraVolume]::FlushDirectory(");
    expect(invokes[0]?.env["NEXORA_DURABILITY_ARG_0"]).toBe("C:\\state");
    expect(readFileSync(path.join(cache, "NexoraVolume.dll"), "utf8")).toBe("assembly");
  });

  it("passes both paths to the write-through rename", () => {
    const runner = fakeRunner();
    const helper = createWindowsDurability({ run: runner.run, platform: "win32", cacheDirectory: tempDir() });

    helper.renameWriteThrough("C:\\a.tmp", "C:\\a.done");

    const invoke = runner.calls.at(-1);
    expect(invoke?.args.at(-1)).toContain("RenameWriteThrough(");
    expect(invoke?.env["NEXORA_DURABILITY_ARG_0"]).toBe("C:\\a.tmp");
    expect(invoke?.env["NEXORA_DURABILITY_ARG_1"]).toBe("C:\\a.done");
  });

  it("fails closed when compilation fails", () => {
    const helper = createWindowsDurability({
      run: fakeRunner({ failCompile: true }).run,
      platform: "win32",
      cacheDirectory: tempDir(),
    });

    expect(() => helper.flushDirectory("C:\\state")).toThrow("compilation failed");
  });

  it("fails closed when the flush returns a non-zero code", () => {
    const helper = createWindowsDurability({
      run: fakeRunner({ failInvoke: true }).run,
      platform: "win32",
      cacheDirectory: tempDir(),
    });

    expect(() => helper.flushDirectory("C:\\state")).toThrow("failed with code 5");
  });

  it("refuses to run off Windows", () => {
    const helper = createWindowsDurability({ run: fakeRunner().run, platform: "darwin" });
    expect(() => helper.flushDirectory("/tmp")).toThrow("only available on Windows");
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
    // The first call compiles the assembly; later calls only load it.
    if (firstMs > 1_000) expect(secondMs).toBeLessThan(firstMs);
  }, 120_000);
});
