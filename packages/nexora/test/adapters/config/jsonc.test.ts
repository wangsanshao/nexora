import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { parseJsonc } from "../../../src/adapters/config/jsonc.js";
import { ConfigError } from "../../../src/application/config/schema.js";

describe("bounded JSONC parser", () => {
  it("accepts comments and trailing commas without treating string contents as syntax", () => {
    expect(parseJsonc('/* before */ { "url": "https://example.invalid/*literal*/", // after\n "escaped": "quote\\\" // literal", "nested": [true, false, null, {"value": -1.25e+2,},], } // end')).toEqual({
      url: "https://example.invalid/*literal*/", escaped: 'quote" // literal', nested: [true, false, null, { value: -125 }],
    });
    expect(parseJsonc('{"empty":{/*comment*/},"array":[/*comment*/],}')).toEqual({ empty: {}, array: [] });
    expect(parseJsonc('"\\b\\f\\n\\r\\t\\/\\u0041\\uD801\\uDC37"')).toBe("\b\f\n\r\t/A\u{10437}");
  });

  it.each([
    '{"name":1,"name":2}', '{"name":1,"na\\u006de":2}', '{"nested":{"key":1,"key":2}}',
    '{"__proto__":1}', '{"constructor":1}', '{"prototype":1}', '{"nested":{"\\u005f_proto__":{}}}',
  ])("rejects duplicate and dangerous decoded keys %#", (text) => {
    expect(() => parseJsonc(text)).toThrow(ConfigError);
  });

  it.each(["", " ", "undefined", "NaN", "Infinity", "-Infinity", "1e309", "01", "-01", "+1", ".1", "1.", "1e", "1e+", "--1",
    "true false", "/* unclosed", "/", "// only comment", '{"a" 1}', "{a:1}", '{"a":1,,}', "[1,,]", "[,]", "[1 2]", "{}x",
    '"unclosed', '"bad\\x01"', '"bad\\u001"', '"bad\\uZZZZ"', '"bad\nline"', "\uFEFF{}"])("rejects malformed syntax %#", (text) => {
    expect(() => parseJsonc(text)).toThrow(ConfigError);
  });

  it("accepts finite JSON numeric syntax and rejects non-finite results", () => {
    expect(parseJsonc("[0,-0,1,-1,0.5,-1.5,1e2,1E-2,1e+2,]")).toEqual([0, -0, 1, -1, 0.5, -1.5, 100, 0.01, 100]);
    expect(() => parseJsonc("-1e999")).toThrow(ConfigError);
  });

  it("bounds UTF-8 file size, decoded string length, container depth and parsed nodes", () => {
    expect(parseJsonc(`"${"a".repeat(65_536)}"`)).toHaveLength(65_536);
    expect(() => parseJsonc(`"${"a".repeat(65_537)}"`)).toThrow(ConfigError);
    expect(() => parseJsonc(`"${"界".repeat(50_000)}"`)).toThrow(ConfigError);
    expect(parseJsonc(`/*${"a".repeat(131_067)}*/0`)).toBe(0);
    expect(() => parseJsonc(`/*${"a".repeat(131_068)}*/0`)).toThrow(ConfigError);
    expect(parseJsonc(`${"[".repeat(32)}0${"]".repeat(32)}`)).toBeDefined();
    expect(() => parseJsonc(`${"[".repeat(33)}0${"]".repeat(33)}`)).toThrow(ConfigError);
    expect(parseJsonc(`[${Array.from({ length: 4_095 }, () => "0").join(",")}]`)).toHaveLength(4_095);
    expect(() => parseJsonc(`[${Array.from({ length: 4_096 }, () => "0").join(",")}]`)).toThrow(ConfigError);
  });

  it("uses fixed diagnostics without retaining secrets or parser context", () => {
    try {
      parseJsonc('{"token":"secret-fixture",INVALID}');
      expect.fail("invalid JSONC should be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).code).toBe("CONFIG_JSONC_INVALID");
      expect((error as ConfigError).message).toBe("Configuration JSONC is invalid.");
      expect(String(error)).not.toContain("secret-fixture");
    }
  });

  it("property: round-trips JSON objects including escaped keys and finite numeric values", () => {
    const key = fc.string({ maxLength: 20 }).filter((value) => value !== "__proto__" && value !== "constructor" && value !== "prototype");
    const item = fc.oneof(fc.string({ maxLength: 30 }), fc.double({ noNaN: true, noDefaultInfinity: true }), fc.boolean(), fc.constant(null));
    fc.assert(fc.property(fc.dictionary(key, item, { maxKeys: 20 }), (object) => {
      const encoded = JSON.stringify(object);
      expect(parseJsonc(encoded)).toEqual(JSON.parse(encoded));
    }), { numRuns: 100 });
  });

  it("property: round-trips ordinary JSON and equivalent JSONC array formatting", () => {
    fc.assert(fc.property(fc.array(fc.oneof(fc.string({ maxLength: 30 }), fc.integer(), fc.boolean(), fc.constant(null)), { maxLength: 30 }), (items) => {
      expect(parseJsonc(JSON.stringify(items))).toEqual(items);
      const jsonc = `[/*start*/${items.map((item) => `${JSON.stringify(item)},/*item*/`).join("")}]`;
      expect(parseJsonc(jsonc)).toEqual(items);
    }), { numRuns: 100 });
  });
});
