import { isDeepStrictEqual } from "node:util";

import type { JsonObject, JsonValue } from "./json-value.js";

/**
 * The subset of JSON Schema this runtime can both request and enforce.
 *
 * Every keyword here is checked by `findJsonSchemaMismatch`. A schema using
 * anything else is rejected up front rather than silently accepted and left
 * half-validated, which would let invalid structured output reach a caller that
 * believes it was validated.
 */
const supportedKeywords = new Set([
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "items",
  // Annotations carry no constraints, so they are ignored instead of rejected.
  "description",
  "title",
]);

const supportedTypes = new Set([
  "array",
  "boolean",
  "integer",
  "null",
  "number",
  "object",
  "string",
]);

const maxDepth = 64;
const maxPathLength = 120;

export interface JsonSchemaMismatch {
  /** JSON-path-like location, e.g. `$.items[2].status`. Never includes values. */
  readonly path: string;
}

/**
 * Reports whether a schema is inside the enforceable subset for structured
 * output: closed objects, every property required, no combinators, no keywords
 * this module cannot check.
 */
export function isStrictJsonSchema(schema: JsonValue): boolean {
  return isSupportedSchemaNode(schema, 0);
}

/**
 * Returns the first mismatch between a value and a schema, or null when the
 * value conforms. Assumes the schema already passed `isStrictJsonSchema`.
 */
export function findJsonSchemaMismatch(
  schema: JsonObject,
  value: JsonValue,
): JsonSchemaMismatch | null {
  return findMismatchAt(schema, value, "$", 0);
}

function isSupportedSchemaNode(schema: JsonValue, depth: number): boolean {
  if (depth > maxDepth || !isPlainObject(schema)) return false;
  for (const key of Object.keys(schema)) {
    if (!supportedKeywords.has(key)) return false;
  }
  const type = schema.type;
  if (typeof type !== "string" || !supportedTypes.has(type)) return false;
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) return false;
  if (schema.const !== undefined) {
    // Any JSON value is a legal const; nothing further to check.
  }
  if (schema.type === "object") {
    if (schema.additionalProperties !== false) return false;
    const properties = schema.properties;
    if (properties === undefined || !isPlainObject(properties)) return false;
    const required = schema.required;
    if (!Array.isArray(required)) return false;
    const requiredNames = required.filter((entry): entry is string => typeof entry === "string");
    if (requiredNames.length !== required.length) return false;
    const propertyNames = Object.keys(properties);
    if (propertyNames.length !== requiredNames.length) return false;
    const requiredSet = new Set(requiredNames);
    if (propertyNames.some((name) => !requiredSet.has(name))) return false;
    return propertyNames.every((name) => isSupportedSchemaNode(properties[name]!, depth + 1));
  }
  if (schema.type === "array") {
    const items = schema.items;
    if (items === undefined) return false;
    return isSupportedSchemaNode(items, depth + 1);
  }
  // Scalar nodes must not carry structural keywords; the allowlist already
  // limits them, but `properties` on a string would be a silent no-op.
  return schema.properties === undefined && schema.required === undefined && schema.items === undefined;
}

function findMismatchAt(
  schema: JsonObject,
  value: JsonValue,
  path: string,
  depth: number,
): JsonSchemaMismatch | null {
  if (depth > maxDepth) return { path: clip(path) };
  if (schema.const !== undefined && !isDeepStrictEqual(schema.const, value)) {
    return { path: clip(path) };
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => isDeepStrictEqual(entry, value))) {
    return { path: clip(path) };
  }
  switch (schema.type) {
    case "object": {
      if (!isPlainObject(value)) return { path: clip(path) };
      const properties = schema.properties as JsonObject;
      for (const name of Object.keys(properties)) {
        const child = value[name];
        if (child === undefined) return { path: clip(`${path}.${name}`) };
        const mismatch = findMismatchAt(properties[name] as JsonObject, child, `${path}.${name}`, depth + 1);
        if (mismatch !== null) return mismatch;
      }
      for (const name of Object.keys(value)) {
        if (!(name in properties)) return { path: clip(`${path}.${name}`) };
      }
      return null;
    }
    case "array": {
      if (!Array.isArray(value)) return { path: clip(path) };
      const items = schema.items as JsonObject;
      for (const [index, child] of value.entries()) {
        const mismatch = findMismatchAt(items, child, `${path}[${index}]`, depth + 1);
        if (mismatch !== null) return mismatch;
      }
      return null;
    }
    case "string":
      return typeof value === "string" ? null : { path: clip(path) };
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : { path: clip(path) };
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value) ? null : { path: clip(path) };
    case "boolean":
      return typeof value === "boolean" ? null : { path: clip(path) };
    case "null":
      return value === null ? null : { path: clip(path) };
    default:
      return { path: clip(path) };
  }
}

function clip(path: string): string {
  return path.length <= maxPathLength ? path : `${path.slice(0, maxPathLength)}…`;
}

function isPlainObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
