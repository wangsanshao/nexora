import type { JsonValue } from "../../domain/json-value.js";
import type { ModelCapabilities } from "../../domain/step-snapshot.js";
import { ModelProviderError, type ModelProvider, type ModelRequest, type ModelStreamEvent, type ResolvedModel } from "../../ports/model-provider.js";

export type OpenAiResponsesRawEvent = Record<string, unknown>;

export interface OpenAiResponsesStreamClient {
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<OpenAiResponsesRawEvent>;
}

export interface OpenAiResponsesModelProviderOptions {
  readonly model: string;
  readonly client: OpenAiResponsesStreamClient;
  readonly capabilities?: Partial<ModelCapabilities>;
  readonly opaqueStateCompatibilityKey?: string | null;
}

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
      structuredOutput: false,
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
      for await (const event of this.#client.stream(request, signal)) {
        signal.throwIfAborted();
        const mapped = mapOpenAiResponsesEvent(event, this.#opaqueStateCompatibilityKey);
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

export function mapOpenAiResponsesEvent(
  event: OpenAiResponsesRawEvent,
  opaqueStateCompatibilityKey: string | null,
): MappedOpenAiResponsesEvent {
  const type = String(event.type ?? "");
  switch (type) {
    case "response.created":
    case "response.started":
      return {
        type: "response.started",
        responseId: stringField(event, "responseId") ?? stringField(event, "response_id") ?? stringField(event, "id") ?? "response",
        requestId: nullableStringField(event, "requestId") ?? nullableStringField(event, "request_id"),
      };
    case "response.output_text.delta":
    case "output_text.delta":
      return {
        type: "output_text.delta",
        providerItemId: stringField(event, "providerItemId") ?? stringField(event, "item_id") ?? "text",
        delta: stringField(event, "delta") ?? "",
      };
    case "response.output_text.done":
    case "output_text.done":
      return {
        type: "output_text.done",
        providerItemId: stringField(event, "providerItemId") ?? stringField(event, "item_id") ?? "text",
        text: stringField(event, "text") ?? "",
      };
    case "response.reasoning_summary.delta":
    case "reasoning_summary.delta":
      return {
        type: "reasoning_summary.delta",
        providerItemId: stringField(event, "providerItemId") ?? stringField(event, "item_id") ?? "reasoning",
        delta: stringField(event, "delta") ?? "",
      };
    case "response.reasoning_summary.done":
    case "reasoning_summary.done":
      return {
        type: "reasoning_summary.done",
        providerItemId: stringField(event, "providerItemId") ?? stringField(event, "item_id") ?? "reasoning",
        text: stringField(event, "text") ?? "",
      };
    case "response.tool_call.started":
    case "tool_call.started":
      return {
        type: "tool_call.started",
        providerItemId: requiredString(event, "providerItemId", "item_id"),
        providerCallId: requiredString(event, "providerCallId", "call_id"),
        providerOutputIndex: numberField(event, "providerOutputIndex") ?? numberField(event, "output_index") ?? 0,
        name: requiredString(event, "name"),
      };
    case "response.function_call_arguments.delta":
    case "tool_call.arguments_delta":
      return {
        type: "tool_call.arguments_delta",
        providerItemId: requiredString(event, "providerItemId", "item_id"),
        delta: stringField(event, "delta") ?? "",
      };
    case "response.function_call_arguments.done":
    case "tool_call.done":
      return {
        type: "tool_call.done",
        providerItemId: requiredString(event, "providerItemId", "item_id"),
        providerCallId: requiredString(event, "providerCallId", "call_id"),
        providerOutputIndex: numberField(event, "providerOutputIndex") ?? numberField(event, "output_index") ?? 0,
        name: requiredString(event, "name"),
        argumentsJson: stringField(event, "argumentsJson") ?? stringField(event, "arguments") ?? "{}",
      };
    case "response.usage":
    case "usage":
      return {
        type: "usage",
        usage: {
          inputTokens: numberField(event, "inputTokens") ?? numberField(event, "input_tokens") ?? 0,
          outputTokens: numberField(event, "outputTokens") ?? numberField(event, "output_tokens") ?? 0,
          totalTokens: numberField(event, "totalTokens") ?? numberField(event, "total_tokens") ?? 0,
          cachedInputTokens: numberField(event, "cachedInputTokens") ?? numberField(event, "cached_input_tokens"),
        },
      };
    case "response.completed": {
      const responseId = stringField(event, "responseId") ?? stringField(event, "response_id") ?? stringField(event, "id") ?? "response";
      const completed: ModelStreamEvent = { type: "response.completed", responseId };
      if (opaqueStateCompatibilityKey && "opaqueState" in event) {
        return [
          {
            type: "provider_opaque_state",
            providerItemId: `${responseId}:opaque`,
            provider: "openai",
            compatibilityKey: opaqueStateCompatibilityKey,
            payloadVersion: 1,
            payload: event.opaqueState as JsonValue,
          },
          completed,
        ];
      }
      return completed;
    }
    case "response.incomplete":
      return {
        type: "response.failed",
        responseId: nullableStringField(event, "responseId") ?? nullableStringField(event, "response_id"),
        failure: {
          kind: "incomplete",
          reason: nullableStringField(event, "reason") ?? nullableStringField(event, "incomplete_reason"),
          requestId: nullableStringField(event, "request_id"),
        },
      };
    case "response.error":
    case "response.failed":
      return {
        type: "response.failed",
        responseId: nullableStringField(event, "responseId") ?? nullableStringField(event, "response_id"),
        failure: { kind: "stream_failed", providerCode: nullableStringField(event, "code"), requestId: nullableStringField(event, "request_id") },
      };
    default:
      return null;
  }
}

function isMappedEventArray(value: MappedOpenAiResponsesEvent): value is readonly ModelStreamEvent[] {
  return Array.isArray(value);
}

function classifyOpenAiError(error: unknown): ModelProviderError {
  if (typeof error === "object" && error !== null) {
    const status = numberField(error as OpenAiResponsesRawEvent, "status");
    if (status !== null) {
      return new ModelProviderError("OpenAI HTTP error", {
        kind: "http",
        status,
        retryable: status === 429 || status >= 500,
        requestId: nullableStringField(error as OpenAiResponsesRawEvent, "request_id"),
      });
    }
  }
  return new ModelProviderError("OpenAI transport error", { kind: "transport", retryable: true });
}

function requiredString(event: OpenAiResponsesRawEvent, first: string, second?: string): string {
  const value = stringField(event, first) ?? (second ? stringField(event, second) : null);
  if (value === null || value.length === 0) {
    throw new ModelProviderError("OpenAI event is missing a required field", { kind: "protocol", code: "invalid_openai_event", requestId: null });
  }
  return value;
}

function stringField(event: OpenAiResponsesRawEvent, key: string): string | null {
  const value = event[key];
  return typeof value === "string" ? value : null;
}

function nullableStringField(event: OpenAiResponsesRawEvent, key: string): string | null {
  const value = event[key];
  return typeof value === "string" ? value : null;
}

function numberField(event: OpenAiResponsesRawEvent, key: string): number | null {
  const value = event[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
