import { types } from "node:util";

import { findJsonSchemaMismatch } from "../../domain/json-schema.js";
import type { JsonValue } from "../../domain/json-value.js";
import { deepFreeze } from "../../domain/json-value.js";
import {
  ModelProviderError,
  createModelRequest,
  type ModelProvider,
  type ModelProviderFailure,
  type ModelRequest,
  type ModelStreamEvent,
  type ModelUsage,
} from "../../ports/model-provider.js";
import { Utf8Accumulator, boundedJsonBytes } from "./json-byte-counter.js";
import { ParsedEventError, parseAndOwnEvent, parseFailure } from "./model-stream-event-parser.js";

export type ModelResponseDelta = Extract<
  ModelStreamEvent,
  | { readonly type: "output_text.delta" }
  | { readonly type: "reasoning_summary.delta" }
  | { readonly type: "tool_call.arguments_delta" }
>;

export interface CompletedTextItem {
  readonly providerItemId: string;
  readonly text: string;
}

export interface CompletedToolCall {
  readonly providerItemId: string;
  readonly providerCallId: string;
  readonly providerOutputIndex: number;
  readonly name: string;
  readonly argumentsJson: string;
}

export interface CompletedOpaqueStateItem {
  readonly providerItemId: string;
  readonly provider: string;
  readonly compatibilityKey: string;
  readonly payloadVersion: number;
  readonly payload: JsonValue;
}

export interface CompletedModelResponse {
  readonly responseId: string;
  readonly requestId: string | null;
  readonly textItems: readonly CompletedTextItem[];
  readonly reasoningSummaryItems: readonly CompletedTextItem[];
  readonly toolCalls: readonly CompletedToolCall[];
  readonly opaqueStateItems: readonly CompletedOpaqueStateItem[];
  readonly usage: ModelUsage | null;
  readonly serviceTier: string | null;
}

export interface CollectCompletedModelResponseOptions {
  readonly provider: ModelProvider;
  readonly request: ModelRequest;
  readonly signal: AbortSignal;
  readonly onDelta?: (delta: ModelResponseDelta) => void | Promise<void>;
}

interface TextState {
  readonly providerItemId: string;
  readonly chunks: string[];
  readonly utf8: Utf8Accumulator;
  sawDelta: boolean;
  done: boolean;
  finalText: string | null;
}

interface ToolState {
  readonly providerItemId: string;
  readonly providerCallId: string;
  readonly providerOutputIndex: number;
  readonly name: string;
  readonly chunks: string[];
  readonly utf8: Utf8Accumulator;
  sawDelta: boolean;
  done: boolean;
  argumentsJson: string | null;
}

const textEncoder = new TextEncoder();
const noCallbackError = Symbol("noCallbackError");

export async function collectCompletedModelResponse({
  provider,
  request,
  signal,
  onDelta,
}: CollectCompletedModelResponseOptions): Promise<CompletedModelResponse> {
  if (signal.aborted) {
    throw abortedError();
  }

  const ownedRequest = createModelRequest(request);
  if (provider.id !== ownedRequest.snapshot.model.provider) {
    throw collectorError("protocol", "provider_mismatch", null);
  }

  const localController = new AbortController();
  const forwardAbort = () => abortWithoutThrow(localController, signal.reason);
  signal.addEventListener("abort", forwardAbort, { once: true });

  let iterator: AsyncIterator<unknown> | undefined;
  let collector: ResponseAccumulator | undefined;
  let iteratorDone = false;
  let returnCalled = false;
  let callbackError: unknown | typeof noCallbackError = noCallbackError;

  const closeIterator = (): void => {
    if (iteratorDone || returnCalled || !iterator) {
      return;
    }
    returnCalled = true;
    try {
      const returnIterator = iterator.return;
      if (typeof returnIterator === "function") {
        void Promise.resolve(returnIterator.call(iterator)).catch(() => undefined);
      }
    } catch {
      // Cleanup failures never replace or delay the primary collection failure.
    }
  };

  try {
    signal.throwIfAborted();
    const stream = provider.sample(ownedRequest, localController.signal) as AsyncIterable<unknown>;
    iterator = stream[Symbol.asyncIterator]();
    collector = new ResponseAccumulator(ownedRequest);
    let eventCount = 0;
    let responseBytes = 0;

    while (true) {
      if (signal.aborted) {
        throw abortedError();
      }
      const next = await waitWithAbort(iterator.next(), signal);
      if (signal.aborted) {
        throw abortedError();
      }
      if (next.done) {
        iteratorDone = true;
        if (!collector.completed) {
          throw new ModelProviderError("Model response stream ended before completion", {
            kind: "unexpected_eof",
            emittedItems: collector.emittedItems,
            requestId: collector.requestId,
          });
        }
        return collector.result();
      }

      eventCount += 1;
      if (eventCount > ownedRequest.limits.maxEvents) {
        throw outputValidationError("event_limit_exceeded", collector.requestId);
      }

      let event: ModelStreamEvent;
      try {
        event = parseAndOwnEvent(next.value, ownedRequest);
      } catch (error) {
        if (error instanceof ParsedEventError) {
          throw collectorError(error.kind, error.code, collector.requestId);
        }
        throw collectorError("protocol", "invalid_event", collector.requestId);
      }

      const eventBytes = boundedEventBytes(
        event,
        ownedRequest.limits.maxEventBytes,
        collector.requestId,
      );
      if (eventBytes > ownedRequest.limits.maxResponseBytes - responseBytes) {
        throw outputValidationError("response_bytes_exceeded", collector.requestId);
      }
      responseBytes += eventBytes;

      const delta = collector.accept(event, eventBytes);
      if (delta && onDelta) {
        try {
          await waitWithAbort(Promise.resolve(onDelta(delta)), signal);
        } catch (error) {
          if (!signal.aborted) {
            callbackError = error;
          }
          throw error;
        }
      }
    }
  } catch (error) {
    abortWithoutThrow(localController);
    closeIterator();
    const primary =
      callbackError !== noCallbackError
        ? callbackError
        : signal.aborted
          ? abortedError()
          : classifyProviderError(error, collector?.requestId ?? null);
    throw primary;
  } finally {
    signal.removeEventListener("abort", forwardAbort);
  }
}

class ResponseAccumulator {
  readonly #request: ModelRequest;
  readonly #textItems = new Map<string, TextState>();
  readonly #reasoningItems = new Map<string, TextState>();
  readonly #toolCalls = new Map<string, ToolState>();
  readonly #toolCallIds = new Set<string>();
  readonly #toolOutputIndexes = new Set<number>();
  readonly #semanticItemKinds = new Map<string, "reasoning" | "text" | "tool">();
  readonly #opaqueItemIds = new Set<string>();
  readonly #opaqueStateItems: CompletedOpaqueStateItem[] = [];
  #responseId: string | null = null;
  #requestId: string | null = null;
  #started = false;
  #completed = false;
  #emittedItems = false;
  #textBytes = 0;
  #reasoningBytes = 0;
  #totalOpaqueBytes = 0;
  #usage: ModelUsage | null = null;
  #serviceTier: string | null = null;
  #sawUsage = false;

  constructor(request: ModelRequest) {
    this.#request = request;
  }

  get completed(): boolean {
    return this.#completed;
  }

  get emittedItems(): boolean {
    return this.#emittedItems;
  }

  get requestId(): string | null {
    return this.#requestId;
  }

  accept(event: ModelStreamEvent, eventBytes: number): ModelResponseDelta | null {
    if (this.#completed) {
      throw this.#protocol("event_after_response_completed");
    }
    if (event.type === "response.started") {
      if (this.#started) {
        throw this.#protocol("duplicate_response_started");
      }
      this.#started = true;
      this.#responseId = event.responseId;
      this.#requestId = event.requestId;
      return null;
    }
    if (!this.#started) {
      if (event.type === "response.failed" && event.responseId === null) {
        throw new ModelProviderError("Model response failed", event.failure);
      }
      throw this.#protocol("response_not_started");
    }

    switch (event.type) {
      case "output_text.delta":
        this.#emittedItems = true;
        this.#appendText(event, this.#textItems, "text");
        return event;
      case "output_text.done":
        this.#emittedItems = true;
        this.#finishText(event, this.#textItems, "text");
        return null;
      case "reasoning_summary.delta":
        this.#requireCapability(
          this.#request.snapshot.model.capabilities.reasoningSummaries,
          "reasoning_summaries_not_supported",
        );
        this.#emittedItems = true;
        this.#appendText(event, this.#reasoningItems, "reasoning");
        return event;
      case "reasoning_summary.done":
        this.#requireCapability(
          this.#request.snapshot.model.capabilities.reasoningSummaries,
          "reasoning_summaries_not_supported",
        );
        this.#emittedItems = true;
        this.#finishText(event, this.#reasoningItems, "reasoning");
        return null;
      case "tool_call.started":
        this.#emittedItems = true;
        this.#startToolCall(event);
        return null;
      case "tool_call.arguments_delta":
        this.#emittedItems = true;
        this.#appendToolArguments(event);
        return event;
      case "tool_call.done":
        this.#emittedItems = true;
        this.#finishToolCall(event);
        return null;
      case "provider_opaque_state":
        this.#emittedItems = true;
        this.#acceptOpaqueState(event, eventBytes);
        return null;
      case "usage":
        if (this.#sawUsage) {
          throw this.#protocol("duplicate_usage");
        }
        this.#sawUsage = true;
        this.#usage = event.usage;
        this.#serviceTier = event.serviceTier;
        return null;
      case "response.completed":
        this.#assertResponseId(event.responseId);
        if ([...this.#toolCalls.values()].some(({ done }) => !done)) {
          throw this.#protocol("pending_tool_calls");
        }
        this.#finalizeOpenTextItems();
        this.#completed = true;
        return null;
      case "response.failed":
        if (event.responseId === null) {
          throw this.#protocol("response_id_mismatch");
        }
        this.#assertResponseId(event.responseId);
        this.#assertFailureRequestId(event.failure);
        throw new ModelProviderError("Model response failed", event.failure);
    }
  }

  result(): CompletedModelResponse {
    if (!this.#completed || this.#responseId === null) {
      throw this.#protocol("response_not_completed");
    }
    const toolCalls = [...this.#toolCalls.values()]
      .sort((left, right) => left.providerOutputIndex - right.providerOutputIndex)
      .map(
        ({ providerItemId, providerCallId, providerOutputIndex, name, argumentsJson }) => ({
          providerItemId,
          providerCallId,
          providerOutputIndex,
          name,
          argumentsJson: argumentsJson!,
        }),
      );
    const textItems = [...this.#textItems.values()].map(({ providerItemId, finalText }) => ({
      providerItemId,
      text: finalText!,
    }));
    // A response that still wants tools is not the terminal answer, so its text
    // is not required to be the structured payload yet.
    if (toolCalls.length === 0) {
      this.#assertStructuredOutput(textItems);
    }
    return deepFreeze({
      responseId: this.#responseId,
      requestId: this.#requestId,
      textItems,
      reasoningSummaryItems: [...this.#reasoningItems.values()].map(
        ({ providerItemId, finalText }) => ({ providerItemId, text: finalText! }),
      ),
      toolCalls,
      opaqueStateItems: [...this.#opaqueStateItems],
      usage: this.#usage,
      serviceTier: this.#serviceTier,
    });
  }

  /**
   * Enforces the schema the caller asked for in the snapshot. Without this the
   * provider's `strict` flag would be a request-only hint, and a caller parsing
   * the text would receive whatever the model produced.
   */
  #assertStructuredOutput(textItems: readonly CompletedTextItem[]): void {
    const schema = this.#request.snapshot.model.outputSchema;
    if (schema === null) return;
    const text = textItems.map((item) => item.text).join("");
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(text) as JsonValue;
    } catch {
      throw this.#outputValidation("structured_output_invalid_json");
    }
    if (findJsonSchemaMismatch(schema, parsed) !== null) {
      // The mismatch path is deliberately not part of the failure: collector
      // errors are re-sanitized into a fixed message so provider text can never
      // reach a domain failure, and the code has to stay a stable token.
      throw this.#outputValidation("structured_output_mismatch");
    }
  }

  #appendText(
    event: Extract<ModelStreamEvent, { type: "output_text.delta" | "reasoning_summary.delta" }>,
    items: Map<string, TextState>,
    kind: "reasoning" | "text",
  ): void {
    const state = this.#getOrCreateTextState(event.providerItemId, items, kind);
    if (state.done) {
      throw this.#protocol("output_item_already_done");
    }
    state.sawDelta = true;
    state.chunks.push(event.delta);
    this.#consumeTextBytes(kind, state.utf8.append(event.delta));
  }

  #finishText(
    event: Extract<ModelStreamEvent, { type: "output_text.done" | "reasoning_summary.done" }>,
    items: Map<string, TextState>,
    kind: "reasoning" | "text",
  ): void {
    const state = this.#getOrCreateTextState(event.providerItemId, items, kind);
    if (state.done) {
      throw this.#protocol("output_item_already_done");
    }
    if (state.sawDelta) {
      this.#consumeTextBytes(kind, state.utf8.finish());
      if (state.chunks.join("") !== event.text) {
        throw this.#protocol("output_item_reconciliation_failed");
      }
    } else {
      this.#consumeTextBytes(kind, textEncoder.encode(event.text).byteLength);
    }
    state.done = true;
    state.finalText = event.text;
  }

  #getOrCreateTextState(
    providerItemId: string,
    items: Map<string, TextState>,
    kind: "reasoning" | "text",
  ): TextState {
    const existing = items.get(providerItemId);
    if (existing) {
      return existing;
    }
    this.#claimSemanticItemId(providerItemId, kind);
    const state: TextState = {
      providerItemId,
      chunks: [],
      utf8: new Utf8Accumulator(),
      sawDelta: false,
      done: false,
      finalText: null,
    };
    items.set(providerItemId, state);
    return state;
  }

  #consumeTextBytes(kind: "reasoning" | "text", bytes: number): void {
    if (kind === "text") {
      this.#textBytes += bytes;
      if (this.#textBytes > this.#request.limits.maxTextBytes) {
        throw this.#outputValidation("text_bytes_exceeded");
      }
      return;
    }
    this.#reasoningBytes += bytes;
    if (this.#reasoningBytes > this.#request.limits.maxReasoningSummaryBytes) {
      throw this.#outputValidation("reasoning_summary_bytes_exceeded");
    }
  }

  #finalizeOpenTextItems(): void {
    for (const state of this.#textItems.values()) {
      if (!state.done) {
        this.#consumeTextBytes("text", state.utf8.finish());
        state.finalText = state.chunks.join("");
        state.done = true;
      }
    }
    for (const state of this.#reasoningItems.values()) {
      if (!state.done) {
        this.#consumeTextBytes("reasoning", state.utf8.finish());
        state.finalText = state.chunks.join("");
        state.done = true;
      }
    }
  }

  #startToolCall(event: Extract<ModelStreamEvent, { type: "tool_call.started" }>): void {
    this.#requireCapability(
      this.#request.snapshot.model.capabilities.toolCalls,
      "tool_calls_not_supported",
    );
    if (this.#toolCalls.has(event.providerItemId)) {
      throw this.#protocol("duplicate_tool_item_id");
    }
    if (!this.#request.snapshot.model.capabilities.parallelToolCalls && this.#toolCalls.size > 0) {
      throw this.#protocol("parallel_tool_calls_not_supported");
    }
    this.#claimSemanticItemId(event.providerItemId, "tool");
    if (this.#toolCallIds.has(event.providerCallId)) {
      throw this.#protocol("duplicate_tool_call_id");
    }
    if (this.#toolOutputIndexes.has(event.providerOutputIndex)) {
      throw this.#protocol("duplicate_provider_output_index");
    }
    if (this.#toolCalls.size >= this.#request.limits.maxToolCalls) {
      throw this.#outputValidation("tool_call_limit_exceeded");
    }
    this.#toolCallIds.add(event.providerCallId);
    this.#toolOutputIndexes.add(event.providerOutputIndex);
    this.#toolCalls.set(event.providerItemId, {
      providerItemId: event.providerItemId,
      providerCallId: event.providerCallId,
      providerOutputIndex: event.providerOutputIndex,
      name: event.name,
      chunks: [],
      utf8: new Utf8Accumulator(),
      sawDelta: false,
      done: false,
      argumentsJson: null,
    });
  }

  #appendToolArguments(
    event: Extract<ModelStreamEvent, { type: "tool_call.arguments_delta" }>,
  ): void {
    this.#requireCapability(
      this.#request.snapshot.model.capabilities.toolCalls,
      "tool_calls_not_supported",
    );
    const state = this.#toolCalls.get(event.providerItemId);
    if (!state) {
      throw this.#protocol("tool_call_not_started");
    }
    if (state.done) {
      throw this.#protocol("tool_call_already_done");
    }
    state.sawDelta = true;
    state.chunks.push(event.delta);
    state.utf8.append(event.delta);
    if (state.utf8.bytes > this.#request.limits.maxToolArgumentsBytes) {
      throw this.#outputValidation("tool_arguments_bytes_exceeded");
    }
  }

  #finishToolCall(event: Extract<ModelStreamEvent, { type: "tool_call.done" }>): void {
    this.#requireCapability(
      this.#request.snapshot.model.capabilities.toolCalls,
      "tool_calls_not_supported",
    );
    const state = this.#toolCalls.get(event.providerItemId);
    if (!state) {
      throw this.#protocol("tool_call_not_started");
    }
    if (state.done) {
      throw this.#protocol("tool_call_already_done");
    }
    if (
      state.providerCallId !== event.providerCallId ||
      state.providerOutputIndex !== event.providerOutputIndex ||
      state.name !== event.name
    ) {
      throw this.#protocol("tool_call_identity_mismatch");
    }
    if (state.sawDelta) {
      state.utf8.finish();
      if (state.utf8.bytes > this.#request.limits.maxToolArgumentsBytes) {
        throw this.#outputValidation("tool_arguments_bytes_exceeded");
      }
      if (state.chunks.join("") !== event.argumentsJson) {
        throw this.#protocol("tool_arguments_reconciliation_failed");
      }
    } else if (
      textEncoder.encode(event.argumentsJson).byteLength >
      this.#request.limits.maxToolArgumentsBytes
    ) {
      throw this.#outputValidation("tool_arguments_bytes_exceeded");
    }
    try {
      JSON.parse(event.argumentsJson);
    } catch {
      throw this.#outputValidation("malformed_tool_arguments");
    }
    state.done = true;
    state.argumentsJson = event.argumentsJson;
  }

  #acceptOpaqueState(
    event: Extract<ModelStreamEvent, { type: "provider_opaque_state" }>,
    eventBytes: number,
  ): void {
    this.#requireCapability(
      this.#request.snapshot.model.capabilities.providerOpaqueState,
      "provider_opaque_state_not_supported",
    );
    if (event.provider !== this.#request.snapshot.model.provider) {
      throw this.#protocol("opaque_state_provider_mismatch");
    }
    if (event.compatibilityKey !== this.#request.snapshot.model.opaqueStateCompatibilityKey) {
      throw this.#protocol("opaque_state_compatibility_mismatch");
    }
    if (this.#opaqueItemIds.has(event.providerItemId)) {
      throw this.#protocol("duplicate_opaque_state_item_id");
    }
    const semanticKind = this.#semanticItemKinds.get(event.providerItemId);
    if (semanticKind && semanticKind !== "reasoning") {
      throw this.#protocol("duplicate_output_item_id");
    }
    if (this.#opaqueStateItems.length >= this.#request.limits.maxOpaqueStateItems) {
      throw this.#outputValidation("opaque_state_item_limit_exceeded");
    }
    if (eventBytes > this.#request.limits.maxOpaqueStateBytes) {
      throw this.#outputValidation("opaque_state_bytes_exceeded");
    }
    this.#totalOpaqueBytes += eventBytes;
    if (this.#totalOpaqueBytes > this.#request.limits.maxTotalOpaqueStateBytes) {
      throw this.#outputValidation("total_opaque_state_bytes_exceeded");
    }
    this.#opaqueItemIds.add(event.providerItemId);
    this.#opaqueStateItems.push({
      providerItemId: event.providerItemId,
      provider: event.provider,
      compatibilityKey: event.compatibilityKey,
      payloadVersion: event.payloadVersion,
      payload: event.payload,
    });
  }

  #claimSemanticItemId(providerItemId: string, kind: "reasoning" | "text" | "tool"): void {
    const existing = this.#semanticItemKinds.get(providerItemId);
    if (
      (existing && existing !== kind) ||
      (this.#opaqueItemIds.has(providerItemId) && kind !== "reasoning")
    ) {
      throw this.#protocol("duplicate_output_item_id");
    }
    this.#semanticItemKinds.set(providerItemId, kind);
  }

  #assertResponseId(responseId: string): void {
    if (responseId !== this.#responseId) {
      throw this.#protocol("response_id_mismatch");
    }
  }

  #assertFailureRequestId(failure: ModelProviderFailure): void {
    if (
      "requestId" in failure &&
      failure.requestId !== null &&
      this.#requestId !== null &&
      failure.requestId !== this.#requestId
    ) {
      throw this.#protocol("failure_request_id_mismatch");
    }
  }

  #requireCapability(enabled: boolean, code: string): void {
    if (!enabled) {
      throw this.#protocol(code);
    }
  }

  #protocol(code: string): ModelProviderError {
    return collectorError("protocol", code, this.#requestId);
  }

  #outputValidation(code: string): ModelProviderError {
    return collectorError("output_validation", code, this.#requestId);
  }
}

function boundedEventBytes(
  event: ModelStreamEvent,
  maxBytes: number,
  requestId: string | null,
): number {
  return boundedJsonBytes(
    event,
    maxBytes,
    () => outputValidationError("event_bytes_exceeded", requestId),
  );
}

function collectorError(
  kind: "output_validation" | "protocol",
  code: string,
  requestId: string | null,
): ModelProviderError {
  return new ModelProviderError(`Model response ${kind} failed: ${code}`, {
    kind,
    code,
    requestId,
  });
}

function outputValidationError(code: string, requestId: string | null): ModelProviderError {
  return collectorError("output_validation", code, requestId);
}

function abortedError(): ModelProviderError {
  return new ModelProviderError("Model response collection aborted", { kind: "aborted" });
}

function streamFailedError(requestId: string | null): ModelProviderError {
  return new ModelProviderError("Model provider stream failed", {
    kind: "stream_failed",
    providerCode: null,
    requestId,
  });
}

function abortWithoutThrow(controller: AbortController, reason?: unknown): void {
  try {
    if (!controller.signal.aborted) {
      controller.abort(reason);
    }
  } catch {
    // Cleanup failures never replace the primary collection failure.
  }
}

function classifyProviderError(error: unknown, requestId: string | null): ModelProviderError {
  try {
    if (types.isProxy(error)) {
      return streamFailedError(requestId);
    }
    if (error instanceof ModelProviderError) {
      return sanitizeProviderError(error, requestId);
    }
  } catch {
    return streamFailedError(requestId);
  }
  return streamFailedError(requestId);
}

function sanitizeProviderError(
  error: ModelProviderError,
  requestId: string | null,
): ModelProviderError {
  let failure: ModelProviderFailure;
  try {
    failure = parseFailure(error.failure);
  } catch {
    return streamFailedError(requestId);
  }
  if (
    "requestId" in failure &&
    failure.requestId !== null &&
    requestId !== null &&
    failure.requestId !== requestId
  ) {
    return collectorError("protocol", "failure_request_id_mismatch", requestId);
  }
  return new ModelProviderError("Model provider request failed", failure);
}

function waitWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => undefined);
    return Promise.reject(abortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
