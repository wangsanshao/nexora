import { describe, expect, it } from "vitest";

import { ConfigError } from "../../../src/application/config/schema.js";
import { parseToml, parseTomlValue } from "../../../src/adapters/config/toml.js";

/** Valid documents, shaped after the official TOML 1.0 specification examples and toml-test. */
const validCases: ReadonlyArray<readonly [name: string, source: string, expected: unknown]> = [
  ["empty document", "", {}],
  ["only comments and blank lines", "# a\n\n   # b\r\n\t\n", {}],
  ["bare key", "key = \"value\"\nbare_key = 1\nbare-key = 2\n1234 = 3\n", { key: "value", bare_key: 1, "bare-key": 2, "1234": 3 }],
  ["quoted keys", "\"127.0.0.1\" = \"v\"\n\"character encoding\" = \"v\"\n'quoted \"value\"' = 1\n\"\" = 0\n",
    { "127.0.0.1": "v", "character encoding": "v", 'quoted "value"': 1, "": 0 }],
  ["dotted keys", "name = \"Orange\"\nphysical.color = \"orange\"\nphysical.shape = \"round\"\nsite.\"google.com\" = true\n",
    { name: "Orange", physical: { color: "orange", shape: "round" }, site: { "google.com": true } }],
  ["whitespace around dots", "fruit . flavor = \"banana\"\n", { fruit: { flavor: "banana" } }],
  ["numeric dotted key", "3.14159 = \"pi\"\n", { "3": { "14159": "pi" } }],
  ["basic string escapes", String.raw`s = "I'm a string. \"You can quote me\". Name\tJos\u00E9\nLocation\tSF. \U0001F600 \\ \b\f\r"` + "\n",
    { s: "I'm a string. \"You can quote me\". Name\tJos\u00E9\nLocation\tSF. \u{1F600} \\ \b\f\r" }],
  ["literal string", "winpath = 'C:\\Users\\nodejs\\templates'\nregex = '<\\i\\c*\\s*>'\n",
    { winpath: "C:\\Users\\nodejs\\templates", regex: "<\\i\\c*\\s*>" }],
  ["multi-line basic drops the first newline", "s = \"\"\"\nRoses are red\nViolets are blue\"\"\"\n", { s: "Roses are red\nViolets are blue" }],
  ["multi-line basic CRLF normalizes", "s = \"\"\"\r\nA\r\nB\"\"\"\r\n", { s: "A\nB" }],
  ["multi-line basic line continuation", "s = \"\"\"\nThe quick brown \\\n\n   fox jumps over \\\n   the lazy dog.\"\"\"\n", { s: "The quick brown fox jumps over the lazy dog." }],
  ["multi-line basic trailing quotes", "a = \"\"\"Here are two quotes: \"\" ok\"\"\"\nb = \"\"\"ends with \"\"\"\"\nc = \"\"\"ends with two \"\"\"\"\"\n",
    { a: "Here are two quotes: \"\" ok", b: "ends with \"", c: "ends with two \"\"" }],
  ["multi-line literal", "re = '''\nI [dw]on't need \\d{2} apples\nsecond'''\nq = '''x'''''\n", { re: "I [dw]on't need \\d{2} apples\nsecond", q: "x''" }],
  ["integers", "a = 99\nb = +17\nc = -17\nd = 0\ne = 1_000\nf = 5_349_221\ng = 0xDEADBEEF\nh = 0xdead_beef\ni = 0o01234567\nj = 0b11010110\nk = -0\n",
    { a: 99, b: 17, c: -17, d: 0, e: 1000, f: 5349221, g: 0xdeadbeef, h: 0xdeadbeef, i: 0o1234567, j: 0b11010110, k: 0 }],
  ["floats", "a = +1.0\nb = 3.1415\nc = -0.01\nd = 5e+22\ne = 1e06\nf = -2E-2\ng = 6.626e-34\nh = 224_617.445_991_228\ni = -0.0\n",
    { a: 1, b: 3.1415, c: -0.01, d: 5e22, e: 1e6, f: -0.02, g: 6.626e-34, h: 224617.445991228, i: 0 }],
  ["special floats", "a = inf\nb = +inf\nc = -inf\nd = nan\n", { a: Infinity, b: Infinity, c: -Infinity, d: Number.NaN }],
  ["booleans", "a = true\nb = false\n", { a: true, b: false }],
  ["date-times are kept as text", "odt1 = 1979-05-27T07:32:00Z\nodt2 = 1979-05-27T00:32:00.999999-07:00\nodt3 = 1979-05-27 07:32:00Z\nldt = 1979-05-27T07:32:00\nld = 1979-05-27\nlt = 07:32:00\nlt2 = 00:32:00.999\nlower = 1979-05-27t07:32:00z\nleap = 1990-12-31T23:59:60Z\n",
    { odt1: "1979-05-27T07:32:00Z", odt2: "1979-05-27T00:32:00.999999-07:00", odt3: "1979-05-27 07:32:00Z", ldt: "1979-05-27T07:32:00", ld: "1979-05-27", lt: "07:32:00", lt2: "00:32:00.999", lower: "1979-05-27t07:32:00z", leap: "1990-12-31T23:59:60Z" }],
  ["leap day", "d = 2024-02-29\n", { d: "2024-02-29" }],
  ["date followed by a comment keeps its text", "d = 1979-05-27 # birthday\n", { d: "1979-05-27" }],
  ["arrays", "a = [ 1, 2, 3 ]\nb = [ \"red\", \"yellow\" ]\nc = [ [ 1, 2 ], [\"a\", \"b\", \"c\"] ]\nd = [ 1, 2.0, \"x\", true ]\ne = []\nf = [\n  1, # one\n  2,\n]\ng = [\n]\n",
    { a: [1, 2, 3], b: ["red", "yellow"], c: [[1, 2], ["a", "b", "c"]], d: [1, 2, "x", true], e: [], f: [1, 2], g: [] }],
  ["array of inline tables", "points = [ { x = 1, y = 2 }, { x = 7, y = 8 } ]\n", { points: [{ x: 1, y: 2 }, { x: 7, y: 8 }] }],
  ["tables", "[table-1]\nkey1 = \"some string\"\n[table-2]\nkey2 = 123\n", { "table-1": { key1: "some string" }, "table-2": { key2: 123 } }],
  ["nested and spaced table headers", "[dog.\"tater.man\"]\ntype.name = \"pug\"\n[ a . b ]\nx = 1\n", { dog: { "tater.man": { type: { name: "pug" } } }, a: { b: { x: 1 } } }],
  ["super table defined after sub table", "[x.y.z.w]\nk = 1\n[x]\nj = 2\n", { x: { j: 2, y: { z: { w: { k: 1 } } } } }],
  ["root keys before tables", "title = \"x\"\n[owner]\nname = \"y\"\n", { title: "x", owner: { name: "y" } }],
  ["inline tables", "name = { first = \"Tom\", last = \"Preston-Werner\" }\npoint = { x = 1, y = 2 }\nanimal = { type.name = \"pug\" }\nempty = {}\nnested = { a = { b = [1, { c = 2 }] } }\n",
    { name: { first: "Tom", last: "Preston-Werner" }, point: { x: 1, y: 2 }, animal: { type: { name: "pug" } }, empty: {}, nested: { a: { b: [1, { c: 2 }] } } }],
  ["table arrays", "[[products]]\nname = \"Hammer\"\nsku = 738594937\n\n[[products]]\n\n[[products]]\nname = \"Nail\"\n",
    { products: [{ name: "Hammer", sku: 738594937 }, {}, { name: "Nail" }] }],
  ["nested table arrays", "[[fruits]]\nname = \"apple\"\n[fruits.physical]\ncolor = \"red\"\n[[fruits.varieties]]\nname = \"red delicious\"\n[[fruits.varieties]]\nname = \"granny smith\"\n[[fruits]]\nname = \"banana\"\n[[fruits.varieties]]\nname = \"plantain\"\n",
    { fruits: [{ name: "apple", physical: { color: "red" }, varieties: [{ name: "red delicious" }, { name: "granny smith" }] }, { name: "banana", varieties: [{ name: "plantain" }] }] }],
  ["sub-table under dotted-key table", "[fruit]\napple.color = \"red\"\napple.taste.sweet = true\n[fruit.apple.texture]\nsmooth = true\n",
    { fruit: { apple: { color: "red", taste: { sweet: true }, texture: { smooth: true } } } }],
  ["dotted keys keep extending one table", "a.b.c = 1\na.b.d = 2\na.e = 3\n", { a: { b: { c: 1, d: 2 }, e: 3 } }],
  ["Windows line endings", "a = 1\r\n[t]\r\nb = 2\r\n", { a: 1, t: { b: 2 } }],
  ["no trailing newline", "a = 1", { a: 1 }],
  ["tab is allowed in comments and strings", "a = \"x\ty\" # c\td\n", { a: "x\ty" }],
  ["prototype-looking names that are not dangerous", "toString = 1\nhasOwnProperty = 2\nvalueOf.x = 3\n", { toString: 1, hasOwnProperty: 2, valueOf: { x: 3 } }],
  ["Codex-shaped configuration", [
    "model = \"gpt-5.1\"",
    "model_provider = \"openai\"",
    "model_reasoning_effort = \"medium\"",
    "approval_policy = \"on-request\"",
    "sandbox_mode = \"workspace-write\"",
    "personality = \"pragmatic\"",
    "# comment",
    "[sandbox_workspace_write]",
    "network_access = false",
    "writable_roots = [\"/tmp\", '/var/tmp']",
    "",
    "[model_providers.azure]",
    "name = \"Azure\"",
    "base_url = \"https://example.invalid/openai\"",
    "query_params = { api-version = \"2025-04-01-preview\" }",
    "http_headers = { \"X-Feature\" = \"on\" }",
    "",
    "[mcp_servers.pencil]",
    "command = \"/opt/mcp/server\"",
    "args = [ \"--app\", \"codex\", \"--agent\", \"codexCLI\" ]",
    "env = { LOG = \"1\" }",
    "startup_timeout_sec = 20",
    "",
    "[profiles.fast]",
    "model = \"gpt-5.1-mini\"",
    "",
    "[projects.\"/Users/me/work\"]",
    "trust_level = \"trusted\"",
    "",
    "[[hooks]]",
    "event = \"x\"",
    "",
  ].join("\n"), {
    model: "gpt-5.1", model_provider: "openai", model_reasoning_effort: "medium", approval_policy: "on-request",
    sandbox_mode: "workspace-write", personality: "pragmatic",
    sandbox_workspace_write: { network_access: false, writable_roots: ["/tmp", "/var/tmp"] },
    model_providers: { azure: { name: "Azure", base_url: "https://example.invalid/openai", query_params: { "api-version": "2025-04-01-preview" }, http_headers: { "X-Feature": "on" } } },
    mcp_servers: { pencil: { command: "/opt/mcp/server", args: ["--app", "codex", "--agent", "codexCLI"], env: { LOG: "1" }, startup_timeout_sec: 20 } },
    profiles: { fast: { model: "gpt-5.1-mini" } },
    projects: { "/Users/me/work": { trust_level: "trusted" } },
    hooks: [{ event: "x" }],
  }],
];

/** Documents the TOML 1.0 specification (or our limits) says must be rejected. */
const invalidCases: ReadonlyArray<readonly [name: string, source: string]> = [
  ["key without value", "key =\n"],
  ["value without key", "= \"v\"\n"],
  ["missing equals", "key \"v\"\n"],
  ["two pairs on one line", "a = 1 b = 2\n"],
  ["empty bare key segment", "a..b = 1\n"],
  ["trailing dot key", "a. = 1\n"],
  ["leading dot key", ".a = 1\n"],
  ["bare key with illegal character", "a$ = 1\n"],
  ["duplicate key", "a = 1\na = 2\n"],
  ["duplicate key via quotes", "a = 1\n\"a\" = 2\n"],
  ["duplicate table", "[a]\n[a]\n"],
  ["duplicate table after content", "[a]\nx = 1\n[a]\ny = 2\n"],
  ["table redefines key", "a = 1\n[a]\n"],
  ["key redefines table", "[a]\n[b]\n[a.c]\nd = 1\n[a]\n"],
  ["dotted key into explicit table", "[a.b]\n[a]\nb.c = 1\n"],
  ["dotted-defined table reopened by header", "[a]\nb.c = 1\n[a.b]\n"],
  ["dotted-defined table reopened by deeper dotted header", "[a]\nb.c.d = 1\n[a.b.c]\n"],
  ["dotted key extends a value", "a = 1\na.b = 2\n"],
  ["inline table extended by header", "a = { b = 1 }\n[a.c]\n"],
  ["inline table extended by dotted key", "a = { b = 1 }\na.c = 2\n"],
  ["inline table with duplicate key", "a = { b = 1, b = 2 }\n"],
  ["inline table trailing comma", "a = { b = 1, }\n"],
  ["inline table leading comma", "a = { , b = 1 }\n"],
  ["inline table newline", "a = { b = 1,\n c = 2 }\n"],
  ["inline table comment", "a = { b = 1 # c\n}\n"],
  ["static array extended by table array", "a = [ { b = 1 } ]\n[[a]]\n"],
  ["static array extended by header", "a = [ ]\n[a.b]\n"],
  ["table array conflicts with table", "[a]\n[[a]]\n"],
  ["table conflicts with table array", "[[a]]\n[a]\n"],
  ["table array over value", "a = 1\n[[a]]\n"],
  ["spaced table array brackets", "[ [a] ]\n"],
  ["spaced closing table array brackets", "[[a] ]\n"],
  ["unclosed header", "[a\n"],
  ["empty header", "[]\n"],
  ["trailing characters after header", "[a] b\n"],
  ["leading zeros", "a = 0123\n"],
  ["plus on prefixed integer", "a = +0x10\n"],
  ["empty prefixed integer", "a = 0x\n"],
  ["bad hex digit", "a = 0xZ\n"],
  ["bad octal digit", "a = 0o8\n"],
  ["bad binary digit", "a = 0b2\n"],
  ["leading underscore", "a = _1\n"],
  ["trailing underscore", "a = 1_\n"],
  ["double underscore", "a = 1__0\n"],
  ["underscore next to point", "a = 1_.0\n"],
  ["integer above int64", "a = 9223372036854775808\n"],
  ["integer above safe range", "a = 9007199254740993\n"],
  ["integer below int64", "a = -9223372036854775809\n"],
  ["leading dot float", "a = .5\n"],
  ["trailing dot float", "a = 5.\n"],
  ["point before exponent", "a = 1.e5\n"],
  ["empty exponent", "a = 1e\n"],
  ["float with leading zero", "a = 01.5\n"],
  ["float overflow", "a = 1e999\n"],
  ["uppercase special float", "a = INF\n"],
  ["uppercase boolean", "a = True\n"],
  ["bare word value", "a = hello\n"],
  ["unclosed basic string", "a = \"abc\n"],
  ["unclosed basic string at end", "a = \"abc"],
  ["newline in basic string", "a = \"ab\ncd\"\n"],
  ["unknown escape", "a = \"\\q\"\n"],
  ["escape e is TOML 1.1", "a = \"\\e\"\n"],
  ["short unicode escape", "a = \"\\u12\"\n"],
  ["surrogate unicode escape", "a = \"\\uD800\"\n"],
  ["out of range unicode escape", "a = \"\\U00110000\"\n"],
  ["escape in literal string is not decoded but newline is rejected", "a = 'ab\ncd'\n"],
  ["unclosed literal string", "a = 'abc\n"],
  ["unclosed multi-line string", "a = \"\"\"abc\n"],
  ["unclosed multi-line literal", "a = '''abc\n"],
  ["too many closing quotes in multi-line", "a = \"\"\"abc\"\"\"\"\"\"\n"],
  ["line continuation followed by text", "a = \"\"\"a \\ b\n\"\"\"\n"],
  ["control character in string", "a = \"a\u0001b\"\n"],
  ["delete character in string", "a = \"a\u007fb\"\n"],
  ["control character in comment", "a = 1 # a\u0007b\n"],
  ["control character in multi-line string", "a = \"\"\"a\u0000b\"\"\"\n"],
  ["bare carriage return", "a = 1\rb = 2\n"],
  ["bare carriage return in multi-line string", "a = \"\"\"a\rb\"\"\"\n"],
  ["lone high surrogate", "a = \"\ud800\"\n"],
  ["lone low surrogate in comment", "# \udc00\n"],
  ["leading byte-order mark", "\ufeffa = 1\n"],
  ["array missing comma", "a = [1 2]\n"],
  ["array double comma", "a = [1,,2]\n"],
  ["array only comma", "a = [,]\n"],
  ["array leading comma", "a = [,1]\n"],
  ["unclosed array", "a = [1, 2\n"],
  ["unclosed inline table", "a = { b = 1\n"],
  ["invalid month", "d = 1979-13-01\n"],
  ["invalid day", "d = 1979-02-29\n"],
  ["invalid day in 30-day month", "d = 1979-04-31\n"],
  ["invalid hour", "d = 24:00:00\n"],
  ["invalid minute", "d = 12:60:00\n"],
  ["invalid second", "d = 12:00:61\n"],
  ["invalid offset hour", "d = 1979-05-27T07:32:00+24:00\n"],
  ["time without seconds", "d = 07:32\n"],
  ["date with two-digit year", "d = 79-05-27\n"],
  ["date-time without date separator", "d = 1979-05-27T\n"],
  ["unquoted multi-line key", "\"\"\"a\"\"\" = 1\n"],
  ["dangerous key", "__proto__ = 1\n"],
  ["dangerous quoted key", "\"__proto__\" = 1\n"],
  ["dangerous dotted key", "a.__proto__.b = 1\n"],
  ["dangerous header", "[__proto__]\n"],
  ["dangerous table array header", "[[a.constructor]]\n"],
  ["dangerous inline key", "a = { prototype = 1 }\n"],
];

function nestedArrays(depth: number): string {
  return `a = ${"[".repeat(depth)}${"]".repeat(depth)}\n`;
}

function failureOf(action: () => unknown): ConfigError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  return expect.fail("Expected a ConfigError");
}

describe("TOML parser", () => {
  it.each(validCases)("accepts %s", (_name, source, expected) => {
    expect(parseToml(source)).toEqual(expected);
  });

  it.each(invalidCases)("rejects %s", (_name, source) => {
    const error = failureOf(() => parseToml(source));
    expect(error.code).toBe("CONFIG_INVALID");
    expect(error.message).toBe("Configuration is invalid.");
    expect(error.cause).toBeUndefined();
  });

  it("returns plain objects with ordinary prototypes and own data properties", () => {
    const parsed = parseToml("a.b = 1\n[c]\nd = [{ e = 1 }]\n") as Record<string, Record<string, unknown>>;
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(parsed["a"])).toBe(Object.prototype);
    expect(Object.keys(parsed)).toEqual(["a", "c"]);
  });

  it("keeps names that exist on Object.prototype as ordinary keys without polluting it", () => {
    const parsed = parseToml("toString = 1\n") as Record<string, unknown>;
    expect(Object.hasOwn(parsed, "toString")).toBe(true);
    expect(({} as Record<string, unknown>)["toString"]).toBeTypeOf("function");
  });

  it("keeps surrogate pairs and non-ASCII text intact", () => {
    expect(parseToml("a = \"\u{1F600}\u00e9\u4e2d\"\n")).toEqual({ a: "\u{1F600}\u00e9\u4e2d" });
  });

  describe("limits", () => {
    it("accepts a document at the byte limit and rejects one above it", () => {
      const prefix = "# ";
      const exact = `${prefix}${"x".repeat(131_072 - prefix.length)}`;
      expect(parseToml(exact)).toEqual({});
      expect(failureOf(() => parseToml(`${exact}x`)).code).toBe("CONFIG_INVALID");
    });

    it("measures the limit in UTF-8 bytes", () => {
      expect(failureOf(() => parseToml(`# ${"\u00e9".repeat(65_536)}`)).code).toBe("CONFIG_INVALID");
    });

    it("limits string length", () => {
      expect(parseToml(`a = "${"x".repeat(65_536)}"\n`)).toEqual({ a: "x".repeat(65_536) });
      expect(() => parseToml(`a = "${"x".repeat(65_537)}"\n`)).toThrow(ConfigError);
      expect(() => parseToml(`a = '''${"x".repeat(65_537)}'''\n`)).toThrow(ConfigError);
    });

    it("limits array and inline-table nesting to 32 levels", () => {
      expect(() => parseToml(nestedArrays(31))).not.toThrow();
      expect(() => parseToml(nestedArrays(33))).toThrow(ConfigError);
      expect(() => parseToml(`a = ${"{ b = ".repeat(33)}1${" }".repeat(33)}\n`)).toThrow(ConfigError);
    });

    it("limits table path depth to 32 levels", () => {
      const path = (depth: number): string => Array.from({ length: depth }, (_, index) => `k${index}`).join(".");
      expect(() => parseToml(`[${path(32)}]\n`)).not.toThrow();
      expect(() => parseToml(`[${path(33)}]\n`)).toThrow(ConfigError);
      expect(() => parseToml(`${path(33)} = 1\n`)).toThrow(ConfigError);
      expect(() => parseToml(`[${path(30)}]\n${path(3)} = 1\n`)).toThrow(ConfigError);
    });

    it("limits the number of nodes", () => {
      const within = Array.from({ length: 1000 }, (_, index) => `k${index} = ${index}`).join("\n");
      expect(() => parseToml(within)).not.toThrow();
      const tooMany = Array.from({ length: 2100 }, (_, index) => `k${index} = ${index}`).join("\n");
      expect(() => parseToml(tooMany)).toThrow(ConfigError);
      expect(() => parseToml(`a = [${"1,".repeat(4100)}]\n`)).toThrow(ConfigError);
    });
  });

  it("rejects non-string input", () => {
    expect(() => parseToml(undefined as unknown as string)).toThrow(ConfigError);
  });
});

describe("TOML single value parser", () => {
  it.each([
    ["\"text\"", "text"],
    ["'literal'", "literal"],
    ["  42  ", 42],
    ["-1.5", -1.5],
    ["true", true],
    ["false", false],
    ["[1, \"a\", [true]]", [1, "a", [true]]],
    ["{ a = 1, b.c = \"x\" }", { a: 1, b: { c: "x" } }],
    ["1979-05-27T07:32:00Z", "1979-05-27T07:32:00Z"],
    ["\"\"\"multi\nline\"\"\"", "multi\nline"],
    ["[\n  1,\n  2,\n]", [1, 2]],
    ["0x1F", 31],
  ] as const)("parses %j", (source, expected) => {
    expect(parseTomlValue(source)).toEqual(expected);
  });

  it.each([
    "",
    "   ",
    "hello",
    "1 2",
    "\"a\" \"b\"",
    "1 # comment",
    "1\n",
    "[1,",
    "{ a = 1, }",
    "\"unterminated",
    "{ __proto__ = 1 }",
    "a = 1",
    "9223372036854775808",
  ])("rejects %j", (source) => {
    expect(failureOf(() => parseTomlValue(source)).code).toBe("CONFIG_INVALID");
  });
});
