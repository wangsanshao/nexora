import { isStrictJsonSchema } from "../../domain/json-schema.js";
import type { JsonObject, JsonValue } from "../../domain/json-value.js";
import { ModelProviderError, type ModelInputItem, type ModelRequest } from "../../ports/model-provider.js";

/** Versioned payload of one OpenAI reasoning item's opaque state (ADR-0033). */
export interface OpenAiReasoningOpaquePayloadV1 {
  readonly encrypted_content: string;
}

export const openAiResponsesOpaquePayloadVersion = 1;

type ToolOutputItem = Extract<ModelInputItem, { readonly type: "tool_output" }>;

const providerId = "openai";
// Same vocabulary as the configuration schema (Codex `ReasoningEffort`,
// `ReasoningSummary`, `Verbosity`); a test keeps the two lists in step.
const reasoningEfforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
// `none` is Codex's "send no summary": it is never put on the wire.
const reasoningSummaryModes = new Set(["auto", "concise", "detailed", "none"]);
const textVerbosityLevels = new Set(["low", "medium", "high"]);
const serviceTiers = new Set(["default", "flex", "priority"]);
const parameterKeys = new Set(["temperature", "top_p", "max_output_tokens", "reasoning", "text", "service_tier"]);
const reasoningKeys = new Set(["effort", "summary"]);
const textKeys = new Set(["verbosity"]);
interface ReadParameters {
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxOutputTokens?: number;
  readonly reasoning?: JsonObject;
  readonly verbosity?: string;
  readonly serviceTier?: string;
}

/**
 * Builds a `/v1/responses` request body from a captured step snapshot.
 *
 * Key order is fixed so the serialized body is byte-stable across runs. Every
 * rejection here is a `protocol` failure rather than a plain `TypeError`: an
 * adapter transport classifies unknown errors as retryable, and a configuration
 * error must never be retried.
 */
export interface OpenAiResponsesBodyOptions {
  /** Append the Responses API server-side `web_search` tool after function tools. */
  readonly hostedWebSearch?: boolean;
}

export function buildOpenAiResponsesBody(request: ModelRequest, options: OpenAiResponsesBodyOptions = {}): JsonObject {
  const snapshot = request.snapshot;
  const model = snapshot.model;
  const parameters = readParameters(model.parameters, model.capabilities.reasoningSummaries);
  const tools: JsonValue[] = model.capabilities.toolCalls ? [...buildTools(snapshot.tools.visibleSpecs)] : [];
  if (options.hostedWebSearch === true) tools.push({ type: "web_search" });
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
  if (parameters.serviceTier !== undefined) body.service_tier = parameters.serviceTier;
  if (model.capabilities.providerOpaqueState) {
    body.include = ["reasoning.encrypted_content"];
  }
  body.store = false;
  body.stream = true;
  return body;
}

export { isStrictJsonSchema };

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
    serviceTier?: string;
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
    const reasoning = readReasoning(parameters.reasoning, reasoningSummariesEnabled);
    if (Object.keys(reasoning).length > 0) result.reasoning = reasoning;
  }
  if (parameters.service_tier !== undefined) {
    if (typeof parameters.service_tier !== "string" || !serviceTiers.has(parameters.service_tier)) {
      throw protocolFailure("invalid_model_parameter");
    }
    result.serviceTier = parameters.service_tier;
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
    if (value.summary !== "none") reasoning.summary = value.summary;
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
    case "user_message": {
      const content: JsonValue[] = item.text.length > 0 || !item.images
        ? [{ type: "input_text", text: item.text }]
        : [];
      for (const image of item.images ?? []) {
        content.push({ type: "input_image", image_url: `data:${image.mediaType};base64,${image.base64}`, detail: "low" });
      }
      return { role: "user", content };
    }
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
): JsonObject | null {
  // State from another provider or another payload version cannot be replayed;
  // dropping it keeps a model switch working instead of failing the Turn.
  if (item.provider !== providerId || item.compatibilityKey !== opaqueStateCompatibilityKey) return null;
  if (item.payloadVersion !== openAiResponsesOpaquePayloadVersion) return null;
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
