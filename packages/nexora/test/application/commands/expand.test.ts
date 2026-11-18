import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  expandCommand,
  splitCommandArguments,
  templateUsesPlaceholders,
} from "../../../src/application/commands/expand.js";

function expanded(body: string, args: string): string {
  const result = expandCommand(body, args);
  if (!result.ok) throw new Error(`expected success, got ${result.code}`);
  return result.text;
}

describe("splitCommandArguments", () => {
  const cases: ReadonlyArray<readonly [string, string, readonly string[]]> = [
    ["empty", "", []],
    ["only spaces", "   \t ", []],
    ["words", "a b  c", ["a", "b", "c"]],
    ["double quotes", "\"a b\" c", ["a b", "c"]],
    ["single quotes", "'a b' c", ["a b", "c"]],
    ["quote kinds nest", "'a \"b\"' \"c 'd'\"", ["a \"b\"", "c 'd'"]],
    ["empty quoted word", "'' x \"\"", ["", "x", ""]],
    ["adjacent quoted and bare parts join", "a\"b c\"d", ["ab cd"]],
    ["backslash escapes a space", "a\\ b", ["a b"]],
    ["backslash escapes a quote", "\\\"x\\'", ["\"x'"]],
    ["escaped quote inside double quotes", "\"a\\\"b\"", ["a\"b"]],
    ["escaped backslash inside double quotes", "\"a\\\\b\"", ["a\\b"]],
    ["other backslashes inside double quotes stay", "\"a\\nb\"", ["a\\nb"]],
    ["backslashes inside single quotes stay", "'a\\b'", ["a\\b"]],
    ["trailing backslash is literal", "a\\", ["a\\"]],
    ["escaped astral character stays whole", "\\😀 b", ["😀", "b"]],
    ["CJK and emoji words", "修复 \"登录 页面\" 😀", ["修复", "登录 页面", "😀"]],
    ["newlines separate words", "a\nb", ["a", "b"]],
  ];
  it.each(cases)("%s", (_label, input, expected) => {
    expect(splitCommandArguments(input)).toEqual({ ok: true, arguments: expected });
  });

  it.each([["\"abc"], ["'abc"], ["a \"b c"], ["it's"], ["\"a\\\""]])("rejects the unterminated quote in %j", (input) => {
    expect(splitCommandArguments(input)).toEqual({ ok: false, code: "command_args_unterminated_quote" });
  });
});

describe("expandCommand placeholders", () => {
  const cases: ReadonlyArray<readonly [string, string, string, string]> = [
    ["$1 and $2", "fix $1 then $2", "a b", "fix a then b"],
    ["$ARGUMENTS is the original text, quotes included", "run: $ARGUMENTS", "\"a b\" c", "run: \"a b\" c"],
    ["$ARGUMENTS is trimmed at both ends", "[$ARGUMENTS]", "  x y  ", "[x y]"],
    ["quoted argument is one $1", "[$1][$2]", "\"a b\" c", "[a b][c]"],
    ["missing arguments are empty", "[$1][$2][$ARGUMENTS]", "", "[][][]"],
    ["extra arguments are not used", "[$1]", "a b c", "[a]"],
    ["same placeholder twice", "$1-$1", "x", "x-x"],
    ["$9 is the last numbered placeholder", "[$9]", "1 2 3 4 5 6 7 8 nine", "[nine]"],
    ["$0 is not a placeholder", "$0 $1", "a", "$0 a"],
    ["$10 is not a placeholder (no digit run)", "$10 $1", "a", "$10 a"],
    ["$ARGUMENTS followed by punctuation", "$ARGUMENTS.", "x", "x."],
    ["$ARGUMENTSX is not a placeholder", "$ARGUMENTSX", "x", "$ARGUMENTSX\n\nARGUMENTS: x"],
    ["$ARGUMENTS_ is not a placeholder", "$ARGUMENTS_ x", "", "$ARGUMENTS_ x"],
    ["placeholder at the very end", "end $1", "z", "end z"],
    ["$$ stays and suppresses the placeholder after it", "pid $$1 / $1", "a", "pid $$1 / a"],
    ["$$ARGUMENTS stays", "$$ARGUMENTS $ARGUMENTS", "a", "$$ARGUMENTS a"],
    ["escaped $1 is literal", "price \\$1 / $1", "a", "price $1 / a"],
    ["escaped $ARGUMENTS is literal", "\\$ARGUMENTS", "a", "$ARGUMENTS\n\nARGUMENTS: a"],
    ["backslash before a non-placeholder $ stays", "\\$HOME \\x", "", "\\$HOME \\x"],
    ["shell and file syntax is plain text", "$HOME ${x} $(id) !`ls` @/etc/passwd <%x%> $1", "a", "$HOME ${x} $(id) !`ls` @/etc/passwd <%x%> a"],
    ["unicode survives", "你好 $1 😀", "世界", "你好 世界 😀"],
    ["lone dollar", "cost: $ 5 and $", "", "cost: $ 5 and $"],
  ];
  it.each(cases)("%s", (_label, body, args, expected) => {
    expect(expanded(body, args)).toBe(expected);
  });

  it("does not expand placeholders that arrive inside arguments (single pass)", () => {
    expect(expanded("[$1][$ARGUMENTS]", "$ARGUMENTS $2")).toBe("[$ARGUMENTS][$ARGUMENTS $2]");
    expect(expanded("[$1]", "/other\\ cmd")).toBe("[/other cmd]");
    expect(expanded("$ARGUMENTS", "$1 $$ \\$1")).toBe("$1 $$ \\$1");
  });

  it("reports how the placeholders were filled", () => {
    const result = expandCommand("$1 $2 $3", "only");
    expect(result).toMatchObject({ ok: true, emptyPlaceholders: 2, unusedArguments: 0, appendedArguments: false });
    expect(expandCommand("$1", "a b c")).toMatchObject({ ok: true, emptyPlaceholders: 0, unusedArguments: 2 });
    expect(expandCommand("$ARGUMENTS", "a b c")).toMatchObject({ ok: true, unusedArguments: 0 });
  });
});

describe("expandCommand without placeholders", () => {
  it("appends the arguments instead of dropping them", () => {
    expect(expanded("Do the thing.", "add dark mode")).toBe("Do the thing.\n\nARGUMENTS: add dark mode");
    expect(expandCommand("Do the thing.", "x")).toMatchObject({ ok: true, appendedArguments: true });
  });

  it("keeps the argument text as typed, quotes and all", () => {
    expect(expanded("Body", "\"a b\" 'c'")).toBe("Body\n\nARGUMENTS: \"a b\" 'c'");
  });

  it("separates with exactly one blank line however the body ends", () => {
    expect(expanded("Body\n\n\n", "x")).toBe("Body\n\nARGUMENTS: x");
  });

  it("leaves the body alone when there are no arguments", () => {
    expect(expanded("Body\n", "")).toBe("Body\n");
    expect(expanded("Body", "   ")).toBe("Body");
    expect(expandCommand("Body", "")).toMatchObject({ ok: true, appendedArguments: false });
  });

  it("does not append when only an escaped placeholder is present", () => {
    expect(expanded("literal \\$1", "x")).toBe("literal $1\n\nARGUMENTS: x");
  });

  it("does not append when a placeholder is present, even if it received nothing", () => {
    expect(expanded("[$1]", "")).toBe("[]");
  });
});

describe("expandCommand limits and errors", () => {
  it("refuses unterminated quotes even when the template has no placeholder", () => {
    expect(expandCommand("body", "\"oops")).toEqual({ ok: false, code: "command_args_unterminated_quote" });
    expect(expandCommand("$1", "'oops")).toEqual({ ok: false, code: "command_args_unterminated_quote" });
  });

  it("refuses NUL in arguments", () => {
    expect(expandCommand("x", "a\0b")).toEqual({ ok: false, code: "command_args_invalid" });
  });

  it("measures limits in UTF-8 bytes, not characters", () => {
    // 3 characters, 9 bytes.
    expect(expandCommand("$ARGUMENTS", "一二三", { maxArgumentBytes: 8 })).toEqual({ ok: false, code: "command_args_too_large" });
    expect(expandCommand("$ARGUMENTS", "一二三", { maxArgumentBytes: 9 })).toMatchObject({ ok: true, expandedBytes: 9 });
    expect(expandCommand("$ARGUMENTS", "😀", { maxExpandedBytes: 3 })).toEqual({ ok: false, code: "command_expansion_too_large" });
    expect(expandCommand("$ARGUMENTS", "😀", { maxExpandedBytes: 4 })).toMatchObject({ ok: true, expandedBytes: 4 });
  });

  it("rejects an oversize expansion instead of truncating it", () => {
    const result = expandCommand("x".repeat(100), "", { maxExpandedBytes: 99 });
    expect(result).toEqual({ ok: false, code: "command_expansion_too_large" });
  });

  it("counts the appended ARGUMENTS line toward the limit", () => {
    // "ab" + "\n\nARGUMENTS: " (13 bytes) + "c" = 16.
    expect(expandCommand("ab", "c", { maxExpandedBytes: 15 })).toEqual({ ok: false, code: "command_expansion_too_large" });
    expect(expandCommand("ab", "c", { maxExpandedBytes: 16 })).toMatchObject({ ok: true, expandedBytes: 16 });
  });

  it("applies the default argument limit", () => {
    expect(expandCommand("x", "a".repeat(8 * 1024 + 1))).toEqual({ ok: false, code: "command_args_too_large" });
    expect(expandCommand("x", "a".repeat(8 * 1024))).toMatchObject({ ok: true });
  });
});

describe("templateUsesPlaceholders", () => {
  it.each([
    ["$ARGUMENTS", true],
    ["a $1 b", true],
    ["no placeholders here", false],
    ["\\$1 only escaped", false],
    ["$$1", false],
    ["$HOME", false],
  ])("%j -> %s", (body, expected) => {
    expect(templateUsesPlaceholders(body)).toBe(expected);
  });
});

describe("expandCommand properties", () => {
  it("never re-expands argument text", () => {
    fc.assert(fc.property(
      fc.string({ maxLength: 40 }).filter((value) => !value.includes("\0") && !value.includes("\\") && !/["']/u.test(value)),
      (argument) => {
        const result = expandCommand("<$ARGUMENTS>", argument);
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.text).toBe(`<${argument.trim()}>`);
      },
    ));
  });

  it("a template with no placeholder and no arguments is returned unchanged", () => {
    fc.assert(fc.property(
      fc.string({ maxLength: 60 }).filter((body) => !templateUsesPlaceholders(body)),
      (body) => {
        const result = expandCommand(body, "");
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.text).toBe(body);
      },
    ));
  });

  it("every successful expansion reports its true UTF-8 size", () => {
    fc.assert(fc.property(fc.string({ maxLength: 40 }), fc.string({ maxLength: 40 }), (body, args) => {
      const result = expandCommand(body, args);
      if (result.ok) expect(result.expandedBytes).toBe(Buffer.byteLength(result.text, "utf8"));
    }));
  });
});
