import { createHash } from "node:crypto";

import { cloneJsonValue, type JsonValue } from "./json-value.js";
import type { SamplingStepId, ThreadId, ToolCallId, TurnId } from "./model.js";

export type CanonicalIntentHash = `sha256:${string}`;

export interface CanonicalIntentBackendV1 {
  readonly kind: string;
  readonly revision: string;
}

export interface CanonicalIntentToolV1 {
  readonly name: string;
  readonly revision: string;
}

export interface CanonicalIntentEnvironmentV1 {
  readonly cwd: string;
  readonly workspaceRoots: readonly string[];
  readonly platform: NodeJS.Platform | string;
}

export interface CanonicalIntentSnapshotV1 {
  readonly toolCatalogRevision: string;
  readonly visibleSpecsHash: string;
}

export interface CanonicalIntentCallV1 {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly stepId: SamplingStepId;
  readonly callId: ToolCallId;
  readonly callIndex: number;
}

export interface CanonicalIntentV1 {
  readonly intentSchemaVersion: 1;
  readonly call: CanonicalIntentCallV1;
  readonly tool: CanonicalIntentToolV1;
  readonly argumentsHash: string;
  readonly arguments: JsonValue;
  readonly preconditions: JsonValue | null;
  readonly snapshot: CanonicalIntentSnapshotV1;
  readonly environment: CanonicalIntentEnvironmentV1;
  readonly policyRevision: string;
  readonly backend: CanonicalIntentBackendV1;
}

export interface CreateToolCallIntentV1Input {
  readonly call: CanonicalIntentCallV1;
  readonly tool: CanonicalIntentToolV1;
  readonly argumentsHash: string;
  readonly arguments: JsonValue;
  readonly preconditions?: JsonValue | null;
  readonly snapshot: CanonicalIntentSnapshotV1;
  readonly environment: CanonicalIntentEnvironmentV1;
  readonly policyRevision: string;
  readonly backend?: CanonicalIntentBackendV1;
}

export function createToolCallIntentV1(input: CreateToolCallIntentV1Input): CanonicalIntentV1 {
  assertNonEmpty(input.tool.name, "tool.name");
  assertNonEmpty(input.tool.revision, "tool.revision");
  assertNonEmpty(input.argumentsHash, "argumentsHash");
  assertNonEmpty(input.snapshot.toolCatalogRevision, "snapshot.toolCatalogRevision");
  assertNonEmpty(input.snapshot.visibleSpecsHash, "snapshot.visibleSpecsHash");
  assertNonEmpty(input.environment.cwd, "environment.cwd");
  assertNonEmpty(input.policyRevision, "policyRevision");
  assertNonNegativeSafeInteger(input.call.callIndex, "call.callIndex");
  for (const [index, root] of input.environment.workspaceRoots.entries()) {
    assertNonEmpty(root, `environment.workspaceRoots[${index}]`);
  }
  const backend = input.backend ?? { kind: "none", revision: "none" };
  assertNonEmpty(backend.kind, "backend.kind");
  assertNonEmpty(backend.revision, "backend.revision");
  const preconditions = input.preconditions ?? null;
  assertCanonicalJsonValue(input.arguments);
  assertCanonicalJsonValue(preconditions);
  return deepFreeze({
    intentSchemaVersion: 1,
    call: { ...input.call },
    tool: { ...input.tool },
    argumentsHash: input.argumentsHash,
    arguments: structuredClone(input.arguments) as JsonValue,
    preconditions: preconditions === null ? null : structuredClone(preconditions) as JsonValue,
    snapshot: { ...input.snapshot },
    environment: {
      cwd: input.environment.cwd,
      workspaceRoots: [...input.environment.workspaceRoots],
      platform: input.environment.platform,
    },
    policyRevision: input.policyRevision,
    backend: { ...backend },
  });
}

export interface CanonicalIntentV2 extends Omit<CanonicalIntentV1, "intentSchemaVersion"> {
  readonly intentSchemaVersion: 2;
  readonly metadataLoss: readonly string[];
}

export type CanonicalIntent = CanonicalIntentV1 | CanonicalIntentV2;

const intentLimits = {
  maxDepth: 32,
  maxArrayItems: 4_096,
  maxObjectEntries: 4_096,
  maxStringBytes: 128 * 1024,
  maxNodes: 32_768,
  maxTotalBytes: 512 * 1024,
};

export function createToolCallIntentV2(
  input: CreateToolCallIntentV1Input & { readonly metadataLoss?: readonly string[] },
): CanonicalIntentV2 {
  const owned = cloneJsonValue(input, intentLimits) as unknown as typeof input;
  const legacy = createToolCallIntentV1(owned);
  for (const [key, value] of Object.entries(owned.call)) {
    if (key !== "callIndex" && (typeof value !== "string" || value.length === 0)) {
      throw new TypeError(`call.${key} must be a non-empty string`);
    }
  }
  assertNonEmpty(owned.environment.platform, "environment.platform");
  const metadataLoss = [...(owned.metadataLoss ?? [])];
  if (metadataLoss.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new TypeError("metadataLoss must contain non-empty strings");
  }
  const intent: CanonicalIntentV2 = { ...legacy, intentSchemaVersion: 2, metadataLoss };
  canonicalizeJsonV2(intent as unknown as JsonValue);
  return deepFreeze(intent);
}

export function canonicalIntentBytes(intent: CanonicalIntent): Uint8Array {
  if (intent.intentSchemaVersion === 1) {
    // Historical hashes retain the original v1 normalization and ordering rules.
    assertCanonicalJsonValue(intent as unknown as JsonValue);
    return Buffer.from(canonicalizeJson(intent as unknown as JsonValue), "utf8");
  }
  if (intent.intentSchemaVersion !== 2) {
    throw new TypeError("Unsupported canonical intent schema version");
  }
  const owned = cloneJsonValue(intent, intentLimits);
  return Buffer.from(canonicalizeJsonV2(owned), "utf8");
}

function canonicalizeJsonV2(value: JsonValue): string {
  if (typeof value === "string") {
    assertWellFormedUnicode(value);
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical intent cannot encode non-finite numbers");
    return Object.is(value, -0) ? "-0" : JSON.stringify(value);
  }
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeJsonV2).join(",")}]`;
  const entries = Object.entries(value);
  for (const [key] of entries) assertWellFormedUnicode(key);
  entries.sort(([left], [right]) => Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")));
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalizeJsonV2(child)}`).join(",")}}`;
}

function assertWellFormedUnicode(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new TypeError("Canonical intent contains an unpaired Unicode surrogate");
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError("Canonical intent contains an unpaired Unicode surrogate");
    }
  }
}

export function hashCanonicalIntent(intent: CanonicalIntent): CanonicalIntentHash {
  return `sha256:${createHash("sha256").update(canonicalIntentBytes(intent)).digest("hex")}`;
}

function canonicalizeJson(value: JsonValue): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string") {
    return JSON.stringify(value.normalize("NFC"));
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Canonical intent cannot encode non-finite numbers");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeJson).join(",")}]`;
  }
  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, child]) => `${JSON.stringify(key.normalize("NFC"))}:${canonicalizeJson(child)}`).join(",")}}`;
}

function assertCanonicalJsonValue(value: unknown): asserts value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Canonical intent cannot include non-finite numbers");
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertCanonicalJsonValue(item);
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      if (key.length === 0) {
        throw new TypeError("Canonical intent object keys must not be empty");
      }
      assertCanonicalJsonValue(child);
    }
    return;
  }
  throw new TypeError("Canonical intent must be JSON serializable");
}

function assertNonEmpty(value: string, label: string): void {
  if (value.length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
}

function assertNonNegativeSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer`);
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  Object.freeze(value);
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return value;
}
