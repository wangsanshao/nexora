import { createHash } from "node:crypto";

import type { JsonValue } from "./json-value.js";

export type Sha256Hash = `sha256:${string}`;

const textEncoder = new TextEncoder();

export function canonicalJsonBytes(value: JsonValue): Uint8Array {
  return textEncoder.encode(canonicalJson(value));
}

export function hashCanonicalJson(value: JsonValue): Sha256Hash {
  return sha256Hex(canonicalJsonBytes(value));
}

export function hashText(value: string): Sha256Hash {
  return sha256Hex(textEncoder.encode(value.normalize("NFC")));
}

export function assertHashMatchesCanonicalJson(actual: string, value: JsonValue, label: string): void {
  const expected = hashCanonicalJson(value);
  if (actual !== expected) {
    throw new TypeError(`${label} must match canonical content hash`);
  }
}

export function assertHashMatchesText(actual: string, value: string, label: string): void {
  const expected = hashText(value);
  if (actual !== expected) {
    throw new TypeError(`${label} must match content hash`);
  }
}

function sha256Hex(bytes: Uint8Array): Sha256Hash {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function canonicalJson(value: JsonValue): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string") {
    return JSON.stringify(value.normalize("NFC"));
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("canonical JSON cannot encode non-finite numbers");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key.normalize("NFC"))}:${canonicalJson(item)}`)
    .join(",")}}`;
}
