import { describe, expect, it } from "vitest";

import {
  maximumRuleDescriptionChars,
  maximumRuleNameChars,
  parseRuleMarkdown,
  type RuleFrontmatterResult,
} from "../../../src/adapters/context/rule-file-read.js";

function ok(source: string, fallbackName = "file.md"): RuleFrontmatterResult {
  return parseRuleMarkdown(source, fallbackName);
}

describe("rule frontmatter parsing (ADR-0051)", () => {
  it("treats a file without frontmatter as a whole-file body with the file name", () => {
    expect(ok("plain body")).toEqual({
      ok: true,
      value: { name: "file.md", description: undefined, enabled: true, body: "plain body" },
    });
  });

  it("does not treat a leading `---` that is not its own line as frontmatter", () => {
    expect(ok("---not a delimiter\nbody")).toEqual({
      ok: true,
      value: { name: "file.md", description: undefined, enabled: true, body: "---not a delimiter\nbody" },
    });
  });

  it("parses name, description and enabled, stripping the frontmatter from the body", () => {
    expect(ok("---\nname: security\ndescription: No secrets\nenabled: true\n---\nbody text\n")).toEqual({
      ok: true,
      value: { name: "security", description: "No secrets", enabled: true, body: "body text" },
    });
  });

  it("defaults name to the file name and enabled to true when absent", () => {
    expect(ok("---\ndescription: only a description\n---\nbody\n")).toEqual({
      ok: true,
      value: { name: "file.md", description: "only a description", enabled: true, body: "body" },
    });
  });

  it("falls back to the file name when the frontmatter name cleans to empty", () => {
    expect(ok('---\nname: ""\n---\nbody\n')).toEqual({
      ok: true,
      value: { name: "file.md", description: undefined, enabled: true, body: "body" },
    });
  });

  it("strips quotes and collapses whitespace in the name", () => {
    expect(ok("---\nname: '  hello   world '\n---\nbody\n")).toEqual({
      ok: true,
      value: { name: "hello world", description: undefined, enabled: true, body: "body" },
    });
  });

  it("accepts a name exactly at the 64-character limit", () => {
    const name = "a".repeat(maximumRuleNameChars);
    expect(ok(`---\nname: ${name}\n---\nbody\n`)).toMatchObject({
      ok: true,
      value: { name, enabled: true },
    });
  });

  it("rejects a name over the 64-character limit", () => {
    expect(ok(`---\nname: ${"a".repeat(maximumRuleNameChars + 1)}\n---\nbody\n`)).toEqual({
      ok: false,
      code: "name_too_long",
    });
  });

  it("truncates an over-long description to the 1024-character limit", () => {
    const result = ok(`---\ndescription: ${"d".repeat(maximumRuleDescriptionChars + 100)}\n---\nbody\n`);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.description).toHaveLength(maximumRuleDescriptionChars);
      expect(result.value.description).toContain("…");
    }
  });

  it("parses enabled false (and quoted true/false)", () => {
    expect(ok("---\nenabled: false\n---\nbody\n")).toMatchObject({ ok: true, value: { enabled: false } });
    expect(ok('---\nenabled: "false"\n---\nbody\n')).toMatchObject({ ok: true, value: { enabled: false } });
    expect(ok("---\nenabled: TRUE\n---\nbody\n")).toMatchObject({ ok: true, value: { enabled: true } });
  });

  it("rejects an enabled value that is not a strict boolean", () => {
    for (const value of ["yes", "no", "1", "0", "maybe", ""]) {
      expect(ok(`---\nenabled: ${value}\n---\nbody\n`)).toEqual({ ok: false, code: "invalid_frontmatter" });
    }
  });

  it("ignores unknown fields", () => {
    expect(ok("---\nunknown: ignored\nname: kept\n---\nbody\n")).toMatchObject({
      ok: true,
      value: { name: "kept", enabled: true },
    });
  });

  it("rejects a frontmatter block without a closing `---`", () => {
    expect(ok("---\nname: x\n")).toEqual({ ok: false, code: "invalid_frontmatter" });
  });

  it("rejects a frontmatter line without a key: value pair", () => {
    expect(ok("---\nno colon here\n---\nbody\n")).toEqual({ ok: false, code: "invalid_frontmatter" });
  });

  it("trims leading blank lines and trailing whitespace from a frontmatter body", () => {
    expect(ok("---\nname: x\n---\n\n\nbody text\n\n")).toEqual({
      ok: true,
      value: { name: "x", description: undefined, enabled: true, body: "body text" },
    });
  });

  it("normalizes CRLF line endings for frontmatter detection and parsing", () => {
    expect(ok("---\r\nname: x\r\n---\r\nbody\r\n")).toEqual({
      ok: true,
      value: { name: "x", description: undefined, enabled: true, body: "body" },
    });
  });

  it("ignores a leading BOM before a frontmatter block", () => {
    expect(ok("\ufeff---\nname: x\n---\nbody\n")).toEqual({
      ok: true,
      value: { name: "x", description: undefined, enabled: true, body: "body" },
    });
  });
});
