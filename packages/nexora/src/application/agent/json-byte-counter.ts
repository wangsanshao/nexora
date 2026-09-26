export class Utf8Accumulator {
  bytes = 0;
  #pendingHighSurrogate = false;

  append(value: string): number {
    let added = 0;
    let index = 0;
    if (this.#pendingHighSurrogate) {
      if (value.length === 0) {
        return 0;
      }
      if (isLowSurrogate(value.charCodeAt(0))) {
        added += 1;
        index = 1;
      }
      this.#pendingHighSurrogate = false;
    }
    while (index < value.length) {
      const code = value.charCodeAt(index);
      if (isHighSurrogate(code)) {
        if (index + 1 === value.length) {
          added += 3;
          this.#pendingHighSurrogate = true;
          index += 1;
        } else if (isLowSurrogate(value.charCodeAt(index + 1))) {
          added += 4;
          index += 2;
        } else {
          added += 3;
          index += 1;
        }
      } else if (isLowSurrogate(code)) {
        added += 3;
        index += 1;
      } else if (code <= 0x7f) {
        added += 1;
        index += 1;
      } else if (code <= 0x7ff) {
        added += 2;
        index += 1;
      } else {
        added += 3;
        index += 1;
      }
    }
    this.bytes += added;
    return added;
  }

  finish(): number {
    this.#pendingHighSurrogate = false;
    return 0;
  }
}

export function rawUtf8BytesExceed(value: string, maxBytes: number): boolean {
  if (value.length > maxBytes) {
    return true;
  }
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (isHighSurrogate(code)) {
      if (index + 1 < value.length && isLowSurrogate(value.charCodeAt(index + 1))) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else if (isLowSurrogate(code)) {
      bytes += 3;
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) {
      return true;
    }
  }
  return false;
}

function isHighSurrogate(value: number): boolean {
  return value >= 0xd800 && value <= 0xdbff;
}

function isLowSurrogate(value: number): boolean {
  return value >= 0xdc00 && value <= 0xdfff;
}

interface JsonByteBudget {
  bytes: number;
  readonly maxBytes: number;
  readonly exceeded: () => Error;
}

export function boundedJsonBytes(value: unknown, maxBytes: number, exceeded: () => Error): number {
  const budget: JsonByteBudget = { bytes: 0, maxBytes, exceeded };
  countJsonUtf8Bytes(value, budget);
  return budget.bytes;
}

function countJsonUtf8Bytes(value: unknown, budget: JsonByteBudget): void {
  if (value === null) {
    consumeEventBytes(budget, 4);
    return;
  }
  switch (typeof value) {
    case "string":
      countJsonStringUtf8Bytes(value, budget);
      return;
    case "number":
      consumeEventBytes(budget, String(value).length);
      return;
    case "boolean":
      consumeEventBytes(budget, value ? 4 : 5);
      return;
    case "object":
      if (Array.isArray(value)) {
        consumeEventBytes(budget, 1);
        for (const [index, child] of value.entries()) {
          if (index > 0) {
            consumeEventBytes(budget, 1);
          }
          countJsonUtf8Bytes(child, budget);
        }
        consumeEventBytes(budget, 1);
        return;
      }
      consumeEventBytes(budget, 1);
      for (const [index, key] of Object.keys(value).entries()) {
        if (index > 0) {
          consumeEventBytes(budget, 1);
        }
        countJsonStringUtf8Bytes(key, budget);
        consumeEventBytes(budget, 1);
        countJsonUtf8Bytes((value as Record<string, unknown>)[key], budget);
      }
      consumeEventBytes(budget, 1);
      return;
    default:
      throw budget.exceeded();
  }
}

function countJsonStringUtf8Bytes(value: string, budget: JsonByteBudget): void {
  consumeEventBytes(budget, 1);
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      consumeEventBytes(budget, 2);
    } else if (code <= 0x1f) {
      consumeEventBytes(budget, 6);
    } else if (isHighSurrogate(code)) {
      if (index + 1 < value.length && isLowSurrogate(value.charCodeAt(index + 1))) {
        consumeEventBytes(budget, 4);
        index += 1;
      } else {
        consumeEventBytes(budget, 6);
      }
    } else if (isLowSurrogate(code)) {
      consumeEventBytes(budget, 6);
    } else if (code <= 0x7f) {
      consumeEventBytes(budget, 1);
    } else if (code <= 0x7ff) {
      consumeEventBytes(budget, 2);
    } else {
      consumeEventBytes(budget, 3);
    }
  }
  consumeEventBytes(budget, 1);
}

function consumeEventBytes(budget: JsonByteBudget, bytes: number): void {
  if (bytes > budget.maxBytes - budget.bytes) {
    throw budget.exceeded();
  }
  budget.bytes += bytes;
}
