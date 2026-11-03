import type { JsonObject, JsonValue } from "../../domain/json-value.js";
import { ModelProviderError, type ModelInputItem, type ModelRequest } from "../../ports/model-provider.js";

/** Versioned payload of one OpenAI reasoning item's opaque state (ADR-0033). */
export interface OpenAiReasoningOpaquePayloadV1 {
  readonly encrypted_content: string;
}

export const openAiResponsesOpaquePayloadVersion = 1;

type ToolOutputItem = Extract<ModelInputItem, { readonly type: "tool_output" }>;

const providerId = "openai";
const reasoningEfforts = new Set(["minimal", "low", "medium", "high"]);
const reasoningSummaryModes = new Set(["auto", "concise", "detailed"]);
const textVerbosityLevels = new Set(["low", "medium", "high"]);
const parameterKeys = new Set(["temperature", "top_p", "max_output_tokens", "reasoning", "text"]);
const reasoningKeys = new Set(["effort", "summary"]);
const textKeys = new Set(["verbosity"]);
const strictnessBreakingKeys = [
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "$ref",
  "patternProperties",
  "dependentSchemas",
  "unevaluatedProperties",
  "unevaluatedItems",
] as const;

interface ReadParameters {
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxOutputTokens?: number;
  readonly reasoning?: JsonObject;
  readonly verbosity?: string;
}

/**
 * Builds a `/v1/responses` request body from a captured step snapshot.
 *
 * Key order is fixed so the serialized body is byte-stable across runs. Every
 * rejection here is a `protocol` failure rather than a plain `TypeError`: an
 * adapter transport classifies unknown errors as retryable, and a configuration
 * error must never be retried.
 */
export function buildOpenAiResponsesBody(request: ModelRequest): JsonObject {
  const snapshot = request.snapshot;
  const model = snapshot.model;
  const parameters = readParameters(model.parameters, model.capabilities.reasoningSummaries);
  const tools = model.capabilities.toolCalls ? buildTools(snapshot.tools.visibleSpecs) : [];
  const text = buildText(parameters, model.outputSchema);

  const body: Record<string, JsonValue> = {
    model: model.model,
    input: buildInput(request),
  };
  if (tools.length > 0) {
    body.tools = tools;
    body.parallel_tool_calls = model.capabilities.parallelToolCalls;
  }
  if (parameters.temperature !== undefined) body.temperature = parameters.temperature;
  if (parameters.topP !== undefined) body.top_p = parameters.topP;
  if (parameters.maxOutputTokens !== undefined) body.max_output_tokens = parameters.maxOutputTokens;
  if (parameters.reasoning !== undefined) body.reasoning = parameters.reasoning;
  if (text !== undefined) body.text = text;
  if (model.capabilities.providerOpaqueState) {
    body.include = ["reasoning.encrypted_content"];
  }
  body.store = false;
  body.stream = true;
  return body;
}

/**
 * Reports whether a tool input schema satisfies OpenAI's strict structured
 * output subset. A schema that does not qualify is still sent, only with
 * `strict: false`, because the tool itself remains usable.
 */
export function isStrictJsonSchema(schema: JsonValue): boolean {
  return isStrictSchemaNode(schema);
}

function readParameters(parameters: JsonObject, reasoningSummariesEnabled: boolean): ReadParameters {
  for (const key of Object.keys(parameters)) {
    if (!parameterKeys.has(key)) throw protocolFailure("unsupported_model_parameter");
  }
  const result: {
    temperature?: number;
    topP?: number;
    maxOutputTokens?: number;
    reasoning?: JsonObject;
    verbosity?: string;
  } = {};
  if (parameters.temperature !== undefined) {
    result.temperature = boundedNumber(parameters.temperature, 0, 2);
  }
  if (parameters.top_p !== undefined) {
    result.topP = boundedNumber(parameters.top_p, 0, 1);
  }
  if (parameters.max_output_tokens !== undefined) {
    const value = parameters.max_output_tokens;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw protocolFailure("invalid_model_parameter");
    }
    result.maxOutputTokens = value;
  }
  if (parameters.reasoning !== undefined) {
    result.reasoning = readReasoning(parameters.reasoning, reasoningSummariesEnabled);
  }
  if (parameters.text !== undefined) {
    const verbosity = readVerbosity(parameters.text);
    if (verbosity !== undefined) result.verbosity = verbosity;
  }
  return result;
}

function readReasoning(value: JsonValue, reasoningSummariesEnabled: boolean): JsonObject {
  if (!isPlainObject(value)) throw protocolFailure("invalid_model_parameter");
  for (const key of Object.keys(value)) {
    if (!reasoningKeys.has(key)) throw protocolFailure("unsupported_model_parameter");
  }
  const reasoning: Record<string, JsonValue> = {};
  if (value.effort !== undefined) {
    if (typeof value.effort !== "string" || !reasoningEfforts.has(value.effort)) {
      throw protocolFailure("invalid_model_parameter");
    }
    reasoning.effort = value.effort;
  }
  if (value.summary !== undefined) {
    if (typeof value.summary !== "string" || !reasoningSummaryModes.has(value.summary)) {
      throw protocolFailure("invalid_model_parameter");
    }
    reasoning.summary = value.summary;
  } else if (reasoning.effort !== undefined && reasoningSummariesEnabled) {
    // Without an explicit summary mode the API emits no summary events at all,
    // which would leave the reasoning surface empty while the model still thinks.
    reasoning.summary = "auto";
  }
  return reasoning;
}

function readVerbosity(value: JsonValue): string | undefined {
  if (!isPlainObject(value)) throw protocolFailure("invalid_model_parameter");
  for (const key of Object.keys(value)) {
    if (!textKeys.has(key)) throw protocolFailure("unsupported_model_parameter");
  }
  if (value.verbosity === undefined) return undefined;
  if (typeof value.verbosity !== "string" || !textVerbosityLevels.has(value.verbosity)) {
    throw protocolFailure("invalid_model_parameter");
  }
  return value.verbosity;
}

function buildText(parameters: ReadParameters, outputSchema: JsonObject | null): JsonObject | undefined {
  const verbosity = parameters.verbosity;
  if (outputSchema === null) {
    return verbosity === undefined ? undefined : { verbosity };
  }
  // A validated snapshot guarantees structured-output capability whenever a
  // schema is present, so an invalid schema is the only remaining rejection.
  if (!isPlainObject(outputSchema) || outputSchema.type !== "object" || !isStrictJsonSchema(outputSchema)) {
    throw protocolFailure("invalid_output_schema");
  }
  return {
    ...(verbosity === undefined ? {} : { verbosity }),
    format: {
      type: "json_schema",
      name: "nexora_output",
      schema: outputSchema,
      strict: true,
    },
  };
}

function buildInput(request: ModelRequest): readonly JsonValue[] {
  const snapshot = request.snapshot;
  const input: JsonValue[] = [];
  // Fragments are captured context (compaction summaries, instructions), so
  // they lead the conversation as their own input items instead of being fused
  // into `instructions` or appended as conversation text.
  for (const fragment of snapshot.context.fragments) {
    input.push({
      role: fragment.role,
      content: [{ type: "input_text", text: fragment.content }],
    });
  }
  for (const item of request.input) {
    const mapped = mapInputItem(item, snapshot.model.opaqueStateCompatibilityKey);
    if (mapped !== null) input.push(mapped);
  }
  return input;
}

function mapInputItem(
  item: ModelInputItem,
  opaqueStateCompatibilityKey: string | null,
): JsonObject | null {
  switch (item.type) {
    case "user_message":
      return { role: "user", content: [{ type: "input_text", text: item.text }] };
    case "assistant_message":
      return { role: "assistant", content: [{ type: "output_text", text: item.text }] };
    case "reasoning_summary":
      // Display-only per ADR-0033. Continuation is carried by the paired
      // provider_opaque_state item, and a reasoning item without encrypted
      // content is rejected by the API.
      return null;
    case "tool_call":
      return {
        type: "function_call",
        call_id: item.callId,
        name: item.name,
        arguments: validateToolArguments(item.argumentsJson),
      };
    case "tool_output":
      return {
        type: "function_call_output",
        call_id: item.callId,
        output: functionCallOutput(item),
      };
    case "provider_opaque_state":
      return mapOpaqueState(item, opaqueStateCompatibilityKey);
  }
}

function mapOpaqueState(
  item: Extract<ModelInputItem, { readonly type: "provider_opaque_state" }>,
  opaqueStateCompatibilityKey: string | null,
): JsonObject {
  if (item.provider !== providerId || item.compatibilityKey !== opaqueStateCompatibilityKey) {
    throw protocolFailure("incompatible_opaque_state");
  }
  if (item.payloadVersion !== openAiResponsesOpaquePayloadVersion) {
    throw protocolFailure("unsupported_opaque_state_version");
  }
  if (!isPlainObject(item.payload)) throw protocolFailure("invalid_opaque_state_payload");
  const encrypted = item.payload.encrypted_content;
  if (typeof encrypted !== "string" || encrypted.length === 0) {
    throw protocolFailure("invalid_opaque_state_payload");
  }
  return {
    type: "reasoning",
    id: item.providerItemId,
    encrypted_content: encrypted,
    // Summary text stays in its own ModelItem; mixing it here would blur the
    // display and continuation boundaries ADR-0033 separates.
    summary: [],
  };
}

function buildTools(specs: ModelRequest["snapshot"]["tools"]["visibleSpecs"]): readonly JsonValue[] {
  return specs.map((spec) => ({
    type: "function",
    name: spec.name,
    description: spec.description,
    parameters: spec.inputSchema,
    strict: isStrictJsonSchema(spec.inputSchema),
  }));
}

function functionCallOutput(item: ToolOutputItem): string {
  if (item.status === "ok") {
    if (typeof item.output === "string") return item.output;
    if (isPlainObject(item.output) && typeof item.output.content === "string") {
      return item.output.content;
    }
    return JSON.stringify(item.output);
  }
  // Cancelled, denied and uncertain outputs must stay visible to the model as
  // non-answers rather than looking like an empty success.
  return JSON.stringify({ status: item.status, output: item.output });
}

function validateToolArguments(argumentsJson: string): string {
  try {
    JSON.parse(argumentsJson);
  } catch {
    throw protocolFailure("invalid_tool_arguments");
  }
  return argumentsJson;
}

function isStrictSchemaNode(schema: JsonValue): boolean {
  if (!isPlainObject(schema)) return false;
  for (const key of strictnessBreakingKeys) {
    if (key in schema) return false;
  }
  const type = schema.type;
  if (typeof type !== "string") return false;
  if (type === "object") {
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
    return propertyNames.every((name) => isStrictSchemaNode(properties[name]!));
  }
  if (type === "array") {
    const items = schema.items;
    if (items === undefined) return false;
    return isStrictSchemaNode(items);
  }
  return true;
}

function boundedNumber(value: JsonValue, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw protocolFailure("invalid_model_parameter");
  }
  return value;
}

function isPlainObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function protocolFailure(code: string): ModelProviderError {
  return new ModelProviderError("OpenAI request is not valid for this model", {
    kind: "protocol",
    code,
    requestId: null,
  });
}
