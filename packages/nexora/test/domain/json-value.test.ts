import { describe, expect, it } from "vitest";

import { cloneJsonValue, deepFreeze } from "../../src/domain/json-value.js";

const limits = {
  maxDepth: 4,
  maxArrayItems: 3,
  maxObjectEntries: 3,
  maxStringBytes: 8,
  maxNodes: 32,
  maxTotalBytes: 128,
};

describe("JSON value boundary", () => {
  it("returns a detached JSON value", () => {
    const input = { nested: { value: "before" }, values: [1, true, null] };
    const cloned = cloneJsonValue(input, limits);
    input.nested.value = "after";

    expect(cloned).toEqual({ nested: { value: "before" }, values: [1, true, null] });
  });

  it("rejects non-JSON values, cycles, and non-finite numbers", () => {
    expect(() => cloneJsonValue(new Date(), limits)).toThrow("plain JSON objects");
    expect(() => cloneJsonValue(Number.POSITIVE_INFINITY, limits)).toThrow("finite JSON numbers");
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(() => cloneJsonValue(cyclic, limits)).toThrow("circular reference");
  });

  it("enforces depth, collection, and UTF-8 string limits", () => {
    expect(() => cloneJsonValue([1, 2, 3, 4], limits)).toThrow("array item limit");
    expect(() => cloneJsonValue({ a: 1, b: 2, c: 3, d: 4 }, limits)).toThrow(
      "object entry limit",
    );
    expect(cloneJsonValue("你好", { ...limits, maxStringBytes: 6 })).toBe("你好");
    expect(() => cloneJsonValue("你好呀", limits)).toThrow("string byte limit");
    expect(cloneJsonValue({ 你好: 1 }, { ...limits, maxStringBytes: 6 })).toEqual({ 你好: 1 });
    expect(() => cloneJsonValue({ 你好呀: 1 }, limits)).toThrow("string byte limit");
    expect(() => cloneJsonValue({ a: { b: { c: { d: { e: 1 } } } } }, limits)).toThrow(
      "maximum depth",
    );
  });

  it.each([
    "maxDepth",
    "maxArrayItems",
    "maxObjectEntries",
    "maxStringBytes",
    "maxNodes",
    "maxTotalBytes",
  ] as const)("rejects an invalid %s limit", (name) => {
    expect(() => cloneJsonValue(null, { ...limits, [name]: 0 })).toThrow(
      `${name} must be a positive safe integer`,
    );
    expect(() => cloneJsonValue(null, { ...limits, [name]: 1.5 })).toThrow(
      `${name} must be a positive safe integer`,
    );
  });

  it("rejects sparse arrays instead of serializing holes as null", () => {
    expect(() => cloneJsonValue(new Array(1), limits)).toThrow(
      "$[0] must not be a sparse array slot",
    );
  });

  it("bounds cumulative expansion of shared references", () => {
    let shared: unknown = "x";
    for (let depth = 0; depth < 10; depth += 1) {
      shared = [shared, shared];
    }

    expect(() =>
      cloneJsonValue(shared, {
        ...limits,
        maxDepth: 12,
        maxArrayItems: 2,
        maxNodes: 64,
        maxTotalBytes: 256,
      }),
    ).toThrow(/JSON (node|total byte) limit/);
  });

  it("deep-freezes children even when the root is already frozen", () => {
    const nested = { values: [1, 2] };
    const value = Object.freeze({ nested });
    deepFreeze(value);

    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(nested)).toBe(true);
    expect(Object.isFrozen(nested.values)).toBe(true);
  });
});
