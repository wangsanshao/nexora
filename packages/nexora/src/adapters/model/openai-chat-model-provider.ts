import OpenAI, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from "openai";

import type { JsonObject, JsonValue } from "../../domain/json-value.js";
import type { ModelCapabilities } from "../../domain/step-snapshot.js";
import {
  ModelProviderError,
  type ModelInputItem,
  type ModelProvider,
  type ModelProviderFailure,
  type ModelRequest,
  type ModelStreamEvent,
  type ModelUsage,
  type ResolvedModel,
} from "../../ports/model-provider.js";
import { readRetryAfterMs, sanitizeProviderCode } from "./openai-responses-error.js";

/** The wire call, kept behind a seam so the mapping can be tested offline. */
export interface OpenAiChatStreamClient {
  stream(
    params: JsonObject,
    signal: AbortSignal,
  ): Promise<{ readonly requestId: string | null; readonly chunks: AsyncIterable<unknown> }>;
}

export interface OpenAiChatModelProviderOptions {
  /** Provider name from configuration; it becomes `ResolvedModel.provider`. */
  readonly id: string;
  readonly model: string;
  readonly client: OpenAiChatStreamClient;
  readonly capabilities?: Partial<ModelCapabilities>;
}

/**
 * Chat Completions transport (ADR-0045).
 *
 * Chat completions carries no continuation state, so the adapter never emits
 * opaque items and never advertises `providerOpaqueState`. Everything else —
 * text, tool calls, images, structured output — maps onto the same neutral
 * events the Responses adapter produces, which is why the collector, snapshot
 * and journal code needs no knowledge of which wire format was used.
 */
export class OpenAiChatModelProvider implements ModelProvider {
  readonly id: string;
  readonly #model: string;
  readonly #client: OpenAiChatStreamClient;
  readonly #capabilities: ModelCapabilities;

  constructor(options: OpenAiChatModelProviderOptions) {
    this.id = options.id;
    this.#model = options.model;
    this.#client = options.client;
    this.#capabilities = {
      toolCalls: true,
      parallelToolCalls: true,
      reasoningSummaries: false,
      providerOpaqueState: false,
      structuredOutput: true,
      imageInput: false,
      ...options.capabilities,
    };
    // The wire format cannot carry continuation state, so the capability and
    // the compatibility key must agree or `parseResolvedModel` will reject it.
    if (this.#capabilities.providerOpaqueState) {
      throw new TypeError("chat completions cannot advertise provider opaque state");
    }
  }

  async resolveModel(requested: string): Promise<ResolvedModel> {
    return {
      provider: this.id,
      model: requested,
      capabilities: this.#capabilities,
      opaqueStateCompatibilityKey: null,
    };
  }

  async *sample(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent> {
    if (signal.aborted) throw abortedFailure();
    const params = buildChatRequest(this.#model, request, this.#capabilities);
    let stream: { readonly requestId: string | null; readonly chunks: AsyncIterable<unknown> };
    try {
      stream = await this.#client.stream(params, signal);
    } catch (error) {
      throw classifyChatError(error, signal);
    }

    let responseId: string | null = null;
    let text = "";
    let textOpen = false;
    const calls = new Map<number, { id: string; name: string; arguments: string; open: boolean }>();
    let usage: ModelUsage | null = null;
    let finishReason: string | null = null;

    try {
      for await (const raw of stream.chunks) {
        if (signal.aborted) throw abortedFailure();
        const chunk = asChunk(raw);
        if (chunk === null) continue;
        if (chunk.id !== null && responseId === null) {
          responseId = chunk.id;
          yield { type: "response.started", responseId, requestId: stream.requestId };
        }
        if (chunk.usage !== null) usage = chunk.usage;

        for (const choice of chunk.choices) {
          if (choice.content.length > 0) {
            if (!textOpen) {
              textOpen = true;
              yield { type: "output_text.delta", providerItemId: textItemId(responseId), delta: choice.content };
            } else {
              yield { type: "output_text.delta", providerItemId: textItemId(responseId), delta: choice.content };
            }
            text += choice.content;
          }
          for (const call of choice.toolCalls) {
            let entry = calls.get(call.index);
            if (entry === undefined) {
              entry = { id: call.id ?? `call-${call.index}`, name: call.name ?? "", arguments: "", open: false };
              calls.set(call.index, entry);
            }
            if (call.id !== null && call.id.length > 0) entry.id = call.id;
            if (call.name !== null && call.name.length > 0) entry.name = call.name;
            if (!entry.open && entry.name.length > 0) {
              entry.open = true;
              yield {
                type: "tool_call.started",
                providerItemId: toolItemId(responseId, call.index),
                providerCallId: entry.id,
                providerOutputIndex: call.index,
                name: entry.name,
              };
            }
            if (call.arguments.length > 0) {
              entry.arguments += call.arguments;
              yield {
                type: "tool_call.arguments_delta",
                providerItemId: toolItemId(responseId, call.index),
                delta: call.arguments,
              };
            }
          }
          if (choice.finishReason !== null) finishReason = choice.finishReason;
        }
      }
    } catch (error) {
      throw classifyChatError(error, signal);
    }

    if (responseId === null) {
      throw new ModelProviderError("Chat stream ended without a response id", {
        kind: "unexpected_eof",
        emittedItems: false,
        requestId: stream.requestId,
      });
    }

    if (text.length > 0) {
      yield { type: "output_text.done", providerItemId: textItemId(responseId), text };
    }
    for (const [index, entry] of calls) {
      if (!entry.open) {
        yield {
          type: "tool_call.started",
          providerItemId: toolItemId(responseId, index),
          providerCallId: entry.id,
          providerOutputIndex: index,
          name: entry.name,
        };
      }
      yield {
        type: "tool_call.done",
        providerItemId: toolItemId(responseId, index),
        providerCallId: entry.id,
        providerOutputIndex: index,
        name: entry.name,
        argumentsJson: entry.arguments.length === 0 ? "{}" : entry.arguments,
      };
    }

    if (finishReason === "length") {
      yield {
        type: "response.failed",
        responseId,
        failure: { kind: "incomplete", reason: "length", requestId: stream.requestId },
      };
      return;
    }
    if (usage !== null) {
      yield { type: "usage", usage, serviceTier: null };
    }
    yield { type: "response.completed", responseId };
  }
}

function textItemId(responseId: string | null): string {
  return `${responseId ?? "chat"}-text`;
}

function toolItemId(responseId: string | null, index: number): string {
  return `${responseId ?? "chat"}-call-${index}`;
}

interface ChatChunk {
  readonly id: string | null;
  readonly usage: ModelUsage | null;
  readonly choices: readonly {
    readonly content: string;
    readonly finishReason: string | null;
    readonly toolCalls: readonly {
      readonly index: number;
      readonly id: string | null;
      readonly name: string | null;
      readonly arguments: string;
    }[];
  }[];
}

function asChunk(value: unknown): ChatChunk | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const id = typeof record["id"] === "string" ? record["id"] : null;
  const usage = asUsage(record["usage"]);
  const rawChoices = Array.isArray(record["choices"]) ? record["choices"] : [];
  const choices = rawChoices.map((choice) => {
    const entry = typeof choice === "object" && choice !== null ? choice as Record<string, unknown> : {};
    const delta = typeof entry["delta"] === "object" && entry["delta"] !== null
      ? entry["delta"] as Record<string, unknown>
      : {};
    const rawCalls = Array.isArray(delta["tool_calls"]) ? delta["tool_calls"] : [];
    return {
      content: typeof delta["content"] === "string" ? delta["content"] : "",
      finishReason: typeof entry["finish_reason"] === "string" ? entry["finish_reason"] : null,
      toolCalls: rawCalls.flatMap((call) => {
        if (typeof call !== "object" || call === null) return [];
        const item = call as Record<string, unknown>;
        const fn = typeof item["function"] === "object" && item["function"] !== null
          ? item["function"] as Record<string, unknown>
          : {};
        return [{
          index: typeof item["index"] === "number" ? item["index"] : 0,
          id: typeof item["id"] === "string" && item["id"].length > 0 ? item["id"] : null,
          name: typeof fn["name"] === "string" && fn["name"].length > 0 ? fn["name"] : null,
          arguments: typeof fn["arguments"] === "string" ? fn["arguments"] : "",
        }];
      }),
    };
  });
  return { id, usage, choices };
}

function asUsage(value: unknown): ModelUsage | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const input = numberOrNull(record["prompt_tokens"]);
  const output = numberOrNull(record["completion_tokens"]);
  if (input === null || output === null) return null;
  const cached = numberOrNull((record["prompt_tokens_details"] as Record<string, unknown> | undefined)?.["cached_tokens"]);
  const reasoning = numberOrNull((record["completion_tokens_details"] as Record<string, unknown> | undefined)?.["reasoning_tokens"]);
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: numberOrNull(record["total_tokens"]) ?? input + output,
    cachedInputTokens: cached,
    reasoningOutputTokens: reasoning,
  };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Builds `chat.completions` parameters. Items the wire format cannot express
 * (reasoning summaries, opaque state) are dropped rather than approximated.
 */
export function buildChatRequest(model: string, request: ModelRequest, capabilities: ModelCapabilities): JsonObject {
  const snapshot = request.snapshot;
  const messages: JsonValue[] = [];
  for (const fragment of snapshot.context.fragments) {
    messages.push({ role: fragment.role, content: fragment.content });
  }
  const pendingCalls: JsonValue[] = [];
  const flushCalls = (): void => {
    if (pendingCalls.length === 0) return;
    messages.push({ role: "assistant", content: null, tool_calls: pendingCalls.splice(0) });
  };
  for (const item of request.input) {
    if (item.type === "tool_call") {
      pendingCalls.push({
        id: item.callId,
        type: "function",
        function: { name: item.name, arguments: item.argumentsJson },
      });
      continue;
    }
    flushCalls();
    const mapped = mapInputItem(item);
    if (mapped !== null) messages.push(mapped);
  }
  flushCalls();

  const parameters = snapshot.model.parameters;
  const params: Record<string, JsonValue> = {
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (typeof parameters["temperature"] === "number") params["temperature"] = parameters["temperature"];
  if (typeof parameters["top_p"] === "number") params["top_p"] = parameters["top_p"];
  if (typeof parameters["max_output_tokens"] === "number") params["max_tokens"] = parameters["max_output_tokens"];
  if (capabilities.toolCalls && snapshot.tools.visibleSpecs.length > 0) {
    params["tools"] = snapshot.tools.visibleSpecs.map((spec) => ({
      type: "function",
      function: { name: spec.name, description: spec.description, parameters: spec.inputSchema },
    }));
  }
  if (capabilities.structuredOutput && snapshot.model.outputSchema !== null) {
    params["response_format"] = {
      type: "json_schema",
      json_schema: { name: "output", strict: true, schema: snapshot.model.outputSchema },
    };
  }
  return params as JsonObject;
}

function mapInputItem(item: ModelInputItem): JsonObject | null {
  switch (item.type) {
    case "user_message": {
      if ((item.images ?? []).length === 0) return { role: "user", content: item.text };
      const content: JsonValue[] = [{ type: "text", text: item.text }];
      for (const image of item.images ?? []) {
        content.push({ type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.base64}` } });
      }
      return { role: "user", content };
    }
    case "assistant_message":
      return { role: "assistant", content: item.text };
    case "tool_output":
      return {
        role: "tool",
        tool_call_id: item.callId,
        content: typeof item.output === "string" ? item.output : JSON.stringify(item.output),
      };
    case "reasoning_summary":
    case "provider_opaque_state":
    case "tool_call":
      return null;
  }
}

function classifyChatError(error: unknown, signal: AbortSignal): ModelProviderError {
  if (signal.aborted || error instanceof APIUserAbortError) return abortedFailure();
  if (error instanceof APIConnectionTimeoutError) {
    return new ModelProviderError("Chat request timed out", { kind: "timeout", requestId: null });
  }
  if (error instanceof APIConnectionError) {
    return new ModelProviderError("Chat transport error", { kind: "transport", retryable: true });
  }
  if (error instanceof APIError) {
    if (error.status === undefined) {
      return new ModelProviderError("Chat transport error", { kind: "transport", retryable: true });
    }
    const failure: ModelProviderFailure = {
      kind: "http",
      status: error.status,
      retryable: error.status === 408 || error.status === 409 || error.status === 429 || error.status >= 500,
      requestId: error.requestID ?? null,
      providerCode: sanitizeProviderCode(error.code) ?? sanitizeProviderCode(error.type),
      ...((): { retryAfterMs?: number } => {
        const value = readRetryAfterMs(error.headers?.get("retry-after"), Date.now());
        return value === null ? {} : { retryAfterMs: value };
      })(),
    };
    return new ModelProviderError("Chat request failed", failure);
  }
  return new ModelProviderError("Chat transport error", { kind: "transport", retryable: true });
}

function abortedFailure(): ModelProviderError {
  return new ModelProviderError("Chat response aborted", { kind: "aborted" });
}

/**
 * The SDK client behind the seam: streaming chat completions with the same
 * constraints as the Responses transport (no retries, no redirects, no ambient
 * credentials).
 */
export class OpenAiChatSdkClient implements OpenAiChatStreamClient {
  readonly #baseUrl: string;
  readonly #apiKey: () => string | Promise<string>;
  readonly #timeoutMs: number;

  constructor(options: {
    readonly baseUrl: string;
    readonly apiKey: string | (() => string | Promise<string>);
    readonly timeoutMs?: number;
  }) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#apiKey = typeof options.apiKey === "function" ? options.apiKey : () => options.apiKey as string;
    this.#timeoutMs = options.timeoutMs ?? 600_000;
  }

  async stream(params: JsonObject, signal: AbortSignal): Promise<{ requestId: string | null; chunks: AsyncIterable<unknown> }> {
    const client = new OpenAI({
      apiKey: await this.#apiKey(),
      baseURL: this.#baseUrl,
      maxRetries: 0,
      timeout: this.#timeoutMs,
      fetch: constrainedFetch,
    });
    const { data, response } = await client.chat.completions
      .create(params as never, { signal })
      .withResponse();
    return {
      requestId: response.headers.get("x-request-id"),
      chunks: data as unknown as AsyncIterable<unknown>,
    };
  }
}

const constrainedFetch: typeof fetch = async (input, init) =>
  fetch(input, { ...init, redirect: "manual", credentials: "omit" });
