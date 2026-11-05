/**
 * Minimal JSON Schema validator for the subset the protocol schemas use.
 *
 * This is test-only: the product keeps generating and printing schemas, but it
 * does not ship a validator. If a schema starts using another keyword, this
 * throws so the test cannot pass silently.
 */
export function validateSchema(schema: unknown, value: unknown): boolean {
  if (schema === true) return true;
  if (schema === false) return false;
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) throw new Error("invalid schema node");
  const node = schema as Record<string, unknown>;

  if (Array.isArray(node["oneOf"])) {
    const matches = (node["oneOf"] as unknown[]).filter((branch) => validateSchema(branch, value));
    return matches.length === 1;
  }
  if ("const" in node) return Object.is(value, node["const"]);
  if (Array.isArray(node["enum"])) return (node["enum"] as unknown[]).some((candidate) => Object.is(candidate, value));

  if (node["type"] !== undefined) {
    const type = node["type"];
    if (type === "object") {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    } else if (type === "array") {
      if (!Array.isArray(value)) return false;
    } else if (type === "string") {
      if (typeof value !== "string") return false;
    } else if (type === "integer") {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return false;
    } else if (type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) return false;
    } else if (type === "boolean") {
      if (typeof value !== "boolean") return false;
    } else if (type === "null") {
      if (value !== null) return false;
    } else {
      throw new Error(`unsupported type ${String(type)}`);
    }
  }

  if (typeof value === "string") {
    if (typeof node["minLength"] === "number" && value.length < node["minLength"]) return false;
    if (typeof node["maxLength"] === "number" && value.length > node["maxLength"]) return false;
    if (node["pattern"] !== undefined) {
      if (typeof node["pattern"] !== "string") throw new Error("invalid pattern");
      if (!new RegExp(node["pattern"]).test(value)) return false;
    }
  }
  if (typeof value === "number") {
    if (typeof node["minimum"] === "number" && value < node["minimum"]) return false;
    if (typeof node["maximum"] === "number" && value > node["maximum"]) return false;
  }
  if (Array.isArray(value) && node["items"] !== undefined) {
    if (!value.every((item) => validateSchema(node["items"], item))) return false;
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(node["required"])) {
      if (!(node["required"] as string[]).every((key) => Object.hasOwn(record, key))) return false;
    }
    const properties = (node["properties"] ?? {}) as Record<string, unknown>;
    for (const [key, child] of Object.entries(properties)) {
      if (Object.hasOwn(record, key) && !validateSchema(child, record[key])) return false;
    }
    if (node["additionalProperties"] === false) {
      for (const key of Object.keys(record)) {
        if (!Object.hasOwn(properties, key)) return false;
      }
    } else if (node["additionalProperties"] !== undefined) {
      throw new Error("unsupported additionalProperties form");
    }
  }
  return true;
}
