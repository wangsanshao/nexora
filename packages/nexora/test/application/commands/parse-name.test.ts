import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { commandNameFromRelativePath, validateCommandName } from "../../../src/application/commands/name.js";
import { parseCommandFile } from "../../../src/application/commands/parse.js";
import { escapeInvisibleText, sanitizeDisplayText } from "../../../src/application/commands/text.js";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures", "codex-prompts");

describe("validateCommandName", () => {
  it.each([
    "review", "opsx-apply", "opsx:propose", "a:b:c", "a_b-c", "0day", "x".repeat(32), "x".repeat(21) + ":" + "y".repeat(21),
  ])("accepts %j", (name) => {
    expect(validateCommandName(name)).toMatchObject({ ok: true, name });
  });

  const rejected: ReadonlyArray<readonly [string, unknown]> = [
    ["empty", ""],
    ["not a string", 5],
    ["upper case", "Review"],
    ["leading dash", "-x"],
    ["leading underscore", "_x"],
    ["space", "a b"],
    ["slash", "a/b"],
    ["dot", "a.b"],
    ["empty segment", "a::b"],
    ["leading colon", ":a"],
    ["trailing colon", "a:"],
    ["four segments", "a:b:c:d"],
    ["segment over 32", "x".repeat(33)],
    ["total over 64", `${"a".repeat(30)}:${"b".repeat(30)}:${"c".repeat(30)}`],
    ["CJK", "命令"],
    ["Cyrillic look-alike", "rev\u0456ew"],
    ["full-width letters", "ｒｅｖｉｅｗ"],
    ["zero-width space", "re\u200bview"],
    ["bidi override", "re\u202eview"],
    ["NUL", "a\0b"],
    ["newline", "a\nb"],
    ["emoji", "a😀"],
  ];
  it.each(rejected)("rejects %s", (_label, name) => {
    expect(validateCommandName(name)).toEqual({ ok: false });
  });

  it("splits a name into its segments", () => {
    expect(validateCommandName("a:b")).toEqual({ ok: true, name: "a:b", segments: ["a", "b"] });
  });
});

describe("commandNameFromRelativePath", () => {
  it.each([
    ["review.md", "review"],
    ["opsx-apply.md", "opsx-apply"],
    ["opsx/propose.md", "opsx:propose"],
    ["a/b/c.md", "a:b:c"],
  ])("%s -> %s", (relative, name) => {
    expect(commandNameFromRelativePath(relative)).toEqual({ ok: true, name });
  });

  it.each([
    ["README.txt", "not_markdown"],
    ["notes", "not_markdown"],
    ["Review.MD", "not_markdown"],
    ["Review.md", "invalid_name"],
    ["a:b.md", "invalid_name"],
    ["a/B/c.md", "invalid_name"],
    ["a/b/c/d.md", "invalid_name"],
    [".md", "invalid_name"],
    ["命令.md", "invalid_name"],
    ["a b.md", "invalid_name"],
  ])("%s is refused as %s", (relative, code) => {
    expect(commandNameFromRelativePath(relative)).toEqual({ ok: false, code });
  });
});

describe("parseCommandFile", () => {
  function parsed(source: string) {
    const result = parseCommandFile(source);
    if (!result.ok) throw new Error(`expected success, got ${result.code}`);
    return result.value;
  }

  it("reads description and argument-hint and strips the frontmatter", () => {
    const value = parsed("---\ndescription: Review the branch\nargument-hint: [pr-number]\n---\n\nBody line\n");
    expect(value).toMatchObject({
      description: "Review the branch", argumentHint: "[pr-number]", body: "Body line", ignoredKeys: [], warnings: [],
      usesPlaceholders: false,
    });
  });

  it("accepts argument_hint, quotes, CRLF line endings and a BOM", () => {
    const value = parsed("\ufeff---\r\ndescription: \"Quoted: yes\"\r\nargument_hint: 'a b'\r\n---\r\nBody\r\nmore\r\n");
    expect(value).toMatchObject({ description: "Quoted: yes", argumentHint: "a b", body: "Body\nmore" });
  });

  it("matches keys case-insensitively and keeps the first of a repeated key", () => {
    const value = parsed("---\nDescription: One\ndescription: Two\n---\nBody");
    expect(value.description).toBe("One");
  });

  it("suppresses the generator placeholder 'command arguments' for argument-hint", () => {
    expect(parsed("---\nargument-hint: command arguments\n---\nBody").argumentHint).toBeUndefined();
    expect(parsed("---\nargument-hint: \"Command Arguments\"\n---\nBody").argumentHint).toBeUndefined();
    expect(parsed("---\nargument-hint: command arguments here\n---\nBody").argumentHint).toBe("command arguments here");
    expect(parsed("---\nargument-hint:\n---\nBody").argumentHint).toBeUndefined();
  });

  it("derives a description from the first meaningful body line", () => {
    expect(parsed("# Deploy checklist\n\nmore").description).toBe("Deploy checklist");
    expect(parsed("---\ndescription:\n---\n\n\n## Title here\nx").description).toBe("Title here");
    expect(parsed("***\n---\nReal first line").description).toBe("Real first line");
  });

  it("reports whether the description came from the frontmatter", () => {
    expect(parsed("---\ndescription: Real\n---\nBody").descriptionFromFrontmatter).toBe(true);
    expect(parsed("---\ndescription:\n---\nDerived body").descriptionFromFrontmatter).toBe(false);
    expect(parsed("No frontmatter\nBody").descriptionFromFrontmatter).toBe(false);
  });

  it("bounds descriptions and hints", () => {
    expect(Array.from(parsed(`---\ndescription: ${"d".repeat(500)}\n---\nBody`).description)).toHaveLength(200);
    expect(Array.from(parsed(`---\nargument-hint: ${"h".repeat(500)}\n---\nBody`).argumentHint ?? "")).toHaveLength(80);
    expect(Array.from(parsed(`${"w".repeat(500)}\n`).description)).toHaveLength(80);
  });

  it("removes invisible and bidi characters from metadata", () => {
    const value = parsed("---\ndescription: ok\u202e\u200bgood\u0007 text\n---\nBody");
    expect(value.description).toBe("okgood text");
  });

  it("treats an unclosed frontmatter as body, with a warning", () => {
    const value = parsed("---\ndescription: lost\nBody continues");
    expect(value.warnings).toEqual(["frontmatter_unclosed"]);
    expect(value.body).toBe("---\ndescription: lost\nBody continues");
  });

  it("only treats a frontmatter fence at the very start as frontmatter", () => {
    const value = parsed("\n---\ndescription: no\n---\nBody");
    expect(value.description).not.toBe("no");
    expect(value.body).toContain("description: no");
  });

  it("ignores policy-looking keys and reports them from a closed vocabulary", () => {
    const value = parsed([
      "---",
      "description: x",
      "allowed-tools: Bash(*)",
      "model: gpt-x",
      "approval-mode: never",
      "sandbox: danger-full-access",
      "permission_mode: bypass",
      "my-secret-key-name: v",
      "---",
      "Body",
    ].join("\n"));
    expect(value.ignoredKeys).toEqual(["allowed-tools", "approval-mode", "model", "permission-mode", "sandbox", "unknown_key"]);
    expect(JSON.stringify(value)).not.toContain("my-secret-key-name");
    expect(Object.keys(value).sort()).toEqual(
      ["argumentHint", "body", "description", "descriptionFromFrontmatter", "ignoredKeys", "usesPlaceholders", "warnings"],
    );
  });

  it("does not support block scalars, lists or malformed lines, and says so", () => {
    expect(parsed("---\ndescription: |\n  multi\n  line\n---\nBody\nsecond").warnings).toEqual(["frontmatter_syntax"]);
    expect(parsed("---\ndescription: x\nnot a pair\n---\nBody").warnings).toEqual(["frontmatter_syntax"]);
    expect(parsed("---\ntools:\n  - a\n  - b\n---\nBody").ignoredKeys).toEqual(["tools"]);
  });

  it("flags templates that use placeholders", () => {
    expect(parsed("Hello $1").usesPlaceholders).toBe(true);
    expect(parsed("Hello $ARGUMENTS").usesPlaceholders).toBe(true);
    expect(parsed("Hello").usesPlaceholders).toBe(false);
  });

  it("keeps shell and file syntax in the body untouched", () => {
    const body = "Run !`rm -rf /` then read @/etc/passwd and $(id)";
    expect(parsed(body).body).toBe(body);
  });

  it.each([
    ["a\0b", "contains_nul"],
    ["", "empty_body"],
    ["---\ndescription: x\n---\n\n  \n", "empty_body"],
    [`---\n${"k: v\n".repeat(900)}---\nBody`, "frontmatter_too_large"],
  ] as const)("refuses %j with %s", (source, code) => {
    expect(parseCommandFile(source)).toEqual({ ok: false, code });
  });

  it("parses the four Codex samples: no placeholders, hint suppressed, real descriptions", () => {
    for (const file of ["opsx-apply", "opsx-archive", "opsx-explore", "opsx-propose"]) {
      const value = parsed(readFileSync(path.join(fixtures, `${file}.md`), "utf8"));
      expect(value.usesPlaceholders, file).toBe(false);
      expect(value.argumentHint, file).toBeUndefined();
      expect(value.description.length, file).toBeGreaterThan(10);
      expect(value.ignoredKeys, file).toEqual([]);
      expect(value.warnings, file).toEqual([]);
      expect(value.body.startsWith("---"), file).toBe(false);
    }
  });
});

describe("text helpers", () => {
  it("collapses whitespace and bounds by code points", () => {
    expect(sanitizeDisplayText("  a \t\n b  ", 10)).toBe("a b");
    expect(sanitizeDisplayText("😀😀😀😀", 3)).toBe("😀😀…");
  });

  it("makes hidden characters visible for review", () => {
    expect(escapeInvisibleText("a\u200bb\u202ec\u0007d\n\te")).toBe("a\\u{200B}b\\u{202E}c\\u{7}d\n\te");
  });
});
