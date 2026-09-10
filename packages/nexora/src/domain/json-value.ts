export type JsonPrimitive = boolean | number | string | null;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export interface JsonValueLimits {
  readonly maxDepth: number;
  readonly maxArrayItems: number;
  readonly maxObjectEntries: number;
  readonly maxStringBytes: number;
  readonly maxNodes: number;
  readonly maxTotalBytes: number;
}

interface JsonCloneBudget {
  nodes: number;
  bytes: number;
}

const textEncoder = new TextEncoder();

export function cloneJsonValue(value: unknown, limits: JsonValueLimits): JsonValue {
  assertPositiveLimit(limits.maxDepth, "maxDepth");
  assertPositiveLimit(limits.maxArrayItems, "maxArrayItems");
  assertPositiveLimit(limits.maxObjectEntries, "maxObjectEntries");
  assertPositiveLimit(limits.maxStringBytes, "maxStringBytes");
  assertPositiveLimit(limits.maxNodes, "maxNodes");
  assertPositiveLimit(limits.maxTotalBytes, "maxTotalBytes");
  return cloneJsonValueAt(
    value,
    limits,
    0,
    "$",
    new WeakSet<object>(),
    { nodes: 0, bytes: 0 },
  );
}

export function deepFreeze<T>(value: T): T {
  return deepFreezeWithSeen(value, new WeakSet<object>());
}

function cloneJsonValueAt(
  value: unknown,
  limits: JsonValueLimits,
  depth: number,
  path: string,
  ancestors: WeakSet<object>,
  budget: JsonCloneBudget,
): JsonValue {
  consumeNode(budget, limits, path);
  if (depth > limits.maxDepth) {
    throw new RangeError(`${path} exceeds JSON maximum depth ${limits.maxDepth}`);
  }
  if (value === null || typeof value === "boolean") {
    consumeBytes(budget, limits, serializedPrimitiveBytes(value), path);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${path} must contain only finite JSON numbers`);
    }
    consumeBytes(budget, limits, serializedPrimitiveBytes(value), path);
    return value;
  }
  if (typeof value === "string") {
    const stringBytes = textEncoder.encode(value).byteLength;
    if (stringBytes > limits.maxStringBytes) {
      throw new RangeError(`${path} exceeds JSON string byte limit ${limits.maxStringBytes}`);
    }
    consumeBytes(budget, limits, serializedPrimitiveBytes(value), path);
    return value;
  }
  if (typeof value !== "object") {
    throw new TypeError(`${path} is not a JSON value`);
  }
  if (ancestors.has(value)) {
    throw new TypeError(`${path} contains a circular reference`);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > limits.maxArrayItems) {
        throw new RangeError(`${path} exceeds JSON array item limit ${limits.maxArrayItems}`);
      }
      consumeBytes(budget, limits, 2 + Math.max(0, value.length - 1), path);
      return Array.from({ length: value.length }, (_, index) => {
        if (!(index in value)) {
          throw new TypeError(`${path}[${index}] must not be a sparse array slot`);
        }
        return cloneJsonValueAt(
          value[index],
          limits,
          depth + 1,
          `${path}[${index}]`,
          ancestors,
          budget,
        );
      });
    }
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${path} must contain only plain JSON objects`);
    }
    const entries = Object.entries(value);
    if (entries.length > limits.maxObjectEntries) {
      throw new RangeError(`${path} exceeds JSON object entry limit ${limits.maxObjectEntries}`);
    }
    consumeBytes(budget, limits, 2 + Math.max(0, entries.length - 1), path);
    return Object.fromEntries(
      entries.map(([key, child]) => {
        const keyPath = `${path}.${key}`;
        if (textEncoder.encode(key).byteLength > limits.maxStringBytes) {
          throw new RangeError(`${keyPath} exceeds JSON string byte limit ${limits.maxStringBytes}`);
        }
        consumeBytes(budget, limits, serializedPrimitiveBytes(key) + 1, keyPath);
        return [
          key,
          cloneJsonValueAt(child, limits, depth + 1, `${path}.${key}`, ancestors, budget),
        ];
      }),
    );
  } finally {
    ancestors.delete(value);
  }
}

function deepFreezeWithSeen<T>(value: T, seen: WeakSet<object>): T {
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return value;
  }
  seen.add(value);
  for (const child of Object.values(value)) {
    deepFreezeWithSeen(child, seen);
  }
  return Object.freeze(value);
}

function consumeNode(budget: JsonCloneBudget, limits: JsonValueLimits, path: string): void {
  budget.nodes += 1;
  if (budget.nodes > limits.maxNodes) {
    throw new RangeError(`${path} exceeds JSON node limit ${limits.maxNodes}`);
  }
}

function consumeBytes(
  budget: JsonCloneBudget,
  limits: JsonValueLimits,
  bytes: number,
  path: string,
): void {
  budget.bytes += bytes;
  if (budget.bytes > limits.maxTotalBytes) {
    throw new RangeError(`${path} exceeds JSON total byte limit ${limits.maxTotalBytes}`);
  }
}

function serializedPrimitiveBytes(value: JsonPrimitive): number {
  return textEncoder.encode(JSON.stringify(value)).byteLength;
}

function assertPositiveLimit(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}
