import { describe, expect, it } from "vitest";

import {
  findJsonSchemaMismatch,
  isStrictJsonSchema,
} from "../../src/domain/json-schema.js";
import type { JsonObject } from "../../src/domain/json-value.js";

const closedObject = {
  type: "object",
  properties: {
    status: { type: "string" },
    count: { type: "integer" },
    tags: { type: "array", items: { type: "string" } },
    nested: {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false,
    },
  },
  required: ["status", "count", "tags", "nested"],
  additionalProperties: false,
} as const satisfies JsonObject;

describe("isStrictJsonSchema", () => {
  it("accepts a closed, fully required schema", () => {
    expect(isStrictJsonSchema(closedObject)).toBe(true);
  });

  it("rejects schemas that cannot be enforced", () => {
    expect(
      isStrictJsonSchema({
        type: "object",
        properties: { status: { type: "string" } },
        required: ["status"],
        additionalProperties: true,
      }),
    ).toBe(false);
    expect(
      isStrictJsonSchema({
        type: "object",
        properties: { status: { type: "string" }, extra: { type: "number" } },
        required: ["status"],
        additionalProperties: false,
      }),
    ).toBe(false);
    expect(isStrictJsonSchema({ anyOf: [{ type: "string" }] })).toBe(false);
    expect(
      isStrictJsonSchema({
        type: "object",
        properties: { status: { type: "string", minLength: 1 } },
        required: ["status"],
        additionalProperties: false,
      }),
    ).toBe(false);
    expect(
      isStrictJsonSchema({
        type: "object",
        properties: { list: { type: "array" } },
        required: ["list"],
        additionalProperties: false,
      }),
    ).toBe(false);
  });

  it("allows annotation keywords without treating them as constraints", () => {
    expect(
      isStrictJsonSchema({
        type: "object",
        properties: { status: { type: "string", description: "state" } },
        required: ["status"],
        additionalProperties: false,
      }),
    ).toBe(true);
  });
});

describe("findJsonSchemaMismatch", () => {
  const valid = {
    status: "done",
    count: 3,
    tags: ["a", "b"],
    nested: { ok: true },
  };

  it("accepts a conforming value", () => {
    expect(findJsonSchemaMismatch(closedObject, valid)).toBeNull();
  });

  it("reports the path of a wrong type", () => {
    expect(findJsonSchemaMismatch(closedObject, { ...valid, status: 1 })).toEqual({ path: "$.status" });
    expect(findJsonSchemaMismatch(closedObject, { ...valid, count: 1.5 })).toEqual({ path: "$.count" });
    expect(findJsonSchemaMismatch(closedObject, { ...valid, tags: ["a", 2] })).toEqual({
      path: "$.tags[1]",
    });
  });

  it("rejects missing and additional properties", () => {
    const { status: _status, ...missing } = valid;
    void _status;
    expect(findJsonSchemaMismatch(closedObject, missing)).toEqual({ path: "$.status" });
    expect(findJsonSchemaMismatch(closedObject, { ...valid, extra: true })).toEqual({
      path: "$.extra",
    });
  });

  it("honours enum and const", () => {
    const schema = {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["fast", "slow"] },
        version: { type: "integer", const: 2 },
      },
      required: ["mode", "version"],
      additionalProperties: false,
    } as const satisfies JsonObject;

    expect(findJsonSchemaMismatch(schema, { mode: "fast", version: 2 })).toBeNull();
    expect(findJsonSchemaMismatch(schema, { mode: "other", version: 2 })).toEqual({ path: "$.mode" });
    expect(findJsonSchemaMismatch(schema, { mode: "fast", version: 3 })).toEqual({
      path: "$.version",
    });
  });

  it("handles null and nested objects", () => {
    const schema = {
      type: "object",
      properties: {
        reason: { type: "null" },
        inner: {
          type: "object",
          properties: { value: { type: "number" } },
          required: ["value"],
          additionalProperties: false,
        },
      },
      required: ["reason", "inner"],
      additionalProperties: false,
    } as const satisfies JsonObject;

    expect(findJsonSchemaMismatch(schema, { reason: null, inner: { value: 1 } })).toBeNull();
    expect(findJsonSchemaMismatch(schema, { reason: "x", inner: { value: 1 } })).toEqual({
      path: "$.reason",
    });
    expect(findJsonSchemaMismatch(schema, { reason: null, inner: {} })).toEqual({
      path: "$.inner.value",
    });
  });
});
