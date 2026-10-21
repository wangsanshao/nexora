import { createHash } from "node:crypto";

import type { JsonValue } from "./json-value.js";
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

export function canonicalIntentBytes(intent: CanonicalIntentV1): Uint8Array {
  assertCanonicalJsonValue(intent as unknown as JsonValue);
  return Buffer.from(canonicalizeJson(intent as unknown as JsonValue), "utf8");
}

export function hashCanonicalIntent(intent: CanonicalIntentV1): CanonicalIntentHash {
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
