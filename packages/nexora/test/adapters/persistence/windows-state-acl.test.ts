import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createWindowsStateAclHook,
  type WindowsAclCommandResult,
  type WindowsAclRunner,
} from "../../../src/adapters/persistence/windows-state-acl.js";

const SID = "S-1-5-21-111-222-333-1001";
const OTHER_SID = "S-1-5-21-999-888-777-1002";
const ADMIN_SID = "S-1-5-32-544";
const DIRECTORY_FLAGS = "ContainerInherit, ObjectInherit";

interface Ace {
  readonly sid: string;
  readonly accessType?: string;
  readonly rights?: string;
  readonly inherited?: boolean;
  readonly flags?: string;
}

function ok(stdout = ""): WindowsAclCommandResult {
  return { status: 0, stdout, stderr: "" };
}

function failed(stderr: string, status = 1): WindowsAclCommandResult {
  return { status, stdout: "", stderr };
}

function aclOutput(options: { owner?: string; protectedRule?: boolean; aces?: readonly Ace[] } = {}): string {
  const aces = options.aces ?? [{ sid: SID }];
  return [
    `OWNER:${options.owner ?? SID}`,
    `PROTECTED:${options.protectedRule === false ? "False" : "True"}`,
    ...aces.map(
      (ace) =>
        `ACE:${ace.sid}:${ace.accessType ?? "Allow"}:${ace.rights ?? "FullControl"}:${ace.inherited === true ? "True" : "False"}:${ace.flags ?? DIRECTORY_FLAGS}`,
    ),
  ].join("\n");
}

interface FakeRunner extends WindowsAclRunner {
  readonly calls: Array<{ readonly command: string; readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv }>;
}

function fakeRunner(config: {
  whoami?: WindowsAclCommandResult;
  groups?: WindowsAclCommandResult;
  icacls?: WindowsAclCommandResult;
  acl?: (targetPath: string) => string;
} = {}): FakeRunner {
  const calls: FakeRunner["calls"] = [];
  return {
    calls,
    run(command, args, env) {
      calls.push({ command, args: [...args], env });
      if (command === "whoami") {
        if (args.includes("/groups")) {
          return config.groups ?? ok(`"BUILTIN\\Administrators","Group","${ADMIN_SID}","Mandatory group, Enabled by default, Enabled group"` + "\r\n");
        }
        return config.whoami ?? ok(`"HOST\\tester","${SID}"\r\n`);
      }
      if (command === "icacls") {
        return config.icacls ?? ok("Successfully processed 1 files");
      }
      if (command === "powershell.exe") {
        return ok(config.acl?.(env["NEXORA_ACL_PATH"] ?? "") ?? aclOutput());
      }
      return failed(`unexpected command ${command}`);
    },
  };
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-windows-acl-"));
  roots.push(root);
  return root;
}

describe("Windows state ACL hook", () => {
  it("hardens a directory and verifies the resulting ACL", () => {
    const directory = tempDir();
    const runner = fakeRunner();

    createWindowsStateAclHook({ run: runner.run, platform: "win32" })(directory);

    const icacls = runner.calls.find((call) => call.command === "icacls");
    expect(icacls?.args).toEqual([directory, "/inheritance:r", "/grant:r", `*${SID}:(OI)(CI)F`]);
    const powershell = runner.calls.find((call) => call.command === "powershell.exe");
    expect(powershell?.env["NEXORA_ACL_PATH"]).toBe(directory);
    expect(powershell?.args).toContain("-NonInteractive");
  });

  it("grants files full control without inheritance flags and accepts inherited ACEs", () => {
    const directory = tempDir();
    const filePath = path.join(directory, "journal.jsonl");
    writeFileSync(filePath, "{}\n");
    const runner = fakeRunner({
      acl: () => aclOutput({ protectedRule: false, aces: [{ sid: SID, rights: "FullControl", inherited: true, flags: "None" }] }),
    });

    createWindowsStateAclHook({ run: runner.run, platform: "win32" })(filePath);

    const icacls = runner.calls.find((call) => call.command === "icacls");
    expect(icacls?.args).toEqual([filePath, "/inheritance:r", "/grant:r", `*${SID}:F`]);
  });

  it("rejects an ACL that keeps granting another principal after stripping", () => {
    const directory = tempDir();
    const runner = fakeRunner({
      acl: () => aclOutput({ aces: [{ sid: SID }, { sid: OTHER_SID }] }),
    });

    expect(() => createWindowsStateAclHook({ run: runner.run, platform: "win32" })(directory)).toThrow(
      `access granted to ${OTHER_SID}`,
    );
    const removals = runner.calls.filter((call) => call.command === "icacls" && call.args.includes("/remove:g"));
    expect(removals.some((call) => call.args.includes(`*${OTHER_SID}`))).toBe(true);
    const denyRemovals = runner.calls.filter((call) => call.command === "icacls" && call.args.includes("/remove:d"));
    expect(denyRemovals.some((call) => call.args.includes(`*${OTHER_SID}`))).toBe(true);
  });

  it("rejects a deny entry, a non-full-control rule and an unresolved SID", () => {
    const directory = tempDir();
    for (const aces of [
      [{ sid: SID, accessType: "Deny" }],
      [{ sid: SID, rights: "Read, Write" }],
      [{ sid: "UNRESOLVED" }],
    ]) {
      const runner = fakeRunner({ acl: () => aclOutput({ aces }) });
      expect(() => createWindowsStateAclHook({ run: runner.run, platform: "win32" })(directory)).toThrow(
        "Windows state ACL verification failed",
      );
    }
  });

  it("rejects wrong ownership", () => {
    const directory = tempDir();
    const wrongOwner = fakeRunner({ acl: () => aclOutput({ owner: OTHER_SID }) });
    expect(() => createWindowsStateAclHook({ run: wrongOwner.run, platform: "win32" })(directory)).toThrow(
      "is not the current user",
    );
  });

  it("accepts a directory whose ACL only inherits the current user's rule", () => {
    const directory = tempDir();
    const runner = fakeRunner({
      acl: () => aclOutput({ protectedRule: false, aces: [{ sid: SID, inherited: true }] }),
    });

    expect(() => createWindowsStateAclHook({ run: runner.run, platform: "win32" })(directory)).not.toThrow();
  });

  it("accepts an elevated owner that is a group the user belongs to", () => {
    const directory = tempDir();
    const runner = fakeRunner({ acl: () => aclOutput({ owner: ADMIN_SID }) });

    expect(() => createWindowsStateAclHook({ run: runner.run, platform: "win32" })(directory)).not.toThrow();
  });

  it("rejects directory ACEs that do not inherit", () => {
    const directory = tempDir();
    const runner = fakeRunner({ acl: () => aclOutput({ aces: [{ sid: SID, flags: "None" }] }) });

    expect(() => createWindowsStateAclHook({ run: runner.run, platform: "win32" })(directory)).toThrow(
      "directory ACE does not inherit",
    );
  });

  it("fails closed when hardening or the SID probe fails", () => {
    const directory = tempDir();
    const hardening = fakeRunner({ icacls: failed("Access is denied") });
    expect(() => createWindowsStateAclHook({ run: hardening.run, platform: "win32" })(directory)).toThrow(
      "ACL hardening failed",
    );

    const noSid = fakeRunner({ whoami: failed("whoami missing", 1) });
    expect(() => createWindowsStateAclHook({ run: noSid.run, platform: "win32" })(directory)).toThrow(
      "Unable to determine the current Windows user SID",
    );
  });

  it("truncates long diagnostics", () => {
    const directory = tempDir();
    const runner = fakeRunner({ icacls: failed("x".repeat(500)) });

    expect(() => createWindowsStateAclHook({ run: runner.run, platform: "win32" })(directory)).toThrow(/\.\.\.$/u);
  });

  it("verifies a path only once until its identity changes", () => {
    const directory = tempDir();
    const runner = fakeRunner();
    let ino = 1;
    const hook = createWindowsStateAclHook({
      run: runner.run,
      platform: "win32",
      stat: () => ({ isDirectory: () => true, dev: 1, ino }),
    });

    hook(directory);
    const afterFirst = runner.calls.length;
    hook(directory);
    expect(runner.calls.length).toBe(afterFirst);

    ino = 2;
    hook(directory);
    expect(runner.calls.length).toBeGreaterThan(afterFirst);
  });

  it("refuses to run off Windows", () => {
    const directory = tempDir();
    expect(() => createWindowsStateAclHook({ run: fakeRunner().run, platform: "darwin" })(directory)).toThrow(
      "only available on Windows",
    );
  });
});

describe.runIf(process.platform === "win32")("Windows state ACL hook on the real system", () => {
  it("repairs a later permissive grant instead of keeping it", () => {
    const directory = tempDir();
    createWindowsStateAclHook()(directory);

    const grant = spawnSync("icacls", [directory, "/grant", "*S-1-1-0:(OI)(CI)F"], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    });
    expect(grant.status).toBe(0);

    // A fresh instance has no cache: it sees the extra ACE, strips it and verifies.
    expect(() => createWindowsStateAclHook()(directory)).not.toThrow();
  }, 30_000);

  it("verifies files that inherit the directory ACL", () => {
    const directory = tempDir();
    const hook = createWindowsStateAclHook();
    hook(directory);

    const filePath = path.join(directory, "journal.jsonl");
    writeFileSync(filePath, "{}\n");
    hook(filePath);
  }, 30_000);
});
