import type { JsonValue } from "../../domain/json-value.js";
import type { ModelCapabilities } from "../../domain/step-snapshot.js";
import { ModelProviderError, type ModelProvider, type ModelRequest, type ModelStreamEvent, type ResolvedModel } from "../../ports/model-provider.js";
import { openAiResponsesOpaquePayloadVersion } from "./openai-responses-request.js";
import { openAiHttpFailure, sanitizeProviderCode, sanitizeRequestId, sanitizeServiceTier } from "./openai-responses-error.js";

export type OpenAiResponsesRawEvent = Record<string, unknown>;

export interface OpenAiResponsesStreamResponse {
  /** HTTP status; always 2xx when this resolves. */
  readonly status: number;
  /** Sanitized `x-request-id` when the transport can find one. */
  readonly requestId: string | null;
  /** Parsed `retry-after`, already clamped. */
  readonly retryAfterMs: number | null;
  readonly events: AsyncIterable<OpenAiResponsesRawEvent>;
}

export interface OpenAiResponsesStreamClient {
  /**
   * Resolves once response headers arrive. Rejects with `ModelProviderError`
   * for non-2xx, network, timeout, abort and protocol failures, so the provider
   * never has to infer HTTP semantics from an exception shape.
   */
  stream(request: ModelRequest, signal: AbortSignal): Promise<OpenAiResponsesStreamResponse>;
}

export interface OpenAiResponsesModelProviderOptions {
  readonly model: string;
  readonly client: OpenAiResponsesStreamClient;
  readonly capabilities?: Partial<ModelCapabilities>;
  readonly opaqueStateCompatibilityKey?: string | null;
}

export interface OpenAiResponsesMappingContext {
  readonly opaqueStateCompatibilityKey: string | null;
  /** From the HTTP response headers, not from any stream event. */
  readonly requestId: string | null;
  readonly providerOpaqueStateEnabled: boolean;
}

/** Every raw event type the mapper recognises, for exhaustiveness tests. */
export const HANDLED_OPENAI_EVENT_TYPES = Object.freeze([
  "response.created",
  "response.started",
  "response.in_progress",
  "response.output_item.added",
  "response.output_item.done",
  "response.content_part.added",
  "response.content_part.done",
  "response.output_text.delta",
  "response.output_text.done",
  "output_text.delta",
  "output_text.done",
  "response.output_text.annotation.added",
  "response.web_search_call.in_progress",
  "response.web_search_call.searching",
  "response.web_search_call.completed",
  "response.reasoning_summary_text.delta",
  "response.reasoning_summary_text.done",
  "response.reasoning_summary_part.added",
  "response.reasoning_summary_part.done",
  "response.reasoning_summary.delta",
  "response.reasoning_summary.done",
  "reasoning_summary.delta",
  "reasoning_summary.done",
  "response.function_call_arguments.delta",
  "response.function_call_arguments.done",
  "tool_call.arguments_delta",
  "response.usage",
  "usage",
  "response.completed",
  "response.incomplete",
  "response.failed",
  "response.error",
  "error",
] as const);

export class OpenAiResponsesModelProvider implements ModelProvider {
  readonly id = "openai";
  readonly #model: string;
  readonly #client: OpenAiResponsesStreamClient;
  readonly #capabilities: ModelCapabilities;
  readonly #opaqueStateCompatibilityKey: string | null;

  constructor(options: OpenAiResponsesModelProviderOptions) {
    this.#model = options.model;
    this.#client = options.client;
    this.#capabilities = {
      toolCalls: true,
      parallelToolCalls: true,
      reasoningSummaries: true,
      providerOpaqueState: true,
      // Responses `text.format` is available on current models; a model that
      // rejects it returns a non-retryable 400, which is clearer than silently
      // disabling the capability. Pass `capabilities.structuredOutput: false`
      // for endpoints that do not support it.
      structuredOutput: true,
      imageInput: true,
      ...options.capabilities,
    };
    this.#opaqueStateCompatibilityKey =
      options.opaqueStateCompatibilityKey ??
      (this.#capabilities.providerOpaqueState ? `openai:${options.model}:responses` : null);
  }

  async resolveModel(requested: string): Promise<ResolvedModel> {
    return {
      provider: this.id,
      model: requested.length > 0 ? requested : this.#model,
      capabilities: this.#capabilities,
      opaqueStateCompatibilityKey: this.#opaqueStateCompatibilityKey,
    };
  }

  async *sample(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent> {
    try {
      const response = await this.#client.stream(request, signal);
      signal.throwIfAborted();
      const context: OpenAiResponsesMappingContext = {
        opaqueStateCompatibilityKey: this.#opaqueStateCompatibilityKey,
        requestId: response.requestId,
        providerOpaqueStateEnabled: this.#capabilities.providerOpaqueState,
      };
      for await (const event of response.events) {
        signal.throwIfAborted();
        const mapped = mapOpenAiResponsesEvent(event, context);
        if (mapped === null) {
          continue;
        }
        if (isMappedEventArray(mapped)) {
          yield* mapped;
        } else {
          yield mapped;
        }
      }
    } catch (error) {
      if (signal.aborted) {
        throw new ModelProviderError("OpenAI response aborted", { kind: "aborted" });
      }
      if (error instanceof ModelProviderError) {
        throw error;
      }
      throw classifyOpenAiError(error);
    }
  }
}

export type MappedOpenAiResponsesEvent = ModelStreamEvent | readonly ModelStreamEvent[] | null;

/**
 * Maps one raw Responses event onto provider-neutral events.
 *
 * The mapper stays a pure function: ordering and de-duplication are decided by
 * choosing which raw event is authoritative, never by remembering state. Only
 * `response.output_item.done` completes a tool call, matching the requirement
 * that a call is executable only after the item is finished.
 */
export function mapOpenAiResponsesEvent(
  event: OpenAiResponsesRawEvent,
  context: OpenAiResponsesMappingContext,
): MappedOpenAiResponsesEvent {
  const type = String(event.type ?? "");
  switch (type) {
    case "response.created":
    case "response.started": {
      return {
        type: "response.started",
        responseId: requiredResponseId(event),
        requestId: context.requestId,
      };
    }
    case "response.in_progress":
    case "response.content_part.added":
    case "response.content_part.done":
    case "response.output_text.annotation.added":
    // Server-side web search (hosted `web_search` tool) is executed by the
    // provider, never by nexora's local tool runner, so its lifecycle events
    // are safely ignored. The final text and usage still drive the response.
    case "response.web_search_call.in_progress":
    case "response.web_search_call.searching":
    case "response.web_search_call.completed":
    case "response.reasoning_summary_part.added":
    case "response.reasoning_summary_part.done":
    case "response.function_call_arguments.done":
      // `response.function_call_arguments.done` repeats what
      // `response.output_item.done` finalizes; emitting both would double-count.
      return null;
    case "response.output_item.added": {
      const item = objectField(event, "item");
      if (item === null || item.type !== "function_call") return null;
      return {
        type: "tool_call.started",
        providerItemId: requiredItemString(item, "id"),
        providerCallId: requiredItemString(item, "call_id"),
        providerOutputIndex: outputIndex(event),
        name: requiredItemString(item, "name"),
      };
    }
    case "response.output_item.done": {
      const item = objectField(event, "item");
      if (item === null) return null;
      if (item.type === "function_call") {
        return {
          type: "tool_call.done",
          providerItemId: requiredItemString(item, "id"),
          providerCallId: requiredItemString(item, "call_id"),
          providerOutputIndex: outputIndex(event),
          name: requiredItemString(item, "name"),
          argumentsJson: requiredItemString(item, "arguments"),
        };
      }
      if (
        item.type === "reasoning" &&
        context.providerOpaqueStateEnabled &&
        context.opaqueStateCompatibilityKey !== null
      ) {
        const encrypted = item.encrypted_content;
        if (typeof encrypted !== "string" || encrypted.length === 0) return null;
        const payload: JsonValue = { encrypted_content: encrypted };
        return {
          type: "provider_opaque_state",
          providerItemId: requiredItemString(item, "id"),
          provider: "openai",
          compatibilityKey: context.opaqueStateCompatibilityKey,
          payloadVersion: openAiResponsesOpaquePayloadVersion,
          payload,
        };
      }
      return null;
    }
    case "response.output_text.delta":
    case "output_text.delta":
      return {
        type: "output_text.delta",
        providerItemId: requiredItemString(event, "item_id"),
        delta: stringField(event, "delta") ?? "",
      };
    case "response.output_text.done":
    case "output_text.done":
      return {
        type: "output_text.done",
        providerItemId: requiredItemString(event, "item_id"),
        text: stringField(event, "text") ?? "",
      };
    case "response.reasoning_summary_text.delta":
    case "response.reasoning_summary.delta":
    case "reasoning_summary.delta":
      return {
        type: "reasoning_summary.delta",
        providerItemId: summaryItemId(event),
        delta: stringField(event, "delta") ?? "",
      };
    case "response.reasoning_summary_text.done":
    case "response.reasoning_summary.done":
    case "reasoning_summary.done":
      return {
        type: "reasoning_summary.done",
        providerItemId: summaryItemId(event),
        text: stringField(event, "text") ?? "",
      };
    case "response.function_call_arguments.delta":
    case "tool_call.arguments_delta":
      return {
        type: "tool_call.arguments_delta",
        providerItemId: requiredString(event, "providerItemId", "item_id"),
        delta: stringField(event, "delta") ?? "",
      };
    case "response.usage":
    case "usage":
      return {
        type: "usage",
        serviceTier: sanitizeServiceTier(
          stringField(event, "serviceTier") ?? stringField(event, "service_tier"),
        ),
        usage: {
          inputTokens: numberField(event, "inputTokens") ?? numberField(event, "input_tokens") ?? 0,
          outputTokens: numberField(event, "outputTokens") ?? numberField(event, "output_tokens") ?? 0,
          totalTokens: numberField(event, "totalTokens") ?? numberField(event, "total_tokens") ?? 0,
          cachedInputTokens: numberField(event, "cachedInputTokens") ?? numberField(event, "input_cached_tokens"),
          reasoningOutputTokens:
            numberField(event, "reasoningOutputTokens") ?? numberField(event, "reasoning_tokens"),
        },
      };
    case "response.completed": {
      const response = objectField(event, "response");
      if (response === null) throw protocolFailure("invalid_openai_event");
      const responseId = stringField(response, "id");
      if (responseId === null || responseId.length === 0) {
        throw protocolFailure("invalid_openai_event");
      }
      if (typeof response.status === "string" && response.status !== "completed") {
        return {
          type: "response.failed",
          responseId,
          failure: {
            kind: "protocol",
            code: "unexpected_response_status",
            requestId: context.requestId,
          },
        };
      }
      const completed: ModelStreamEvent = { type: "response.completed", responseId };
      const usage = readCompletedUsage(response);
      return usage === null ? completed : [usage, completed];
    }
    case "response.incomplete": {
      const response = objectField(event, "response");
      const reason =
        (response === null ? null : nestedStringField(response, "incomplete_details", "reason")) ??
        stringField(event, "reason") ??
        stringField(event, "incomplete_reason");
      return {
        type: "response.failed",
        responseId: response === null ? null : stringField(response, "id"),
        failure: { kind: "incomplete", reason, requestId: context.requestId },
      };
    }
    case "response.failed":
    case "response.error": {
      const response = objectField(event, "response");
      const error =
        (response === null ? null : objectField(response, "error")) ?? objectField(event, "error");
      const providerCode =
        sanitizeProviderCode(error === null ? null : stringField(error, "code")) ??
        sanitizeProviderCode(stringField(event, "code"));
      return {
        type: "response.failed",
        responseId:
          (response === null ? null : stringField(response, "id")) ??
          stringField(event, "response_id"),
        failure: { kind: "stream_failed", providerCode, requestId: context.requestId },
      };
    }
    case "error":
      // A stream-level error carries no response id, so turning it into
      // `response.failed` would violate the collector's id-matching rule.
      throw new ModelProviderError("OpenAI stream failed", {
        kind: "stream_failed",
        providerCode:
          sanitizeProviderCode(nestedStringField(event, "error", "code")) ??
          sanitizeProviderCode(stringField(event, "code")),
        requestId: context.requestId,
      });
    default:
      return null;
  }
}

function readCompletedUsage(response: OpenAiResponsesRawEvent): ModelStreamEvent | null {
  const usage = objectField(response, "usage");
  if (usage === null) return null;
  const inputTokens = numberField(usage, "input_tokens");
  const outputTokens = numberField(usage, "output_tokens");
  const totalTokens = numberField(usage, "total_tokens");
  if (inputTokens === null || outputTokens === null || totalTokens === null) return null;
  const inputDetails = objectField(usage, "input_tokens_details");
  const outputDetails = objectField(usage, "output_tokens_details");
  return {
    type: "usage",
    serviceTier: sanitizeServiceTier(stringField(response, "service_tier")),
    usage: {
      inputTokens,
      outputTokens,
      totalTokens,
      cachedInputTokens: inputDetails === null ? null : numberField(inputDetails, "cached_tokens"),
      reasoningOutputTokens:
        outputDetails === null ? null : numberField(outputDetails, "reasoning_tokens"),
    },
  };
}

function isMappedEventArray(value: MappedOpenAiResponsesEvent): value is readonly ModelStreamEvent[] {
  return Array.isArray(value);
}

function classifyOpenAiError(error: unknown): ModelProviderError {
  if (typeof error === "object" && error !== null) {
    const raw = error as OpenAiResponsesRawEvent;
    const status = numberField(raw, "status");
    if (status !== null) {
      return new ModelProviderError(
        "OpenAI HTTP error",
        openAiHttpFailure({
          status,
          requestId: sanitizeRequestId(stringField(raw, "request_id")),
          providerCode: null,
          retryAfterMs: null,
        }),
      );
    }
  }
  return new ModelProviderError("OpenAI transport error", { kind: "transport", retryable: true });
}

function requiredResponseId(event: OpenAiResponsesRawEvent): string {
  const response = objectField(event, "response");
  const candidates = [
    response === null ? null : stringField(response, "id"),
    stringField(event, "response_id"),
    stringField(event, "responseId"),
    stringField(event, "id"),
  ];
  for (const candidate of candidates) {
    if (candidate !== null && candidate.length > 0) return candidate;
  }
  throw protocolFailure("invalid_openai_event");
}

function summaryItemId(event: OpenAiResponsesRawEvent): string {
  const itemId = requiredItemString(event, "item_id");
  const summaryIndex = numberField(event, "summary_index") ?? 0;
  return `${itemId}:${summaryIndex}`;
}

function outputIndex(event: OpenAiResponsesRawEvent): number {
  const index = numberField(event, "output_index") ?? numberField(event, "outputIndex");
  if (index === null) throw protocolFailure("invalid_openai_event");
  return index;
}

function requiredItemString(item: OpenAiResponsesRawEvent, key: string): string {
  const value = stringField(item, key);
  if (value === null || value.length === 0) throw protocolFailure("invalid_openai_event");
  return value;
}

function requiredString(event: OpenAiResponsesRawEvent, first: string, second?: string): string {
  const value = stringField(event, first) ?? (second ? stringField(event, second) : null);
  if (value === null || value.length === 0) {
    throw protocolFailure("invalid_openai_event");
  }
  return value;
}

function objectField(event: OpenAiResponsesRawEvent, key: string): OpenAiResponsesRawEvent | null {
  const value = event[key];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as OpenAiResponsesRawEvent)
    : null;
}

function nestedStringField(event: OpenAiResponsesRawEvent, key: string, nested: string): string | null {
  const object = objectField(event, key);
  return object === null ? null : stringField(object, nested);
}

function stringField(event: OpenAiResponsesRawEvent, key: string): string | null {
  const value = event[key];
  return typeof value === "string" ? value : null;
}

function numberField(event: OpenAiResponsesRawEvent, key: string): number | null {
  const value = event[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function protocolFailure(code: string): ModelProviderError {
  return new ModelProviderError("OpenAI event is not valid", {
    kind: "protocol",
    code,
    requestId: null,
  });
}
