import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  maximumUserRuleFiles,
  readUserRuleDirectory,
  userRuleDirectoryPath,
} from "../../../src/adapters/context/user-rule-directory.js";
import { maximumUserRuleFileBytes } from "../../../src/adapters/context/user-rule-file.js";
import { cleanupCommandHomes, makeCommandHome, putCommandFile, type CommandHome } from "../../fixtures/command-home.js";

const posixIt = it.runIf(process.platform !== "win32");

afterEach(cleanupCommandHomes);

function rulesPath(fixture: CommandHome): string {
  return path.join(fixture.home, ".nexora", "rules");
}

function putRule(fixture: CommandHome, name: string, content: string | Buffer): string {
  return putCommandFile(rulesPath(fixture), name, content);
}

describe("user rule directory scan (ADR-0051)", () => {
  it("resolves the rules directory below the private ~/.nexora directory", () => {
    const fixture = makeCommandHome();
    expect(userRuleDirectoryPath(fixture.home)).toBe(path.join(realpathSync(fixture.home), ".nexora", "rules"));
  });

  it("returns no entries when the rules directory does not exist", () => {
    const fixture = makeCommandHome();
    expect(readUserRuleDirectory(fixture.home)).toEqual({ entries: [], skipped: [] });
  });

  it("returns no entries for an empty rules directory", () => {
    const fixture = makeCommandHome();
    mkdirSync(rulesPath(fixture), { mode: 0o700 });
    expect(readUserRuleDirectory(fixture.home)).toEqual({ entries: [], skipped: [] });
  });

  it("returns no entries when the rules path is a regular file", () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "rules", "not a directory");
    expect(readUserRuleDirectory(fixture.home)).toEqual({ entries: [], skipped: [] });
  });

  it("reads every regular UTF-8 .md file, sorted by name regardless of write order", () => {
    const fixture = makeCommandHome();
    putRule(fixture, "zeta.md", "zzz");
    putRule(fixture, "alpha.md", "aaa");
    putRule(fixture, "middle.md", "mmm");
    expect(readUserRuleDirectory(fixture.home)).toEqual({
      entries: [
        { name: "alpha.md", content: "aaa", bytes: 3 },
        { name: "middle.md", content: "mmm", bytes: 3 },
        { name: "zeta.md", content: "zzz", bytes: 3 },
      ],
      skipped: [],
    });
  });

  it("injects at most 8 files and reports the overflow once, in sorted order", () => {
    const fixture = makeCommandHome();
    const names = ["j.md", "a.md", "i.md", "b.md", "h.md", "c.md", "g.md", "d.md", "f.md", "e.md"];
    for (const name of names) putRule(fixture, name, name);
    const result = readUserRuleDirectory(fixture.home);
    expect(result.skipped).toEqual(["too_many_files"]);
    // The first 8 by filename survive: a, b, c, d, e, f, g, h.
    expect(result.entries.map((entry) => entry.name)).toEqual(
      ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md", "g.md", "h.md"],
    );
    expect(result.entries).toHaveLength(maximumUserRuleFiles);
  });

  it("does not report an overflow when there are exactly 8 files", () => {
    const fixture = makeCommandHome();
    for (const letter of ["a", "b", "c", "d", "e", "f", "g", "h"]) putRule(fixture, `${letter}.md`, letter);
    const result = readUserRuleDirectory(fixture.home);
    expect(result.entries).toHaveLength(8);
    expect(result.skipped).toEqual([]);
  });

  it("skips hidden files silently", () => {
    const fixture = makeCommandHome();
    putRule(fixture, ".hidden.md", "hidden");
    putRule(fixture, "visible.md", "visible");
    const result = readUserRuleDirectory(fixture.home);
    expect(result.entries.map((entry) => entry.name)).toEqual(["visible.md"]);
    expect(result.skipped).toEqual([]);
  });

  it("skips non-.md files silently", () => {
    const fixture = makeCommandHome();
    putRule(fixture, "notes.txt", "not a rule");
    putRule(fixture, "code.md", "rule");
    const result = readUserRuleDirectory(fixture.home);
    expect(result.entries.map((entry) => entry.name)).toEqual(["code.md"]);
    expect(result.skipped).toEqual([]);
  });

  it("skips a non-regular entry (a directory named like a rule) silently", () => {
    const fixture = makeCommandHome();
    mkdirSync(rulesPath(fixture), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(rulesPath(fixture), "nested.md"), { mode: 0o700 });
    putRule(fixture, "code.md", "rule");
    const result = readUserRuleDirectory(fixture.home);
    expect(result.entries.map((entry) => entry.name)).toEqual(["code.md"]);
    expect(result.skipped).toEqual([]);
  });

  posixIt("skips a symlink entry without following it", () => {
    const fixture = makeCommandHome();
    const target = path.join(fixture.root, "outside.md");
    writeFileSync(target, "outside rule", { mode: 0o600 });
    mkdirSync(rulesPath(fixture), { recursive: true, mode: 0o700 });
    symlinkSync(target, path.join(rulesPath(fixture), "linked.md"));
    putRule(fixture, "code.md", "rule");
    const result = readUserRuleDirectory(fixture.home);
    expect(result.entries.map((entry) => entry.name)).toEqual(["code.md"]);
    expect(result.skipped).toEqual([]);
  });

  it("records not_utf8 and skips the file", () => {
    const fixture = makeCommandHome();
    putRule(fixture, "bad.md", Buffer.from([0x41, 0xff, 0xfe, 0x42]));
    putRule(fixture, "good.md", "ok");
    const result = readUserRuleDirectory(fixture.home);
    expect(result.entries.map((entry) => entry.name)).toEqual(["good.md"]);
    expect(result.skipped).toEqual(["not_utf8"]);
  });

  it("records too_large and skips a file above the 32 KiB limit, never truncating", () => {
    const fixture = makeCommandHome();
    putRule(fixture, "big.md", "x".repeat(maximumUserRuleFileBytes + 1));
    putRule(fixture, "small.md", "ok");
    const result = readUserRuleDirectory(fixture.home);
    expect(result.entries.map((entry) => entry.name)).toEqual(["small.md"]);
    expect(result.skipped).toEqual(["too_large"]);
  });

  it("accepts a file exactly at the 32 KiB limit", () => {
    const fixture = makeCommandHome();
    const content = "x".repeat(maximumUserRuleFileBytes);
    putRule(fixture, "max.md", content);
    const result = readUserRuleDirectory(fixture.home);
    expect(result.entries).toEqual([{ name: "max.md", content, bytes: maximumUserRuleFileBytes }]);
    expect(result.skipped).toEqual([]);
  });
});
