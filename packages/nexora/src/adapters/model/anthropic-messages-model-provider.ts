import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from "@anthropic-ai/sdk";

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
import { fragmentWireRole } from "./fragment-roles.js";
import { sanitizeProviderCode } from "./openai-responses-error.js";
import { assertNoResponsesOnlyParameters } from "./responses-only-parameters.js";

/** Opaque payloads from this adapter; bump when the shape changes. */
export const anthropicOpaquePayloadVersion = 1;
export const anthropicOpaqueCompatibilityKey = "anthropic:messages";

/** The wire call, behind a seam so the mapping can be tested offline. */
export interface AnthropicMessagesStreamClient {
  stream(
    params: JsonObject,
    signal: AbortSignal,
  ): Promise<{ readonly requestId: string | null; readonly events: AsyncIterable<unknown> }>;
}

export interface AnthropicMessagesModelProviderOptions {
  /** Provider name from configuration; it becomes `ResolvedModel.provider`. */
  readonly id: string;
  readonly model: string;
  readonly client: AnthropicMessagesStreamClient;
  readonly capabilities?: Partial<ModelCapabilities>;
}

interface BlockState {
  readonly index: number;
  readonly kind: "text" | "thinking" | "tool_use";
  readonly itemId: string;
  readonly toolId: string;
  readonly toolName: string;
  text: string;
  thinking: string;
  signature: string;
  arguments: string;
}

/**
 * Anthropic Messages transport (ADR-0045).
 *
 * Thinking blocks are the only continuation state the protocol carries, so they
 * cross the port as opaque items with a `anthropic:messages` compatibility key;
 * summaries are not claimed because the protocol has no equivalent.
 */
export class AnthropicMessagesModelProvider implements ModelProvider {
  readonly id: string;
  readonly #model: string;
  readonly #client: AnthropicMessagesStreamClient;
  readonly #capabilities: ModelCapabilities;

  constructor(options: AnthropicMessagesModelProviderOptions) {
    this.id = options.id;
    this.#model = options.model;
    this.#client = options.client;
    this.#capabilities = {
      toolCalls: true,
      parallelToolCalls: true,
      reasoningSummaries: false,
      providerOpaqueState: true,
      // Messages has no `json_schema`; refusing is honest, a silent downgrade
      // would let a caller believe the answer was constrained.
      structuredOutput: false,
      imageInput: true,
      ...options.capabilities,
    };
    if (this.#capabilities.structuredOutput) {
      throw new TypeError("anthropic messages cannot advertise structured output");
    }
  }

  async resolveModel(requested: string): Promise<ResolvedModel> {
    return {
      provider: this.id,
      model: requested,
      capabilities: this.#capabilities,
      opaqueStateCompatibilityKey: this.#capabilities.providerOpaqueState
        ? anthropicOpaqueCompatibilityKey
        : null,
    };
  }

  async *sample(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent> {
    if (signal.aborted) throw abortedFailure();
    const params = buildMessagesRequest(this.#model, request, this.#capabilities);
    let stream: { readonly requestId: string | null; readonly events: AsyncIterable<unknown> };
    try {
      stream = await this.#client.stream(params, signal);
    } catch (error) {
      throw classifyAnthropicError(error, signal);
    }

    let responseId: string | null = null;
    const blocks = new Map<number, BlockState>();
    let usage: ModelUsage | null = null;
    let stopReason: string | null = null;

    try {
      for await (const raw of stream.events) {
        if (signal.aborted) throw abortedFailure();
        const event = asEvent(raw);
        if (event === null) continue;
        switch (event.type) {
          case "message_start": {
            responseId = event.messageId ?? responseId;
            usage = mergeUsage(usage, event.usage);
            if (responseId !== null) {
              yield { type: "response.started", responseId, requestId: stream.requestId };
            }
            break;
          }
          case "content_block_start": {
            if (event.index === null) break;
            const block: BlockState = {
              index: event.index,
              kind: event.blockKind,
              itemId: `${responseId ?? "msg"}-${event.blockKind}-${event.index}`,
              toolId: event.toolId ?? `tool-${event.index}`,
              toolName: event.toolName ?? "",
              text: "",
              thinking: "",
              signature: "",
              arguments: "",
            };
            blocks.set(event.index, block);
            if (block.kind === "tool_use" && block.toolName.length > 0) {
              yield {
                type: "tool_call.started",
                providerItemId: block.itemId,
                providerCallId: block.toolId,
                providerOutputIndex: block.index,
                name: block.toolName,
              };
            }
            break;
          }
          case "content_block_delta": {
            const block = event.index === null ? undefined : blocks.get(event.index);
            if (block === undefined) break;
            if (event.textDelta !== null) {
              block.text += event.textDelta;
              yield { type: "output_text.delta", providerItemId: block.itemId, delta: event.textDelta };
            }
            if (event.thinkingDelta !== null) block.thinking += event.thinkingDelta;
            if (event.signatureDelta !== null) block.signature += event.signatureDelta;
            if (event.argumentsDelta !== null) {
              block.arguments += event.argumentsDelta;
              yield { type: "tool_call.arguments_delta", providerItemId: block.itemId, delta: event.argumentsDelta };
            }
            break;
          }
          case "content_block_stop": {
            const block = event.index === null ? undefined : blocks.get(event.index);
            if (block === undefined) break;
            if (block.kind === "text" && block.text.length > 0) {
              yield { type: "output_text.done", providerItemId: block.itemId, text: block.text };
            }
            if (block.kind === "tool_use") {
              yield {
                type: "tool_call.done",
                providerItemId: block.itemId,
                providerCallId: block.toolId,
                providerOutputIndex: block.index,
                name: block.toolName,
                argumentsJson: block.arguments.length === 0 ? "{}" : block.arguments,
              };
            }
            if (block.kind === "thinking" && block.thinking.length > 0) {
              // Only a signed block can be replayed; an unsigned one is display
              // text the protocol would reject on the next request.
              if (block.signature.length > 0) {
                yield {
                  type: "provider_opaque_state",
                  providerItemId: block.itemId,
                  provider: this.id,
                  compatibilityKey: anthropicOpaqueCompatibilityKey,
                  payloadVersion: anthropicOpaquePayloadVersion,
                  payload: { thinking: block.thinking, signature: block.signature },
                };
              }
            }
            break;
          }
          case "message_delta": {
            if (event.stopReason !== null) stopReason = event.stopReason;
            usage = mergeUsage(usage, event.usage);
            break;
          }
          default:
            break;
        }
      }
    } catch (error) {
      throw classifyAnthropicError(error, signal);
    }

    if (responseId === null) {
      throw new ModelProviderError("Messages stream ended without a message id", {
        kind: "unexpected_eof",
        emittedItems: false,
        requestId: stream.requestId,
      });
    }

    if (stopReason === "max_tokens") {
      yield {
        type: "response.failed",
        responseId,
        failure: { kind: "incomplete", reason: "max_tokens", requestId: stream.requestId },
      };
      return;
    }
    if (usage !== null) {
      yield { type: "usage", usage, serviceTier: null };
    }
    yield { type: "response.completed", responseId };
  }
}

interface AnthropicEvent {
  readonly type: string;
  readonly index: number | null;
  readonly messageId: string | null;
  readonly blockKind: "text" | "thinking" | "tool_use";
  readonly toolId: string | null;
  readonly toolName: string | null;
  readonly textDelta: string | null;
  readonly thinkingDelta: string | null;
  readonly signatureDelta: string | null;
  readonly argumentsDelta: string | null;
  readonly stopReason: string | null;
  readonly usage: ModelUsage | null;
}

function asEvent(value: unknown): AnthropicEvent | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const type = typeof record["type"] === "string" ? record["type"] : null;
  if (type === null) return null;
  const index = typeof record["index"] === "number" ? record["index"] : null;
  const block = typeof record["content_block"] === "object" && record["content_block"] !== null
    ? record["content_block"] as Record<string, unknown>
    : {};
  const delta = typeof record["delta"] === "object" && record["delta"] !== null
    ? record["delta"] as Record<string, unknown>
    : {};
  const message = typeof record["message"] === "object" && record["message"] !== null
    ? record["message"] as Record<string, unknown>
    : {};
  const blockKind = block["type"] === "tool_use" ? "tool_use" : block["type"] === "thinking" ? "thinking" : "text";
  return {
    type,
    index,
    messageId: typeof message["id"] === "string" ? message["id"] : null,
    blockKind,
    toolId: typeof block["id"] === "string" ? block["id"] : null,
    toolName: typeof block["name"] === "string" ? block["name"] : null,
    textDelta: typeof delta["text"] === "string" ? delta["text"] : null,
    thinkingDelta: typeof delta["thinking"] === "string" ? delta["thinking"] : null,
    signatureDelta: typeof delta["signature"] === "string" ? delta["signature"] : null,
    argumentsDelta: typeof delta["partial_json"] === "string" ? delta["partial_json"] : null,
    stopReason: typeof delta["stop_reason"] === "string" ? delta["stop_reason"] : null,
    usage: asUsage(record["usage"]) ?? asUsage(message["usage"]),
  };
}

function mergeUsage(current: ModelUsage | null, next: ModelUsage | null): ModelUsage | null {
  if (next === null) return current;
  if (current === null) return next;
  const inputTokens = Math.max(current.inputTokens, next.inputTokens);
  const outputTokens = Math.max(current.outputTokens, next.outputTokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cachedInputTokens: next.cachedInputTokens ?? current.cachedInputTokens,
    reasoningOutputTokens: null,
  };
}

function asUsage(value: unknown): ModelUsage | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const input = typeof record["input_tokens"] === "number" ? record["input_tokens"] : null;
  const output = typeof record["output_tokens"] === "number" ? record["output_tokens"] : null;
  if (input === null && output === null) return null;
  const inputTokens = input ?? 0;
  const outputTokens = output ?? 0;
  const cached = typeof record["cache_read_input_tokens"] === "number" ? record["cache_read_input_tokens"] : null;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cachedInputTokens: cached,
    reasoningOutputTokens: null,
  };
}

/** Builds Messages parameters; unsupported input is dropped, never approximated. */
export function buildMessagesRequest(model: string, request: ModelRequest, capabilities: ModelCapabilities): JsonObject {
  const snapshot = request.snapshot;
  const system: string[] = [];
  const messages: JsonValue[] = [];
  const pushAssistant = (blocks: JsonValue[]): void => {
    if (blocks.length === 0) return;
    const last = messages.at(-1);
    if (typeof last === "object" && last !== null && (last as Record<string, unknown>)["role"] === "assistant") {
      const content = (last as Record<string, unknown>)["content"];
      if (Array.isArray(content)) {
        content.push(...blocks);
        return;
      }
    }
    messages.push({ role: "assistant", content: blocks });
  };

  for (const fragment of snapshot.context.fragments) {
    if (fragmentWireRole(fragment) === "system") system.push(fragment.content);
    else messages.push({ role: "user", content: [{ type: "text", text: fragment.content }] });
  }

  for (const item of request.input) {
    const mapped = mapInputItem(item, model);
    if (mapped === null) continue;
    if (mapped.where === "assistant") pushAssistant(mapped.blocks);
    else messages.push({ role: "user", content: mapped.blocks });
  }

  const parameters = snapshot.model.parameters;
  assertNoResponsesOnlyParameters(parameters);
  const params: Record<string, JsonValue> = {
    model,
    messages,
    max_tokens: typeof parameters["max_output_tokens"] === "number" ? parameters["max_output_tokens"] : 4_096,
    stream: true,
  };
  if (system.length > 0) params["system"] = system.join("\n\n");
  if (typeof parameters["temperature"] === "number") params["temperature"] = parameters["temperature"];
  if (typeof parameters["top_p"] === "number") params["top_p"] = parameters["top_p"];
  if (capabilities.toolCalls && snapshot.tools.visibleSpecs.length > 0) {
    params["tools"] = snapshot.tools.visibleSpecs.map((spec) => ({
      name: spec.name,
      description: spec.description,
      input_schema: spec.inputSchema,
    }));
  }
  return params as JsonObject;
}

interface MappedBlock {
  readonly where: "assistant" | "user";
  readonly blocks: JsonValue[];
}

function mapInputItem(item: ModelInputItem, providerId: string): MappedBlock | null {
  switch (item.type) {
    case "user_message": {
      const blocks: JsonValue[] = [{ type: "text", text: item.text }];
      for (const image of item.images ?? []) {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: image.mediaType, data: image.base64 },
        });
      }
      return { where: "user", blocks };
    }
    case "assistant_message":
      return { where: "assistant", blocks: [{ type: "text", text: item.text }] };
    case "tool_call": {
      const input = parseArguments(item.argumentsJson);
      return {
        where: "assistant",
        blocks: [{ type: "tool_use", id: item.callId, name: item.name, input }],
      };
    }
    case "tool_output":
      return {
        where: "user",
        blocks: [{
          type: "tool_result",
          tool_use_id: item.callId,
          content: typeof item.output === "string" ? item.output : JSON.stringify(item.output),
        }],
      };
    case "reasoning_summary":
      return null;
    case "provider_opaque_state": {
      // State from another provider (or another protocol version) is dropped:
      // replaying it would send the model a signature it never issued.
      if (item.provider !== providerId || item.compatibilityKey !== anthropicOpaqueCompatibilityKey
        || item.payloadVersion !== anthropicOpaquePayloadVersion) {
        return null;
      }
      const payload = item.payload as Record<string, unknown>;
      const thinking = typeof payload["thinking"] === "string" ? payload["thinking"] : "";
      const signature = typeof payload["signature"] === "string" ? payload["signature"] : "";
      if (thinking.length === 0 || signature.length === 0) return null;
      return { where: "assistant", blocks: [{ type: "thinking", thinking, signature }] };
    }
  }
}

function parseArguments(value: string): JsonValue {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null ? parsed as JsonValue : {};
  } catch {
    return {};
  }
}

function classifyAnthropicError(error: unknown, signal: AbortSignal): ModelProviderError {
  if (signal.aborted || error instanceof APIUserAbortError) return abortedFailure();
  if (error instanceof APIConnectionTimeoutError) {
    return new ModelProviderError("Messages request timed out", { kind: "timeout", requestId: null });
  }
  if (error instanceof APIConnectionError) {
    return new ModelProviderError("Messages transport error", { kind: "transport", retryable: true });
  }
  if (error instanceof APIError) {
    if (error.status === undefined) {
      return new ModelProviderError("Messages transport error", { kind: "transport", retryable: true });
    }
    const failure: ModelProviderFailure = {
      kind: "http",
      status: error.status,
      retryable: error.status === 408 || error.status === 409 || error.status === 429 || error.status >= 500,
      requestId: error.requestID ?? null,
      providerCode: sanitizeProviderCode(error.type) ?? sanitizeProviderCode(error.error?.["type" as never] as string | undefined),
    };
    return new ModelProviderError("Messages request failed", failure);
  }
  return new ModelProviderError("Messages transport error", { kind: "transport", retryable: true });
}

function abortedFailure(): ModelProviderError {
  return new ModelProviderError("Messages response aborted", { kind: "aborted" });
}

/** SDK client behind the seam; same constraints as the other transports. */
export class AnthropicMessagesSdkClient implements AnthropicMessagesStreamClient {
  readonly #baseUrl: string | undefined;
  readonly #apiKey: () => string | Promise<string>;
  readonly #timeoutMs: number;

  constructor(options: {
    readonly baseUrl: string;
    readonly apiKey: string | (() => string | Promise<string>);
    readonly timeoutMs?: number;
  }) {
    this.#baseUrl = options.baseUrl === "" ? undefined : options.baseUrl.replace(/\/+$/, "");
    this.#apiKey = typeof options.apiKey === "function" ? options.apiKey : () => options.apiKey as string;
    this.#timeoutMs = options.timeoutMs ?? 600_000;
  }

  async stream(params: JsonObject, signal: AbortSignal): Promise<{ requestId: string | null; events: AsyncIterable<unknown> }> {
    const client = new Anthropic({
      apiKey: await this.#apiKey(),
      ...(this.#baseUrl === undefined ? {} : { baseURL: this.#baseUrl }),
      maxRetries: 0,
      timeout: this.#timeoutMs,
      fetch: constrainedFetch,
    });
    const { data, response } = await client.messages
      .create(params as never, { signal })
      .withResponse();
    return {
      requestId: response.headers.get("request-id") ?? response.headers.get("x-request-id"),
      events: data as unknown as AsyncIterable<unknown>,
    };
  }
}

const constrainedFetch: typeof fetch = async (input, init) =>
  fetch(input, { ...init, redirect: "manual", credentials: "omit" });
