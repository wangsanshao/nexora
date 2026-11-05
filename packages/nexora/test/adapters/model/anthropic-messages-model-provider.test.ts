import { describe, expect, it } from "vitest";
import { APIError, APIConnectionError, APIUserAbortError } from "@anthropic-ai/sdk";

import {
  AnthropicMessagesModelProvider,
  anthropicOpaqueCompatibilityKey,
  anthropicOpaquePayloadVersion,
  buildMessagesRequest,
  type AnthropicMessagesStreamClient,
} from "../../../src/adapters/model/anthropic-messages-model-provider.js";
import { ModelProviderError, createModelRequest, type ModelRequest, type ModelStreamEvent } from "../../../src/ports/model-provider.js";
import { parseStepSnapshot, STORED_STEP_SNAPSHOT_LIMITS } from "../../../src/domain/step-snapshot.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";

function client(events: readonly unknown[], requestId: string | null = "req-msg"): AnthropicMessagesStreamClient {
  return {
    async stream() {
      return { requestId, events: (async function* () { for (const event of events) yield event; })() };
    },
  };
}

function provider(streamClient: AnthropicMessagesStreamClient, capabilities = {}) {
  return new AnthropicMessagesModelProvider({
    id: "anthropic",
    model: "claude-sonnet",
    client: streamClient,
    capabilities,
  });
}

async function collect(target: AnthropicMessagesModelProvider, request: ModelRequest = requestFixture()): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of target.sample(request, new AbortController().signal)) events.push(event);
  return events;
}

const start = { type: "message_start", message: { id: "msg-1", usage: { input_tokens: 7 } } };
const stop = { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } };

describe("Anthropic Messages adapter", () => {
  it("resolves with opaque state enabled and structured output refused", async () => {
    const resolved = await provider(client([])).resolveModel("claude-sonnet");
    expect(resolved).toMatchObject({
      provider: "anthropic",
      model: "claude-sonnet",
      opaqueStateCompatibilityKey: anthropicOpaqueCompatibilityKey,
    });
    expect(resolved.capabilities).toMatchObject({ structuredOutput: false, providerOpaqueState: true, imageInput: true });
    expect(() => provider(client([]), { structuredOutput: true })).toThrow(/structured output/);
  });

  it("maps text, tool use, usage and completion", async () => {
    const events = await collect(provider(client([
      start,
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hel" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu-1", name: "read_file", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"path\":" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"a\"}" } },
      { type: "content_block_stop", index: 1 },
      stop,
      { type: "message_stop" },
    ])));

    expect(events).toEqual([
      { type: "response.started", responseId: "msg-1", requestId: "req-msg" },
      { type: "output_text.delta", providerItemId: "msg-1-text-0", delta: "hel" },
      { type: "output_text.delta", providerItemId: "msg-1-text-0", delta: "lo" },
      { type: "output_text.done", providerItemId: "msg-1-text-0", text: "hello" },
      {
        type: "tool_call.started",
        providerItemId: "msg-1-tool_use-1",
        providerCallId: "toolu-1",
        providerOutputIndex: 1,
        name: "read_file",
      },
      { type: "tool_call.arguments_delta", providerItemId: "msg-1-tool_use-1", delta: "{\"path\":" },
      { type: "tool_call.arguments_delta", providerItemId: "msg-1-tool_use-1", delta: "\"a\"}" },
      {
        type: "tool_call.done",
        providerItemId: "msg-1-tool_use-1",
        providerCallId: "toolu-1",
        providerOutputIndex: 1,
        name: "read_file",
        argumentsJson: "{\"path\":\"a\"}",
      },
      {
        type: "usage",
        usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10, cachedInputTokens: null, reasoningOutputTokens: null },
        serviceTier: null,
      },
      { type: "response.completed", responseId: "msg-1" },
    ]);
  });

  it("turns a signed thinking block into replayable opaque state", async () => {
    const events = await collect(provider(client([
      start,
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "pondering" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-1" } },
      { type: "content_block_stop", index: 0 },
      stop,
    ])));

    expect(events).toContainEqual({
      type: "provider_opaque_state",
      providerItemId: "msg-1-thinking-0",
      provider: "anthropic",
      compatibilityKey: anthropicOpaqueCompatibilityKey,
      payloadVersion: anthropicOpaquePayloadVersion,
      payload: { thinking: "pondering", signature: "sig-1" },
    });
  });

  it("drops an unsigned thinking block instead of claiming it is replayable", async () => {
    const events = await collect(provider(client([
      start,
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "unsigned" } },
      { type: "content_block_stop", index: 0 },
      stop,
    ])));
    expect(events.some((event) => event.type === "provider_opaque_state")).toBe(false);
  });

  it("reports a max_tokens stop as an incomplete response", async () => {
    const events = await collect(provider(client([
      start,
      { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 8 } },
    ])));
    expect(events.at(-1)).toEqual({
      type: "response.failed",
      responseId: "msg-1",
      failure: { kind: "incomplete", reason: "max_tokens", requestId: "req-msg" },
    });
  });

  it("maps SDK failures onto provider failures", async () => {
    const cases: Array<[unknown, unknown]> = [
      [APIError.generate(429, { error: { type: "rate_limit" } }, "slow", new Headers()), { kind: "http", status: 429, retryable: true }],
      [new APIConnectionError({ message: "down" }), { kind: "transport", retryable: true }],
      [new APIUserAbortError(), { kind: "aborted" }],
    ];
    for (const [error, expected] of cases) {
      const target = provider({ async stream() { throw error; } });
      const caught = await collect(target).catch((failure: unknown) => failure);
      expect(caught).toBeInstanceOf(ModelProviderError);
      expect((caught as ModelProviderError).failure).toMatchObject(expected as Record<string, unknown>);
    }
  });

  it("builds system, image, tool and thinking blocks from the request", () => {
    const base = requestFixture();
    const snapshot = parseStepSnapshot({
      ...base.snapshot,
      model: { ...base.snapshot.model, capabilities: { ...base.snapshot.model.capabilities, imageInput: true } },
    }, STORED_STEP_SNAPSHOT_LIMITS);
    const withImage = createModelRequest({
      ...base,
      snapshot,
      input: [{
        ...base.input[0],
        images: [{ mediaType: "image/png", width: 1, height: 1, detail: "low", sizeBytes: 1, base64: "AA==" }],
      }],
    });
    const params = buildMessagesRequest("claude-sonnet", withImage, {
      toolCalls: true,
      parallelToolCalls: true,
      reasoningSummaries: false,
      providerOpaqueState: true,
      structuredOutput: false,
      imageInput: true,
    });
    const serialized = JSON.stringify(params);
    expect(serialized).toContain("\"type\":\"image\"");
    expect(serialized).toContain("\"media_type\":\"image/png\"");
    expect(params["max_tokens"]).toBeGreaterThan(0);
    expect(serialized).not.toContain("response_format");
  });
});
