import { describe, expect, it } from "vitest";
import { APIError, APIConnectionError, APIUserAbortError } from "openai";

import {
  OpenAiChatModelProvider,
  buildChatRequest,
  type OpenAiChatStreamClient,
} from "../../../src/adapters/model/openai-chat-model-provider.js";
import { ModelProviderError, type ModelRequest, type ModelStreamEvent } from "../../../src/ports/model-provider.js";
import { modelItemId, toolCallId } from "../../../src/domain/model.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";

function client(chunks: readonly unknown[], requestId: string | null = "req-chat"): OpenAiChatStreamClient {
  return {
    async stream() {
      return { requestId, chunks: (async function* () { for (const chunk of chunks) yield chunk; })() };
    },
  };
}

function provider(streamClient: OpenAiChatStreamClient, capabilities = {}) {
  return new OpenAiChatModelProvider({
    id: "deepseek",
    model: "deepseek-chat",
    client: streamClient,
    capabilities: { toolCalls: true, structuredOutput: true, imageInput: true, ...capabilities },
  });
}

async function events(target: OpenAiChatModelProvider, request: ModelRequest = requestFixture(), signal = new AbortController().signal): Promise<ModelStreamEvent[]> {
  const collected: ModelStreamEvent[] = [];
  for await (const event of target.sample(request, signal)) collected.push(event);
  return collected;
}

async function failure(target: OpenAiChatModelProvider): Promise<ModelProviderError> {
  try {
    await events(target);
  } catch (error) {
    expect(error).toBeInstanceOf(ModelProviderError);
    return error as ModelProviderError;
  }
  throw new Error("expected a ModelProviderError");
}

describe("OpenAI Chat Completions adapter", () => {
  it("resolves with a provider-scoped key for reasoning replay", async () => {
    const resolved = await provider(client([])).resolveModel("deepseek-chat");
    expect(resolved).toMatchObject({
      provider: "deepseek",
      model: "deepseek-chat",
      opaqueStateCompatibilityKey: "openai-chat:deepseek:reasoning-content:v1",
    });
    expect(resolved.capabilities.providerOpaqueState).toBe(true);

    const narrowed = await provider(client([]), { providerOpaqueState: false }).resolveModel("deepseek-chat");
    expect(narrowed.capabilities.providerOpaqueState).toBe(false);
    expect(narrowed.opaqueStateCompatibilityKey).toBeNull();
  });

  it("maps text deltas, usage and completion onto neutral events", async () => {
    const stream = provider(client([
      { id: "chat-1", choices: [{ delta: { content: "hel" }, finish_reason: null }] },
      { id: "chat-1", choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] },
      { id: "chat-1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    ]));

    expect(await events(stream)).toEqual([
      { type: "response.started", responseId: "chat-1", requestId: "req-chat" },
      { type: "output_text.delta", providerItemId: "chat-1-text", delta: "hel" },
      { type: "output_text.delta", providerItemId: "chat-1-text", delta: "lo" },
      { type: "output_text.done", providerItemId: "chat-1-text", text: "hello" },
      {
        type: "usage",
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, cachedInputTokens: null, reasoningOutputTokens: null },
        serviceTier: null,
      },
      { type: "response.completed", responseId: "chat-1" },
    ]);
  });

  it("assembles tool calls split across chunks", async () => {
    const stream = provider(client([
      { id: "chat-2", choices: [{ delta: { tool_calls: [{ index: 0, id: "call-a", function: { name: "read_file", arguments: "{\"pa" } }] }, finish_reason: null }] },
      { id: "chat-2", choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "th\":\"a\"}" } }] }, finish_reason: "tool_calls" }] },
    ]));

    expect(await events(stream)).toEqual([
      { type: "response.started", responseId: "chat-2", requestId: "req-chat" },
      {
        type: "tool_call.started",
        providerItemId: "chat-2-call-0",
        providerCallId: "call-a",
        providerOutputIndex: 0,
        name: "read_file",
      },
      { type: "tool_call.arguments_delta", providerItemId: "chat-2-call-0", delta: "{\"pa" },
      { type: "tool_call.arguments_delta", providerItemId: "chat-2-call-0", delta: "th\":\"a\"}" },
      {
        type: "tool_call.done",
        providerItemId: "chat-2-call-0",
        providerCallId: "call-a",
        providerOutputIndex: 0,
        name: "read_file",
        argumentsJson: "{\"path\":\"a\"}",
      },
      {
        type: "provider_opaque_state",
        providerItemId: "chat-2-reasoning",
        provider: "deepseek",
        compatibilityKey: "openai-chat:deepseek:reasoning-content:v1",
        payloadVersion: 1,
        payload: { reasoning: "" },
      },
      { type: "response.completed", responseId: "chat-2" },
    ]);
  });

  it("reports a truncated answer as an incomplete response", async () => {
    const stream = provider(client([
      { id: "chat-3", choices: [{ delta: { content: "部分" }, finish_reason: "length" }] },
    ]));
    expect(await events(stream)).toEqual([
      { type: "response.started", responseId: "chat-3", requestId: "req-chat" },
      { type: "output_text.delta", providerItemId: "chat-3-text", delta: "部分" },
      { type: "output_text.done", providerItemId: "chat-3-text", text: "部分" },
      { type: "response.failed", responseId: "chat-3", failure: { kind: "incomplete", reason: "length", requestId: "req-chat" } },
    ]);
  });

  it("maps SDK errors onto provider failures", async () => {
    const rateLimited = provider({
      async stream() {
        throw APIError.generate(429, { error: { code: "rate_limit_exceeded" } }, "slow down", new Headers({ "retry-after": "2" }));
      },
    });
    const error = await failure(rateLimited);
    expect(error.failure).toMatchObject({ kind: "http", status: 429, retryable: true, retryAfterMs: 2_000 });

    const offline = provider({ async stream() { throw new APIConnectionError({ message: "down" }); } });
    expect((await failure(offline)).failure).toEqual({ kind: "transport", retryable: true });

    const aborted = provider({ async stream() { throw new APIUserAbortError(); } });
    expect((await failure(aborted)).failure).toEqual({ kind: "aborted" });
  });

  it("builds chat params from the snapshot and drops what the wire cannot carry", () => {
    const base = requestFixture();
    const params = buildChatRequest("deepseek-chat", base, {
      toolCalls: true,
      parallelToolCalls: true,
      reasoningSummaries: false,
      providerOpaqueState: false,
      structuredOutput: true,
      imageInput: true,
    });

    expect(params).toMatchObject({ model: "deepseek-chat", stream: true, stream_options: { include_usage: true } });
    expect(JSON.stringify(params)).not.toContain("reasoning");
    expect(Array.isArray(params["messages"])).toBe(true);
  });

  it("carries vendor reasoning back as opaque state", async () => {
    const stream = provider(client([
      { id: "chat-4", choices: [{ delta: { reasoning_content: "thinking" }, finish_reason: null }] },
      { id: "chat-4", choices: [{ delta: { reasoning_content: " hard" }, finish_reason: null }] },
      { id: "chat-4", choices: [{ delta: { tool_calls: [{ index: 0, id: "call-a", function: { name: "read_file", arguments: "{}" } }] }, finish_reason: "tool_calls" }] },
    ]));

    expect(await events(stream)).toContainEqual({
      type: "provider_opaque_state",
      providerItemId: "chat-4-reasoning",
      provider: "deepseek",
      compatibilityKey: "openai-chat:deepseek:reasoning-content:v1",
      payloadVersion: 1,
      payload: { reasoning: "thinking hard" },
    });
  });

  it("still records the field when a tool-call response carries no reasoning", async () => {
    const stream = provider(client([
      { id: "chat-5", choices: [{ delta: { tool_calls: [{ index: 0, id: "call-a", function: { name: "read_file", arguments: "{}" } }] }, finish_reason: "tool_calls" }] },
    ]));

    expect(await events(stream)).toContainEqual({
      type: "provider_opaque_state",
      providerItemId: "chat-5-reasoning",
      provider: "deepseek",
      compatibilityKey: "openai-chat:deepseek:reasoning-content:v1",
      payloadVersion: 1,
      payload: { reasoning: "" },
    });
  });

  it("replays reasoning on the assistant message that carries the tool calls", () => {
    const params = buildChatRequest("deepseek-chat", requestFixture({
      input: [
        { type: "user_message", itemId: modelItemId("user-1"), text: "List the files" },
        { type: "assistant_message", itemId: modelItemId("assistant-1"), text: "Let me look." },
        {
          type: "tool_call",
          itemId: modelItemId("call-item-1"),
          callId: toolCallId("call-1"),
          callIndex: 0,
          name: "list_files",
          argumentsJson: "{\"path\":\".\"}",
        },
        {
          type: "provider_opaque_state",
          itemId: modelItemId("opaque-1"),
          providerItemId: "response-1-reasoning",
          provider: "scripted",
          compatibilityKey: "scripted-model:v1",
          payloadVersion: 1,
          payload: { reasoning: "because" },
        },
        {
          type: "tool_output",
          itemId: modelItemId("tool-output-1"),
          callId: toolCallId("call-1"),
          status: "ok",
          output: "a.txt",
        },
      ],
    }), chatCapabilities);

    expect(params["messages"]).toEqual([
      { role: "developer", content: "Keep changes focused." },
      { role: "user", content: "List the files" },
      {
        role: "assistant",
        content: "Let me look.",
        tool_calls: [{ id: "call-1", type: "function", function: { name: "list_files", arguments: "{\"path\":\".\"}" } }],
        reasoning_content: "because",
      },
      { role: "tool", tool_call_id: "call-1", content: "a.txt" },
    ]);
  });

  it("omits tools and structured output when the model cannot deliver them", () => {
    const params = buildChatRequest("plain-model", requestFixture(), {
      toolCalls: false,
      parallelToolCalls: false,
      reasoningSummaries: false,
      providerOpaqueState: false,
      structuredOutput: false,
      imageInput: false,
    });
    expect(params).not.toHaveProperty("tools");
    expect(params).not.toHaveProperty("response_format");
  });

  it("merges response text into the assistant message that carries the tool calls", () => {
    const params = buildChatRequest("deepseek-chat", toolRoundFixture(), chatCapabilities);
    expect(params["messages"]).toEqual([
      { role: "developer", content: "Keep changes focused." },
      { role: "user", content: "List the files" },
      {
        role: "assistant",
        content: "Let me look.",
        tool_calls: [{ id: "call-1", type: "function", function: { name: "list_files", arguments: "{\"path\":\".\"}" } }],
      },
      { role: "tool", tool_call_id: "call-1", content: "a.txt" },
    ]);
  });

  it("leaves a text-only assistant turn as a plain message", () => {
    const params = buildChatRequest("deepseek-chat", requestFixture({
      input: [
        { type: "user_message", itemId: modelItemId("user-1"), text: "Hi" },
        { type: "assistant_message", itemId: modelItemId("assistant-1"), text: "Hello" },
        { type: "user_message", itemId: modelItemId("user-2"), text: "Again" },
      ],
    }), chatCapabilities);
    expect(params["messages"]).toEqual([
      { role: "developer", content: "Keep changes focused." },
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
      { role: "user", content: "Again" },
    ]);
  });
});

const chatCapabilities = {
  toolCalls: true,
  parallelToolCalls: true,
  reasoningSummaries: false,
  providerOpaqueState: false,
  structuredOutput: true,
  imageInput: true,
} as const;

/** One completed tool round: prose, the call, its result, and the follow-up. */
function toolRoundFixture(): ModelRequest {
  return requestFixture({
    input: [
      { type: "user_message", itemId: modelItemId("user-1"), text: "List the files" },
      { type: "assistant_message", itemId: modelItemId("assistant-1"), text: "Let me look." },
      {
        type: "tool_call",
        itemId: modelItemId("call-item-1"),
        callId: toolCallId("call-1"),
        callIndex: 0,
        name: "list_files",
        argumentsJson: "{\"path\":\".\"}",
      },
      {
        type: "tool_output",
        itemId: modelItemId("tool-output-1"),
        callId: toolCallId("call-1"),
        status: "ok",
        output: "a.txt",
      },
    ],
  });
}
