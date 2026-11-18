import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { maximumUserRuleFileBytes, readUserRuleFile, userRuleFilePath } from "../../../src/adapters/context/user-rule-file.js";
import { cleanupCommandHomes, makeCommandHome, putCommandFile, type CommandHome } from "../../fixtures/command-home.js";

const posixIt = it.runIf(process.platform !== "win32");

afterEach(cleanupCommandHomes);

function rulePath(fixture: CommandHome): string {
  return path.join(fixture.home, ".nexora", "AGENTS.md");
}

describe("user rule file discovery and bounded read (ADR-0051)", () => {
  it("resolves the user-layer path below the private ~/.nexora directory", () => {
    const fixture = makeCommandHome();
    expect(userRuleFilePath(fixture.home)).toBe(path.join(realpathSync(fixture.home), ".nexora", "AGENTS.md"));
  });

  it("returns missing when the rule file or its directory does not exist", () => {
    const fixture = makeCommandHome();
    expect(readUserRuleFile(fixture.home)).toEqual({ ok: false, reason: "missing" });
  });

  it("returns missing when the home directory cannot be resolved", () => {
    expect(readUserRuleFile("/does/not/exist/nexora-rule-home")).toEqual({ ok: false, reason: "missing" });
  });

  it("reads a regular UTF-8 rule file within the limit", () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", "# standing rules\nBe concise.\n");
    expect(readUserRuleFile(fixture.home)).toEqual({
      ok: true,
      content: "# standing rules\nBe concise.\n",
      bytes: Buffer.byteLength("# standing rules\nBe concise.\n", "utf8"),
    });
  });

  it("accepts a file exactly at the 32 KiB limit", () => {
    const fixture = makeCommandHome();
    const content = "x".repeat(maximumUserRuleFileBytes);
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", content);
    const result = readUserRuleFile(fixture.home);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.bytes).toBe(maximumUserRuleFileBytes);
  });

  it("skips a file above the limit with too_large, never truncating", () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", "x".repeat(maximumUserRuleFileBytes + 1));
    expect(readUserRuleFile(fixture.home)).toEqual({ ok: false, reason: "too_large" });
  });

  it("rejects a non-UTF-8 file with not_utf8", () => {
    const fixture = makeCommandHome();
    writeFileSync(rulePath(fixture), Buffer.from([0x41, 0xff, 0xfe, 0x42]), { mode: 0o644 });
    expect(readUserRuleFile(fixture.home)).toEqual({ ok: false, reason: "not_utf8" });
  });

  it("rejects a directory at the rule path with not_regular_file", () => {
    const fixture = makeCommandHome();
    mkdirSync(rulePath(fixture), { mode: 0o700 });
    expect(readUserRuleFile(fixture.home)).toEqual({ ok: false, reason: "not_regular_file" });
  });

  posixIt("follows a leaf symlink once to a regular file the user owns", () => {
    const fixture = makeCommandHome();
    const target = path.join(fixture.root, "rules.md");
    writeFileSync(target, "linked rules", { mode: 0o600 });
    symlinkSync(target, rulePath(fixture));
    expect(readUserRuleFile(fixture.home)).toEqual({ ok: true, content: "linked rules", bytes: Buffer.byteLength("linked rules") });
  });

  posixIt("refuses a symlink to a directory", () => {
    const fixture = makeCommandHome();
    const dir = path.join(fixture.root, "linked-dir");
    mkdirSync(dir, { mode: 0o700 });
    symlinkSync(dir, rulePath(fixture));
    expect(readUserRuleFile(fixture.home)).toEqual({ ok: false, reason: "not_regular_file" });
  });

  posixIt("refuses a dangling symlink as unreadable", () => {
    const fixture = makeCommandHome();
    symlinkSync(path.join(fixture.root, "nowhere.md"), rulePath(fixture));
    expect(readUserRuleFile(fixture.home)).toEqual({ ok: false, reason: "unreadable" });
  });

  posixIt("refuses a symlink to a world-writable file as unsafe", () => {
    const fixture = makeCommandHome();
    const target = path.join(fixture.root, "world.md");
    writeFileSync(target, "loose rules", { mode: 0o666 });
    chmodSync(target, 0o666);
    symlinkSync(target, rulePath(fixture));
    expect(readUserRuleFile(fixture.home)).toEqual({ ok: false, reason: "unsafe_file" });
  });
});
