import type { JsonObject, JsonValue, JsonValueLimits } from "../domain/json-value.js";
import { cloneJsonValue, deepFreeze } from "../domain/json-value.js";
import { imageInputLimits, imageInputsFitBudget } from "../domain/image-input.js";
import {
  modelItemId,
  toolCallId,
  type ModelItemId,
  type ToolCallId,
} from "../domain/model.js";
import { isValidatedStepSnapshot } from "../domain/step-snapshot.js";
import type {
  ModelCapabilities,
  ValidatedStepSnapshot,
} from "../domain/step-snapshot.js";

export interface ResolvedModel {
  readonly provider: string;
  readonly model: string;
  readonly capabilities: ModelCapabilities;
  readonly opaqueStateCompatibilityKey: string | null;
}

export function parseResolvedModel(input: unknown): ResolvedModel {
  const object = asObject(input, "ResolvedModel");
  assertExactKeys(
    object,
    ["provider", "model", "capabilities", "opaqueStateCompatibilityKey"],
    "ResolvedModel",
  );
  const rawCapabilities = asObject(object.capabilities, "ResolvedModel.capabilities");
  assertExactKeys(
    rawCapabilities,
    ["toolCalls", "parallelToolCalls", "reasoningSummaries", "providerOpaqueState", "structuredOutput", "imageInput"],
    "ResolvedModel.capabilities",
  );
  const capabilities: ModelCapabilities = {
    imageInput: asBoolean(rawCapabilities.imageInput, "ResolvedModel.capabilities.imageInput"),
    toolCalls: asBoolean(rawCapabilities.toolCalls, "ResolvedModel.capabilities.toolCalls"),
    parallelToolCalls: asBoolean(
      rawCapabilities.parallelToolCalls,
      "ResolvedModel.capabilities.parallelToolCalls",
    ),
    reasoningSummaries: asBoolean(
      rawCapabilities.reasoningSummaries,
      "ResolvedModel.capabilities.reasoningSummaries",
    ),
    providerOpaqueState: asBoolean(
      rawCapabilities.providerOpaqueState,
      "ResolvedModel.capabilities.providerOpaqueState",
    ),
    structuredOutput: asBoolean(
      rawCapabilities.structuredOutput,
      "ResolvedModel.capabilities.structuredOutput",
    ),
  };
  if (capabilities.parallelToolCalls && !capabilities.toolCalls) {
    throw new TypeError("parallel tool calls require tool call capability");
  }
  const opaqueStateCompatibilityKey = asNullableString(
    object.opaqueStateCompatibilityKey,
    "ResolvedModel.opaqueStateCompatibilityKey",
  );
  if (capabilities.providerOpaqueState !== (opaqueStateCompatibilityKey !== null)) {
    throw new TypeError(
      "provider opaque state capability and compatibility key must be enabled together",
    );
  }
  return deepFreeze({
    provider: asNonEmptyString(object.provider, "ResolvedModel.provider"),
    model: asNonEmptyString(object.model, "ResolvedModel.model"),
    capabilities,
    opaqueStateCompatibilityKey,
  });
}

export interface ModelInputImage {
  readonly mediaType: "image/png" | "image/jpeg" | "image/webp";
  readonly width: number;
  readonly height: number;
  readonly detail: "low";
  readonly sizeBytes: number;
  readonly base64: string;
}

export type ModelInputItem =
  | { readonly type: "user_message"; readonly itemId: ModelItemId; readonly text: string; readonly images?: readonly ModelInputImage[] }
  | { readonly type: "assistant_message"; readonly itemId: ModelItemId; readonly text: string }
  | { readonly type: "reasoning_summary"; readonly itemId: ModelItemId; readonly text: string }
  | {
      readonly type: "tool_call";
      readonly itemId: ModelItemId;
      readonly callId: ToolCallId;
      readonly callIndex: number;
      readonly name: string;
      readonly argumentsJson: string;
    }
  | {
      readonly type: "tool_output";
      readonly itemId: ModelItemId;
      readonly callId: ToolCallId;
      readonly status: "cancelled" | "denied" | "error" | "ok" | "uncertain" | "unknown_tool";
      readonly output: JsonValue;
    }
  | {
      readonly type: "provider_opaque_state";
      readonly itemId: ModelItemId;
      readonly providerItemId: string;
      readonly provider: string;
      readonly compatibilityKey: string;
      readonly payloadVersion: number;
      readonly payload: JsonValue;
    };

export interface ModelUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedInputTokens: number | null;
  /** Subset of `outputTokens` spent on reasoning, when the provider reports it. */
  readonly reasoningOutputTokens: number | null;
}

export interface ModelRequestLimits {
  readonly maxInputItems: number;
  readonly maxInputBytes: number;
  readonly maxImages: number;
  readonly maxImageBytes: number;
  readonly maxTotalImageBytes: number;
  readonly maxEncodedImageBytes: number;
  readonly inputJson: JsonValueLimits;
  readonly outputJson: JsonValueLimits;
  readonly maxEvents: number;
  readonly maxEventBytes: number;
  readonly maxResponseBytes: number;
  readonly maxTextBytes: number;
  readonly maxReasoningSummaryBytes: number;
  readonly maxToolCalls: number;
  readonly maxToolArgumentsBytes: number;
  readonly maxOpaqueStateItems: number;
  readonly maxOpaqueStateBytes: number;
  readonly maxTotalOpaqueStateBytes: number;
}

export interface ModelRequest {
  readonly snapshot: ValidatedStepSnapshot;
  readonly input: readonly ModelInputItem[];
  readonly limits: ModelRequestLimits;
}

export type ModelProviderFailure =
  | { readonly kind: "aborted" }
  | { readonly kind: "timeout"; readonly requestId: string | null }
  | { readonly kind: "transport"; readonly retryable: boolean }
  | {
      readonly kind: "http";
      readonly status: number;
      readonly retryable: boolean;
      readonly requestId: string | null;
      /** Provider-specific error code when the transport can extract one. */
      readonly providerCode?: string | null;
      /** Server-requested delay before another attempt, already clamped. */
      readonly retryAfterMs?: number;
    }
  | {
      readonly kind: "stream_failed";
      readonly providerCode: string | null;
      readonly requestId: string | null;
    }
  | {
      readonly kind: "incomplete";
      readonly reason: string | null;
      readonly requestId: string | null;
    }
  | {
      readonly kind: "unexpected_eof";
      readonly emittedItems: boolean;
      readonly requestId: string | null;
    }
  | {
      readonly kind: "protocol";
      readonly code: string;
      readonly requestId: string | null;
    }
  | {
      readonly kind: "output_validation";
      readonly code: string;
      readonly requestId: string | null;
    };

const contextLimitPattern = /context[ _-]?(length|window)|maximum context|too many tokens|prompt is too long/i;

/**
 * Classifies a provider failure as a context-window rejection. Matching is
 * limited to stable provider codes/reasons, never free-form messages.
 */
export function classifyModelProviderFailure(failure: ModelProviderFailure): "context_limit" | "other" {
  switch (failure.kind) {
    case "http":
      return failure.status === 413 || (typeof failure.providerCode === "string" && contextLimitPattern.test(failure.providerCode))
        ? "context_limit"
        : "other";
    case "stream_failed":
      return typeof failure.providerCode === "string" && contextLimitPattern.test(failure.providerCode)
        ? "context_limit"
        : "other";
    case "protocol":
      return contextLimitPattern.test(failure.code) ? "context_limit" : "other";
    case "incomplete":
      return typeof failure.reason === "string" && contextLimitPattern.test(failure.reason)
        ? "context_limit"
        : "other";
    default:
      return "other";
  }
}

export class ModelProviderError extends Error {
  readonly failure: ModelProviderFailure;

  constructor(message: string, failure: ModelProviderFailure) {
    super(message);
    this.name = "ModelProviderError";
    this.failure = deepFreeze(structuredClone(failure) as ModelProviderFailure);
  }
}

export type ModelStreamEvent =
  | {
      readonly type: "response.started";
      readonly responseId: string;
      readonly requestId: string | null;
    }
  | {
      readonly type: "output_text.delta";
      readonly providerItemId: string;
      readonly delta: string;
    }
  | {
      readonly type: "output_text.done";
      readonly providerItemId: string;
      readonly text: string;
    }
  | {
      readonly type: "reasoning_summary.delta";
      readonly providerItemId: string;
      readonly delta: string;
    }
  | {
      readonly type: "reasoning_summary.done";
      readonly providerItemId: string;
      readonly text: string;
    }
  | {
      readonly type: "tool_call.started";
      readonly providerItemId: string;
      readonly providerCallId: string;
      readonly providerOutputIndex: number;
      readonly name: string;
    }
  | {
      readonly type: "tool_call.arguments_delta";
      readonly providerItemId: string;
      readonly delta: string;
    }
  | {
      readonly type: "tool_call.done";
      readonly providerItemId: string;
      readonly providerCallId: string;
      readonly providerOutputIndex: number;
      readonly name: string;
      readonly argumentsJson: string;
    }
  | {
      readonly type: "provider_opaque_state";
      readonly providerItemId: string;
      readonly provider: string;
      readonly compatibilityKey: string;
      readonly payloadVersion: number;
      readonly payload: JsonValue;
    }
  | {
      readonly type: "usage";
      readonly usage: ModelUsage;
      /** Provider billing tier for this response, when reported. */
      readonly serviceTier: string | null;
    }
  | { readonly type: "response.completed"; readonly responseId: string }
  | {
      readonly type: "response.failed";
      readonly responseId: string | null;
      readonly failure: ModelProviderFailure;
    };

export interface ModelProvider {
  readonly id: string;
  resolveModel(requested: string): Promise<ResolvedModel>;
  /**
   * Any abort listener an implementation attaches to `signal` must not throw, and teardown after
   * abort must be bounded and cooperative. Adapter contract tests must verify both guarantees.
   */
  sample(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent>;
  estimateTokens?(items: readonly ModelInputItem[]): Promise<number>;
}

const validatedRequests = new WeakSet<object>();

export function createModelRequest(input: unknown): ModelRequest {
  if (typeof input === "object" && input !== null && validatedRequests.has(input)) return input as ModelRequest;
  const root = asObject(input, "ModelRequest");
  assertExactKeys(root, ["snapshot", "input", "limits"], "ModelRequest");
  const snapshot = root.snapshot;
  if (!isValidatedStepSnapshot(snapshot)) {
    throw new TypeError("ModelRequest snapshot must be created by parseStepSnapshot");
  }
  const limits = parseRequestLimits(root.limits);
  const rawInput = asDenseArray(root.input, "ModelRequest.input");
  if (rawInput.length > limits.maxInputItems) {
    throw new RangeError(`ModelRequest input exceeds item limit ${limits.maxInputItems}`);
  }
  if (limits.maxInputBytes < 2 || limits.inputJson.maxNodes < 1) {
    throw new RangeError("ModelRequest input limits cannot encode an array");
  }
  const items: ModelInputItem[] = [];
  let inputBytes = 2;
  let inputNodes = 1;
  let opaqueStateItems = 0;
  let opaqueStateBytes = 0;
  const imageSizes: number[] = [];
  let encodedImageBytes = 0;
  for (const [index, rawItem] of rawInput.entries()) {
    const rawObject = asObject(rawItem, `ModelRequest.input[${index}]`);
    const images = rawObject.images === undefined ? undefined : parseModelInputImages(rawObject.images, limits);
    if (images) {
      if (rawObject.type !== "user_message" || snapshot.model.capabilities.imageInput !== true) {
        throw new TypeError("Image input requires user_message and imageInput capability");
      }
      imageSizes.push(...images.map((image) => image.sizeBytes));
      encodedImageBytes += images.reduce((total, image) => total + image.base64.length, 0);
      if (!imageInputsFitBudget(imageSizes, { ...limits, maxImageStringBytes: limits.inputJson.maxStringBytes })) {
        throw new RangeError("ModelRequest image input exceeds aggregate limits");
      }
    }
    const separatorBytes = index === 0 ? 0 : 1;
    const remainingBytes = limits.maxInputBytes - inputBytes - separatorBytes;
    const remainingNodes = limits.inputJson.maxNodes - inputNodes;
    if (remainingBytes <= 0) {
      throw new RangeError(`ModelRequest input exceeds byte limit ${limits.maxInputBytes}`);
    }
    if (remainingNodes <= 0) {
      throw new RangeError(`ModelRequest input exceeds node limit ${limits.inputJson.maxNodes}`);
    }
    const item = parseModelInputItem(rawItem, index, limits, {
      ...limits.inputJson,
      maxNodes: remainingNodes,
      maxTotalBytes: Math.min(limits.inputJson.maxTotalBytes, remainingBytes),
    }, images);
    const encodedBytes = images?.reduce((total, image) => total + image.base64.length, 0) ?? 0;
    inputBytes += separatorBytes + serializedBytes(item) - encodedBytes;
    if (inputBytes > limits.maxInputBytes || inputBytes + encodedImageBytes > limits.maxInputBytes + limits.maxEncodedImageBytes) {
      throw new RangeError(`ModelRequest input exceeds byte limit ${limits.maxInputBytes}`);
    }
    inputNodes += countJsonNodes(item);
    if (item.type === "provider_opaque_state") {
      opaqueStateItems += 1;
      opaqueStateBytes += serializedBytes(item);
      if (opaqueStateItems > limits.maxOpaqueStateItems) {
        throw new RangeError(
          `ModelRequest opaque state exceeds item limit ${limits.maxOpaqueStateItems}`,
        );
      }
      if (opaqueStateBytes > limits.maxTotalOpaqueStateBytes) {
        throw new RangeError(
          `ModelRequest opaque state exceeds total byte limit ${limits.maxTotalOpaqueStateBytes}`,
        );
      }
    }
    items.push(item);
  }
  const inputIds = items.map(({ itemId }) => itemId);
  const snapshotIds = snapshot.context.itemIds;
  if (
    inputIds.length !== snapshotIds.length ||
    inputIds.some((itemId, index) => itemId !== snapshotIds[index])
  ) {
    throw new TypeError("ModelRequest input must exactly match StepSnapshot context item IDs");
  }
  for (const item of items) {
    if (item.type !== "provider_opaque_state") {
      continue;
    }
    if (
      !snapshot.model.capabilities.providerOpaqueState ||
      item.provider !== snapshot.model.provider ||
      item.compatibilityKey !== snapshot.model.opaqueStateCompatibilityKey
    ) {
      throw new TypeError("Provider opaque state is incompatible with the StepSnapshot model");
    }
  }
  const request = deepFreeze({ snapshot, input: items, limits });
  validatedRequests.add(request);
  return request;
}

export function assertModelRequestLimits(limits: ModelRequestLimits): void {
  parseRequestLimits(limits);
}

function parseModelInputItem(
  value: unknown,
  index: number,
  limits: ModelRequestLimits,
  jsonLimits: JsonValueLimits,
  images?: readonly ModelInputImage[],
): ModelInputItem {
  const source = asObject(value, `ModelRequest.input[${index}]`);
  // Charge metadata to ordinary JSON budgets; encoded payload has its own bounded budget.
  const metadata = images ? { ...source, images: images.map((image) => ({ ...image, base64: "" })) } : value;
  const object = asObject(cloneJsonValue(metadata, jsonLimits), `ModelRequest.input[${index}]`);
  const type = asString(object.type, `ModelRequest.input[${index}].type`);
  const itemId = modelItemId(asNonEmptyString(object.itemId, `ModelRequest.input[${index}].itemId`));
  switch (type) {
    case "user_message":
      assertExactKeys(object, ["type", "itemId", "text", ...(images ? ["images"] : [])], `ModelRequest.input[${index}]`);
      return { type, itemId, text: asString(object.text, `ModelRequest.input[${index}].text`), ...(images ? { images } : {}) };
    case "assistant_message":
    case "reasoning_summary":
      assertExactKeys(object, ["type", "itemId", "text"], `ModelRequest.input[${index}]`);
      return { type, itemId, text: asString(object.text, `ModelRequest.input[${index}].text`) };
    case "tool_call": {
      assertExactKeys(
        object,
        ["type", "itemId", "callId", "callIndex", "name", "argumentsJson"],
        `ModelRequest.input[${index}]`,
      );
      const argumentsJson = asString(
        object.argumentsJson,
        `ModelRequest.input[${index}].argumentsJson`,
      );
      if (textEncoder.encode(argumentsJson).byteLength > limits.maxToolArgumentsBytes) {
        throw new RangeError(
          `ModelRequest.input[${index}] tool arguments exceed byte limit ${limits.maxToolArgumentsBytes}`,
        );
      }
      return {
        type,
        itemId,
        callId: toolCallId(
          asNonEmptyString(object.callId, `ModelRequest.input[${index}].callId`),
        ),
        callIndex: asNonNegativeSafeInteger(
          object.callIndex,
          `ModelRequest.input[${index}].callIndex`,
        ),
        name: asNonEmptyString(object.name, `ModelRequest.input[${index}].name`),
        argumentsJson,
      };
    }
    case "tool_output": {
      assertExactKeys(
        object,
        ["type", "itemId", "callId", "status", "output"],
        `ModelRequest.input[${index}]`,
      );
      const status = parseToolOutputStatus(
        object.status,
        `ModelRequest.input[${index}].status`,
      );
      return {
        type,
        itemId,
        callId: toolCallId(
          asNonEmptyString(object.callId, `ModelRequest.input[${index}].callId`),
        ),
        status,
        output: object.output!,
      };
    }
    case "provider_opaque_state": {
      assertExactKeys(
        object,
        [
          "type",
          "itemId",
          "providerItemId",
          "provider",
          "compatibilityKey",
          "payloadVersion",
          "payload",
        ],
        `ModelRequest.input[${index}]`,
      );
      const item: Extract<ModelInputItem, { type: "provider_opaque_state" }> = {
        type,
        itemId,
        providerItemId: asNonEmptyString(
          object.providerItemId,
          `ModelRequest.input[${index}].providerItemId`,
        ),
        provider: asNonEmptyString(object.provider, `ModelRequest.input[${index}].provider`),
        compatibilityKey: asNonEmptyString(
          object.compatibilityKey,
          `ModelRequest.input[${index}].compatibilityKey`,
        ),
        payloadVersion: asPositiveSafeInteger(
          object.payloadVersion,
          `ModelRequest.input[${index}].payloadVersion`,
        ),
        payload: object.payload!,
      };
      if (serializedBytes(item) > limits.maxOpaqueStateBytes) {
        throw new RangeError(
          `ModelRequest.input[${index}] opaque state exceeds byte limit ${limits.maxOpaqueStateBytes}`,
        );
      }
      return item;
    }
    default:
      throw new TypeError(`Unsupported ModelRequest input type: ${type}`);
  }
}

function parseModelInputImages(value: unknown, limits: ModelRequestLimits): readonly ModelInputImage[] {
  const raw = asDenseArray(value, "ModelRequest images");
  if (raw.length === 0 || raw.length > Math.min(limits.maxImages, imageInputLimits.maxImages)) {
    throw new RangeError("ModelRequest images exceed image count limit");
  }
  if (Object.getPrototypeOf(raw) !== Array.prototype || Reflect.ownKeys(raw).length !== raw.length + 1) {
    throw new TypeError("ModelRequest images must be a plain JSON array");
  }
  return Array.from({ length: raw.length }, (_, index) => {
    const entry = Object.getOwnPropertyDescriptor(raw, String(index));
    if (!entry || !("value" in entry) || !entry.enumerable) throw new TypeError("Invalid ModelRequest image entry");
    const source = asObject(entry.value, "ModelRequest image");
    const prototype = Object.getPrototypeOf(source) as object | null;
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError("ModelRequest image must be plain JSON");
    const names = ["mediaType", "width", "height", "detail", "sizeBytes", "base64"];
    assertExactKeys(source, names, "ModelRequest image");
    if (Reflect.ownKeys(source).length !== names.length) throw new TypeError("Invalid ModelRequest image fields");
    const image: Record<string, JsonValue> = {};
    for (const name of names) {
      const property = Object.getOwnPropertyDescriptor(source, name);
      if (!property || !("value" in property) || !property.enumerable) throw new TypeError("Invalid ModelRequest image field");
      image[name] = property.value as JsonValue;
    }
    const mediaType = image.mediaType;
    if (mediaType !== "image/png" && mediaType !== "image/jpeg" && mediaType !== "image/webp") {
      throw new TypeError("Unsupported ModelRequest image media type");
    }
    if (image.detail !== "low") throw new TypeError("ModelRequest image detail must be low");
    const width = asPositiveSafeInteger(image.width, "image.width");
    const height = asPositiveSafeInteger(image.height, "image.height");
    if (width > imageInputLimits.maxDimension || height > imageInputLimits.maxDimension || width * height > imageInputLimits.maxPixels) {
      throw new RangeError("ModelRequest image dimensions exceed limit");
    }
    const sizeBytes = asPositiveSafeInteger(image.sizeBytes, "image.sizeBytes");
    if (sizeBytes > Math.min(limits.maxImageBytes, imageInputLimits.maxImageBytes)) {
      throw new RangeError("ModelRequest image exceeds byte limit");
    }
    const base64 = asString(image.base64, "image.base64");
    const expectedLength = 4 * Math.ceil(sizeBytes / 3);
    if (base64.length !== expectedLength || base64.length > limits.maxEncodedImageBytes || base64.length > limits.inputJson.maxStringBytes) {
      throw new RangeError("ModelRequest image base64 exceeds encoded byte limit or declared size");
    }
    const padding = sizeBytes % 3 === 0 ? 0 : 3 - sizeBytes % 3;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (let index = 0; index < base64.length; index += 1) {
      if (index >= base64.length - padding ? base64[index] !== "=" : alphabet.indexOf(base64[index]!) < 0) {
        throw new TypeError("ModelRequest image base64 must use canonical encoding");
      }
    }
    const last = alphabet.indexOf(base64[base64.length - padding - 1]!);
    if ((padding === 2 && (last & 15) !== 0) || (padding === 1 && (last & 3) !== 0)) {
      throw new TypeError("ModelRequest image base64 must use canonical padding bits");
    }
    return { mediaType, width, height, detail: "low", sizeBytes, base64 };
  });
}

function parseRequestLimits(value: unknown): ModelRequestLimits {
  const object = asObject(value, "ModelRequest.limits");
  const names = [
    "maxInputItems",
    "maxInputBytes",
    "maxImages",
    "maxImageBytes",
    "maxTotalImageBytes",
    "maxEncodedImageBytes",
    "inputJson",
    "outputJson",
    "maxEvents",
    "maxEventBytes",
    "maxResponseBytes",
    "maxTextBytes",
    "maxReasoningSummaryBytes",
    "maxToolCalls",
    "maxToolArgumentsBytes",
    "maxOpaqueStateItems",
    "maxOpaqueStateBytes",
    "maxTotalOpaqueStateBytes",
  ] as const;
  assertExactKeys(object, names, "ModelRequest.limits");
  return {
    maxInputItems: asPositiveSafeInteger(object.maxInputItems, "maxInputItems"),
    maxInputBytes: asPositiveSafeInteger(object.maxInputBytes, "maxInputBytes"),
    maxImages: asPositiveSafeInteger(object.maxImages, "maxImages"),
    maxImageBytes: asPositiveSafeInteger(object.maxImageBytes, "maxImageBytes"),
    maxTotalImageBytes: asPositiveSafeInteger(object.maxTotalImageBytes, "maxTotalImageBytes"),
    maxEncodedImageBytes: asPositiveSafeInteger(object.maxEncodedImageBytes, "maxEncodedImageBytes"),
    inputJson: parseJsonValueLimits(object.inputJson, "ModelRequest.limits.inputJson"),
    outputJson: parseJsonValueLimits(object.outputJson, "ModelRequest.limits.outputJson"),
    maxEvents: asPositiveSafeInteger(object.maxEvents, "maxEvents"),
    maxEventBytes: asPositiveSafeInteger(object.maxEventBytes, "maxEventBytes"),
    maxResponseBytes: asPositiveSafeInteger(object.maxResponseBytes, "maxResponseBytes"),
    maxTextBytes: asPositiveSafeInteger(object.maxTextBytes, "maxTextBytes"),
    maxReasoningSummaryBytes: asPositiveSafeInteger(
      object.maxReasoningSummaryBytes,
      "maxReasoningSummaryBytes",
    ),
    maxToolCalls: asPositiveSafeInteger(object.maxToolCalls, "maxToolCalls"),
    maxToolArgumentsBytes: asPositiveSafeInteger(
      object.maxToolArgumentsBytes,
      "maxToolArgumentsBytes",
    ),
    maxOpaqueStateItems: asPositiveSafeInteger(
      object.maxOpaqueStateItems,
      "maxOpaqueStateItems",
    ),
    maxOpaqueStateBytes: asPositiveSafeInteger(
      object.maxOpaqueStateBytes,
      "maxOpaqueStateBytes",
    ),
    maxTotalOpaqueStateBytes: asPositiveSafeInteger(
      object.maxTotalOpaqueStateBytes,
      "maxTotalOpaqueStateBytes",
    ),
  };
}

function parseJsonValueLimits(value: unknown, path: string): JsonValueLimits {
  const object = asObject(value, path);
  assertExactKeys(
    object,
    [
      "maxDepth",
      "maxArrayItems",
      "maxObjectEntries",
      "maxStringBytes",
      "maxNodes",
      "maxTotalBytes",
    ],
    path,
  );
  return {
    maxDepth: asPositiveSafeInteger(object.maxDepth, `${path}.maxDepth`),
    maxArrayItems: asPositiveSafeInteger(object.maxArrayItems, `${path}.maxArrayItems`),
    maxObjectEntries: asPositiveSafeInteger(object.maxObjectEntries, `${path}.maxObjectEntries`),
    maxStringBytes: asPositiveSafeInteger(object.maxStringBytes, `${path}.maxStringBytes`),
    maxNodes: asPositiveSafeInteger(object.maxNodes, `${path}.maxNodes`),
    maxTotalBytes: asPositiveSafeInteger(object.maxTotalBytes, `${path}.maxTotalBytes`),
  };
}

function parseToolOutputStatus(
  value: JsonValue | undefined,
  path: string,
): Extract<ModelInputItem, { type: "tool_output" }>["status"] {
  const status = asString(value, path);
  if (
    status !== "cancelled" &&
    status !== "denied" &&
    status !== "error" &&
    status !== "ok" &&
    status !== "uncertain" &&
    status !== "unknown_tool"
  ) {
    throw new TypeError(`Unsupported tool output status: ${status}`);
  }
  return status;
}

function asObject(value: unknown, path: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${path} must be a JSON object`);
  }
  return value as JsonObject;
}

function asDenseArray(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${path} must be an array`);
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value)) {
      throw new TypeError(`${path}[${index}] must not be a sparse array slot`);
    }
  }
  return value;
}

function asString(value: JsonValue | undefined, path: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${path} must be a string`);
  }
  return value;
}

function asBoolean(value: JsonValue | undefined, path: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${path} must be a boolean`);
  }
  return value;
}

function asNullableString(value: JsonValue | undefined, path: string): string | null {
  return value === null ? null : asNonEmptyString(value, path);
}

function asNonEmptyString(value: JsonValue | undefined, path: string): string {
  const string = asString(value, path);
  if (string.length === 0) {
    throw new TypeError(`${path} must not be empty`);
  }
  return string;
}

function asPositiveSafeInteger(value: JsonValue | undefined, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${path} must be a positive safe integer`);
  }
  return value;
}

function asNonNegativeSafeInteger(value: JsonValue | undefined, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${path} must be a non-negative safe integer`);
  }
  return value;
}

function assertExactKeys(value: JsonObject, expected: readonly string[], path: string): void {
  const keys = new Set(expected);
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) {
      throw new TypeError(`${path} contains unknown field ${key}`);
    }
  }
  for (const key of expected) {
    if (!(key in value)) {
      throw new TypeError(`${path} is missing field ${key}`);
    }
  }
}

function countJsonNodes(value: unknown): number {
  if (Array.isArray(value)) {
    return 1 + value.reduce((total, child) => total + countJsonNodes(child), 0);
  }
  if (typeof value === "object" && value !== null) {
    return 1 + Object.values(value).reduce(
      (total: number, child) => total + countJsonNodes(child),
      0,
    );
  }
  return 1;
}

const textEncoder = new TextEncoder();

function serializedBytes(value: JsonValue | ModelInputItem): number {
  return textEncoder.encode(JSON.stringify(value)).byteLength;
}
