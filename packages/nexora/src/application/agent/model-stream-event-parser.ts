import { types } from "node:util";

import type { JsonValue, JsonValueLimits } from "../../domain/json-value.js";
import { cloneJsonValue, deepFreeze } from "../../domain/json-value.js";
import type {
  ModelProviderFailure,
  ModelRequest,
  ModelStreamEvent,
  ModelUsage,
} from "../../ports/model-provider.js";
import { boundedJsonBytes, rawUtf8BytesExceed } from "./json-byte-counter.js";

export class ParsedEventError extends Error {
  readonly kind: "output_validation" | "protocol";
  readonly code: string;

  constructor(kind: "output_validation" | "protocol", code: string) {
    super(code);
    this.kind = kind;
    this.code = code;
  }
}

const textEncoder = new TextEncoder();
const maxNeutralEventFields = 7;
const maxFailureMetadataBytes = 128;
const stableMetadataPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const serviceTierPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

export function parseAndOwnEvent(value: unknown, request: ModelRequest): ModelStreamEvent {
  const event = strictObject(value);
  const type = requiredString(event, "type", false);
  switch (type) {
    case "response.started":
      exactKeys(event, ["type", "responseId", "requestId"]);
      return deepFreeze({
        type,
        responseId: requiredString(event, "responseId"),
        requestId: nullableStableMetadata(event, "requestId"),
      });
    case "output_text.delta":
    case "reasoning_summary.delta":
      exactKeys(event, ["type", "providerItemId", "delta"]);
      return deepFreeze({
        type,
        providerItemId: requiredString(event, "providerItemId"),
        delta: requiredString(event, "delta", false),
      });
    case "output_text.done":
    case "reasoning_summary.done":
      exactKeys(event, ["type", "providerItemId", "text"]);
      return deepFreeze({
        type,
        providerItemId: requiredString(event, "providerItemId"),
        text: requiredString(event, "text", false),
      });
    case "tool_call.started":
      exactKeys(event, ["type", "providerItemId", "providerCallId", "providerOutputIndex", "name"]);
      return deepFreeze({
        type,
        providerItemId: requiredString(event, "providerItemId"),
        providerCallId: requiredString(event, "providerCallId"),
        providerOutputIndex: nonNegativeSafeInteger(event, "providerOutputIndex"),
        name: requiredString(event, "name"),
      });
    case "tool_call.arguments_delta":
      exactKeys(event, ["type", "providerItemId", "delta"]);
      return deepFreeze({
        type,
        providerItemId: requiredString(event, "providerItemId"),
        delta: requiredString(event, "delta", false),
      });
    case "tool_call.done":
      exactKeys(event, [
        "type",
        "providerItemId",
        "providerCallId",
        "providerOutputIndex",
        "name",
        "argumentsJson",
      ]);
      return deepFreeze({
        type,
        providerItemId: requiredString(event, "providerItemId"),
        providerCallId: requiredString(event, "providerCallId"),
        providerOutputIndex: nonNegativeSafeInteger(event, "providerOutputIndex"),
        name: requiredString(event, "name"),
        argumentsJson: requiredString(event, "argumentsJson", false),
      });
    case "provider_opaque_state": {
      exactKeys(event, [
        "type",
        "providerItemId",
        "provider",
        "compatibilityKey",
        "payloadVersion",
        "payload",
      ]);
      const providerItemId = requiredString(event, "providerItemId");
      const provider = requiredString(event, "provider");
      const compatibilityKey = requiredString(event, "compatibilityKey");
      const payloadVersion = positiveSafeInteger(event, "payloadVersion");
      let payload: JsonValue;
      try {
        assertJsonDataShape(
          event.payload,
          request.limits.outputJson,
          new WeakSet<object>(),
          0,
          { nodes: 0 },
        );
        boundedJsonBytes(
          event.payload,
          request.limits.outputJson.maxTotalBytes,
          () => new ParsedEventError("output_validation", "invalid_opaque_state_payload"),
        );
        payload = cloneJsonValue(event.payload, request.limits.outputJson);
      } catch {
        throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
      }
      return deepFreeze({
        type,
        providerItemId,
        provider,
        compatibilityKey,
        payloadVersion,
        payload,
      });
    }
    case "usage":
      exactKeys(event, ["type", "usage", "serviceTier"]);
      return deepFreeze({
        type,
        usage: parseUsage(event.usage),
        serviceTier: nullableServiceTier(event, "serviceTier"),
      });
    case "response.completed":
      exactKeys(event, ["type", "responseId"]);
      return deepFreeze({ type, responseId: requiredString(event, "responseId") });
    case "response.failed":
      exactKeys(event, ["type", "responseId", "failure"]);
      return deepFreeze({
        type,
        responseId: nullableString(event, "responseId"),
        failure: parseFailure(event.failure),
      });
    default:
      throw new ParsedEventError("protocol", "unknown_event");
  }
}

function parseUsage(value: unknown): ModelUsage {
  try {
    const usage = strictObject(value);
    exactKeys(usage, [
      "inputTokens",
      "outputTokens",
      "totalTokens",
      "cachedInputTokens",
      "reasoningOutputTokens",
    ]);
    const inputTokens = nonNegativeSafeInteger(usage, "inputTokens");
    const outputTokens = nonNegativeSafeInteger(usage, "outputTokens");
    const totalTokens = nonNegativeSafeInteger(usage, "totalTokens");
    const cachedInputTokens = nullableNonNegativeSafeInteger(usage, "cachedInputTokens");
    const reasoningOutputTokens = nullableNonNegativeSafeInteger(usage, "reasoningOutputTokens");
    if (cachedInputTokens !== null && cachedInputTokens > inputTokens) {
      throw new ParsedEventError("output_validation", "invalid_usage");
    }
    if (reasoningOutputTokens !== null && reasoningOutputTokens > outputTokens) {
      throw new ParsedEventError("output_validation", "invalid_usage");
    }
    if (
      !Number.isSafeInteger(inputTokens + outputTokens) ||
      totalTokens !== inputTokens + outputTokens
    ) {
      throw new ParsedEventError("output_validation", "invalid_usage");
    }
    return { inputTokens, outputTokens, totalTokens, cachedInputTokens, reasoningOutputTokens };
  } catch {
    throw new ParsedEventError("output_validation", "invalid_usage");
  }
}

export function parseFailure(value: unknown): ModelProviderFailure {
  const failure = strictObject(value);
  const kind = requiredString(failure, "kind", false);
  switch (kind) {
    case "aborted":
      exactKeys(failure, ["kind"]);
      return { kind };
    case "timeout":
      exactKeys(failure, ["kind", "requestId"]);
      return { kind, requestId: nullableStableMetadata(failure, "requestId") };
    case "transport":
      exactKeys(failure, ["kind", "retryable"]);
      return { kind, retryable: requiredBoolean(failure, "retryable") };
    case "http":
      // `providerCode` and `retryAfterMs` are optional so a transport can carry
      // what the wire actually reported without every producer inventing values.
      allowedKeys(
        failure,
        ["kind", "status", "retryable", "requestId"],
        ["providerCode", "retryAfterMs"],
      );
      return {
        kind,
        status: positiveSafeInteger(failure, "status"),
        retryable: requiredBoolean(failure, "retryable"),
        requestId: nullableStableMetadata(failure, "requestId"),
        ...(failure.providerCode === undefined
          ? {}
          : { providerCode: nullableStableMetadata(failure, "providerCode") }),
        ...(failure.retryAfterMs === undefined
          ? {}
          : { retryAfterMs: nonNegativeSafeInteger(failure, "retryAfterMs") }),
      };
    case "stream_failed":
      exactKeys(failure, ["kind", "providerCode", "requestId"]);
      return {
        kind,
        providerCode: nullableStableMetadata(failure, "providerCode"),
        requestId: nullableStableMetadata(failure, "requestId"),
      };
    case "incomplete":
      exactKeys(failure, ["kind", "reason", "requestId"]);
      return {
        kind,
        reason: nullableStableMetadata(failure, "reason"),
        requestId: nullableStableMetadata(failure, "requestId"),
      };
    case "unexpected_eof":
      exactKeys(failure, ["kind", "emittedItems", "requestId"]);
      return {
        kind,
        emittedItems: requiredBoolean(failure, "emittedItems"),
        requestId: nullableStableMetadata(failure, "requestId"),
      };
    case "protocol":
    case "output_validation":
      exactKeys(failure, ["kind", "code", "requestId"]);
      return {
        kind,
        code: stableMetadata(failure, "code"),
        requestId: nullableStableMetadata(failure, "requestId"),
      };
    default:
      throw new ParsedEventError("protocol", "invalid_event");
  }
}

function strictObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  if (types.isProxy(value) || Array.isArray(value)) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  const keys = Object.getOwnPropertyNames(value);
  if (keys.length > maxNeutralEventFields || Object.getOwnPropertySymbols(value).length > 0) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  const owned = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw new ParsedEventError("protocol", "invalid_event");
    }
    Object.defineProperty(owned, key, {
      value: descriptor.value,
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
  return owned;
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value);
  if (actual.length !== expected.length) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  const keys = new Set(actual);
  if (expected.some((key) => !keys.has(key))) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
}

function allowedKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): void {
  const actual = Object.keys(value);
  if (actual.length < required.length || actual.length > required.length + optional.length) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  const allowed = new Set([...required, ...optional]);
  if (actual.some((key) => !allowed.has(key))) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  const present = new Set(actual);
  if (required.some((key) => !present.has(key))) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
}

function requiredString(
  value: Record<string, unknown>,
  key: string,
  nonEmpty = true,
): string {
  const field = value[key];
  if (typeof field !== "string" || (nonEmpty && field.length === 0)) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  return field;
}

function nullableString(
  value: Record<string, unknown>,
  key: string,
  nonEmpty = true,
): string | null {
  return value[key] === null ? null : requiredString(value, key, nonEmpty);
}

function stableMetadata(value: Record<string, unknown>, key: string): string {
  const field = requiredString(value, key);
  if (
    field.length > maxFailureMetadataBytes ||
    textEncoder.encode(field).byteLength > maxFailureMetadataBytes ||
    !stableMetadataPattern.test(field)
  ) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  return field;
}

function nullableStableMetadata(value: Record<string, unknown>, key: string): string | null {
  return value[key] === null ? null : stableMetadata(value, key);
}

/**
 * Service tiers are provider-owned tokens (`default`, `flex`, `priority`, ...).
 * Unknown values are accepted because new tiers appear without a protocol
 * change; only malformed ones are rejected.
 */
function nullableServiceTier(value: Record<string, unknown>, key: string): string | null {
  const field = value[key];
  if (field === null) return null;
  if (typeof field !== "string" || !serviceTierPattern.test(field)) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  return field;
}

function requiredBoolean(value: Record<string, unknown>, key: string): boolean {
  const field = value[key];
  if (typeof field !== "boolean") {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  return field;
}

function nonNegativeSafeInteger(value: Record<string, unknown>, key: string): number {
  const field = value[key];
  if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  return field;
}

function nullableNonNegativeSafeInteger(
  value: Record<string, unknown>,
  key: string,
): number | null {
  return value[key] === null ? null : nonNegativeSafeInteger(value, key);
}

function positiveSafeInteger(value: Record<string, unknown>, key: string): number {
  const field = nonNegativeSafeInteger(value, key);
  if (field === 0) {
    throw new ParsedEventError("protocol", "invalid_event");
  }
  return field;
}

function assertJsonDataShape(
  value: unknown,
  limits: JsonValueLimits,
  ancestors: WeakSet<object>,
  depth: number,
  budget: { nodes: number },
): void {
  budget.nodes += 1;
  if (budget.nodes > limits.maxNodes || depth > limits.maxDepth) {
    throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
  }
  if (value === null || typeof value === "boolean") {
    return;
  }
  if (typeof value === "string") {
    if (rawUtf8BytesExceed(value, limits.maxStringBytes)) {
      throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
    }
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
    }
    return;
  }
  if (typeof value !== "object" || types.isProxy(value) || ancestors.has(value)) {
    throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
  }
  ancestors.add(value);
  try {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
    }
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
      }
      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
      if (!lengthDescriptor || !("value" in lengthDescriptor)) {
        throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
      }
      const length = lengthDescriptor.value as number;
      if (length > limits.maxArrayItems) {
        throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
      }
      const keys = Object.getOwnPropertyNames(value);
      if (keys.length !== length + 1) {
        throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
      }
      for (let index = 0; index < length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor?.enumerable || !("value" in descriptor)) {
          throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
        }
        assertJsonDataShape(descriptor.value, limits, ancestors, depth + 1, budget);
      }
      return;
    }
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
    }
    const keys = Object.getOwnPropertyNames(value);
    if (keys.length > limits.maxObjectEntries) {
      throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
    }
    for (const key of keys) {
      if (rawUtf8BytesExceed(key, limits.maxStringBytes)) {
        throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !("value" in descriptor)) {
        throw new ParsedEventError("output_validation", "invalid_opaque_state_payload");
      }
      assertJsonDataShape(descriptor.value, limits, ancestors, depth + 1, budget);
    }
  } finally {
    ancestors.delete(value);
  }
}
