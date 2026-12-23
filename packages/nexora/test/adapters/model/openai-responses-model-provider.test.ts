import { describe, expect, it } from "vitest";

import {
  HANDLED_OPENAI_EVENT_TYPES,
  OpenAiResponsesModelProvider,
  mapOpenAiResponsesEvent,
  type OpenAiResponsesMappingContext,
  type OpenAiResponsesRawEvent,
} from "../../../src/adapters/model/openai-responses-model-provider.js";
import { collectCompletedModelResponse } from "../../../src/application/agent/model-response-collector.js";
import { modelItemId } from "../../../src/domain/model.js";
import { parseStepSnapshot } from "../../../src/domain/step-snapshot.js";
import { createModelRequest, ModelProviderError, type ModelStreamEvent } from "../../../src/ports/model-provider.js";
import { createStepSnapshotInput, TEST_STEP_SNAPSHOT_LIMITS } from "../../fixtures/step-snapshot-fixture.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";

const mappingContext: OpenAiResponsesMappingContext = {
  opaqueStateCompatibilityKey: "openai:gpt-test:responses",
  requestId: "req-header",
  providerOpaqueStateEnabled: true,
};

function map(event: OpenAiResponsesRawEvent, context: OpenAiResponsesMappingContext = mappingContext) {
  return mapOpenAiResponsesEvent(event, context);
}

function streamOf(events: readonly OpenAiResponsesRawEvent[], requestId: string | null = null) {
  return {
    async stream() {
      return {
        status: 200,
        requestId,
        retryAfterMs: null,
        events: (async function* () {
          yield* events;
        })(),
      };
    },
  };
}

function openAiRequest(providerOpaqueState = false) {
  const base = requestFixture({ capabilities: { providerOpaqueState } });
  const source = createStepSnapshotInput({ itemIds: [modelItemId("user-1")] });
  return createModelRequest({
    ...base,
    snapshot: parseStepSnapshot(
      {
        ...source,
        model: {
          ...source.model,
          provider: "openai",
          model: "gpt-test",
          capabilities: {
            toolCalls: true,
            parallelToolCalls: true,
            reasoningSummaries: true,
            providerOpaqueState,
            structuredOutput: false,
          },
          opaqueStateCompatibilityKey: providerOpaqueState ? "openai:gpt-test:responses" : null,
        },
      },
      TEST_STEP_SNAPSHOT_LIMITS,
    ),
  });
}

describe("mapOpenAiResponsesEvent", () => {
  it("reads the response id from the nested response object", () => {
    expect(map({ type: "response.created", response: { id: "resp-1" } })).toEqual({
      type: "response.started",
      responseId: "resp-1",
      requestId: "req-header",
    });
  });

  it("fails closed instead of inventing a response id", () => {
    expect(() => map({ type: "response.created", response: {} })).toThrow(ModelProviderError);
  });

  it("starts a tool call from output_item.added", () => {
    expect(
      map({
        type: "response.output_item.added",
        output_index: 1,
        item: { type: "function_call", id: "fc-1", call_id: "call-1", name: "read_file", arguments: "" },
      }),
    ).toEqual({
      type: "tool_call.started",
      providerItemId: "fc-1",
      providerCallId: "call-1",
      providerOutputIndex: 1,
      name: "read_file",
    });
  });

  it("ignores non-call items", () => {
    expect(
      map({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg-1" } }),
    ).toBeNull();
  });

  it("completes a tool call only on output_item.done", () => {
    expect(
      map({
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc-1",
          call_id: "call-1",
          name: "read_file",
          arguments: '{"path":"a.ts"}',
        },
      }),
    ).toEqual({
      type: "tool_call.done",
      providerItemId: "fc-1",
      providerCallId: "call-1",
      providerOutputIndex: 0,
      name: "read_file",
      argumentsJson: '{"path":"a.ts"}',
    });
    expect(
      map({
        type: "response.function_call_arguments.done",
        item_id: "fc-1",
        call_id: "call-1",
        output_index: 0,
        name: "read_file",
        arguments: "{}",
      }),
    ).toBeNull();
  });

  it("turns a finished reasoning item into opaque state", () => {
    expect(
      map({
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "reasoning", id: "rs-1", encrypted_content: "ciphertext", summary: [] },
      }),
    ).toEqual({
      type: "provider_opaque_state",
      providerItemId: "rs-1",
      provider: "openai",
      compatibilityKey: "openai:gpt-test:responses",
      payloadVersion: 1,
      payload: { encrypted_content: "ciphertext" },
    });
  });

  it("drops opaque state when the model does not support it", () => {
    expect(
      map(
        {
          type: "response.output_item.done",
          output_index: 0,
          item: { type: "reasoning", id: "rs-1", encrypted_content: "ciphertext" },
        },
        { ...mappingContext, providerOpaqueStateEnabled: false, opaqueStateCompatibilityKey: null },
      ),
    ).toBeNull();
  });

  it("keeps summary parts apart by summary index", () => {
    const first = map({
      type: "response.reasoning_summary_text.delta",
      item_id: "rs-1",
      summary_index: 0,
      delta: "a",
    });
    const second = map({
      type: "response.reasoning_summary_text.delta",
      item_id: "rs-1",
      summary_index: 1,
      delta: "b",
    });

    expect(first).toEqual({ type: "reasoning_summary.delta", providerItemId: "rs-1:0", delta: "a" });
    expect(second).toEqual({ type: "reasoning_summary.delta", providerItemId: "rs-1:1", delta: "b" });
  });

  it("emits usage before completion", () => {
    const mapped = map({
      type: "response.completed",
      response: {
        id: "resp-1",
        status: "completed",
        service_tier: "default",
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          input_tokens_details: { cached_tokens: 4 },
          output_tokens_details: { reasoning_tokens: 3 },
        },
      },
    });

    expect(mapped).toEqual([
      {
        type: "usage",
        serviceTier: "default",
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          cachedInputTokens: 4,
          reasoningOutputTokens: 3,
        },
      },
      { type: "response.completed", responseId: "resp-1" },
    ]);
  });

  it("maps a standalone response.usage event with cached and reasoning token details", () => {
    expect(
      map({
        type: "response.usage",
        service_tier: "flex",
        input_tokens: 30,
        output_tokens: 7,
        total_tokens: 37,
        input_cached_tokens: 12,
        reasoning_tokens: 4,
      }),
    ).toEqual({
      type: "usage",
      serviceTier: "flex",
      usage: {
        inputTokens: 30,
        outputTokens: 7,
        totalTokens: 37,
        cachedInputTokens: 12,
        reasoningOutputTokens: 4,
      },
    });
  });

  it("reads the camelCase aliases of a standalone usage event", () => {
    expect(
      map({
        type: "usage",
        inputTokens: 3,
        outputTokens: 2,
        totalTokens: 5,
        cachedInputTokens: 1,
        reasoningOutputTokens: 2,
      }),
    ).toEqual({
      type: "usage",
      serviceTier: null,
      usage: {
        inputTokens: 3,
        outputTokens: 2,
        totalTokens: 5,
        cachedInputTokens: 1,
        reasoningOutputTokens: 2,
      },
    });
  });

  it("completes without usage when the provider omits it", () => {
    expect(map({ type: "response.completed", response: { id: "resp-1" } })).toEqual({
      type: "response.completed",
      responseId: "resp-1",
    });
  });

  it("rejects a completed response whose status is not completed", () => {
    const mapped = map({
      type: "response.completed",
      response: { id: "resp-1", status: "incomplete" },
    });

    expect(mapped).toEqual({
      type: "response.failed",
      responseId: "resp-1",
      failure: { kind: "protocol", code: "unexpected_response_status", requestId: "req-header" },
    });
  });

  it("reads incomplete reasons and failure codes from the nested response", () => {
    expect(
      map({
        type: "response.incomplete",
        response: { id: "resp-1", incomplete_details: { reason: "max_output_tokens" } },
      }),
    ).toEqual({
      type: "response.failed",
      responseId: "resp-1",
      failure: { kind: "incomplete", reason: "max_output_tokens", requestId: "req-header" },
    });
    expect(
      map({
        type: "response.failed",
        response: { id: "resp-1", error: { code: "server_error", message: "echoed prompt" } },
      }),
    ).toEqual({
      type: "response.failed",
      responseId: "resp-1",
      failure: { kind: "stream_failed", providerCode: "server_error", requestId: "req-header" },
    });
  });

  it("throws on a stream-level error instead of inventing a response id", () => {
    let captured: unknown;
    try {
      map({ type: "error", code: "server_error" });
    } catch (error) {
      captured = error;
    }

    expect(captured).toBeInstanceOf(ModelProviderError);
    expect((captured as ModelProviderError).failure).toEqual({
      kind: "stream_failed",
      providerCode: "server_error",
      requestId: "req-header",
    });
  });

  it("ignores unknown event types", () => {
    expect(map({ type: "response.something_new" })).toBeNull();
    expect(map({})).toBeNull();
  });

  it("ignores hosted web_search_call events, output items and annotations", () => {
    const events: readonly OpenAiResponsesRawEvent[] = [
      { type: "response.web_search_call.in_progress", item_id: "ws-1", output_index: 0 },
      { type: "response.web_search_call.searching", item_id: "ws-1", output_index: 0 },
      { type: "response.web_search_call.completed", item_id: "ws-1", output_index: 0 },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "web_search_call", id: "ws-1", status: "in_progress" },
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "web_search_call", id: "ws-1", status: "completed", action: { type: "search", query: "nexora" } },
      },
      {
        type: "response.output_text.annotation.added",
        item_id: "msg-1",
        annotation: { type: "url_citation", url: "https://example.invalid", title: "Example" },
      },
    ];
    for (const event of events) expect(map(event)).toBeNull();
  });

  it("safely ignores MiniMax-shaped web_search_call lifecycle, citations and message content annotations", () => {
    const events: readonly OpenAiResponsesRawEvent[] = [
      { type: "response.web_search_call.in_progress", item_id: "ws-minimax", output_index: 0 },
      { type: "response.web_search_call.searching", item_id: "ws-minimax", output_index: 0 },
      { type: "response.web_search_call.completed", item_id: "ws-minimax", output_index: 0 },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "web_search_call", id: "ws-minimax", status: "in_progress" },
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "web_search_call",
          id: "ws-minimax",
          status: "completed",
          action: { type: "search", query: "MiniMax server tools web_search" },
        },
      },
      {
        type: "response.output_text.annotation.added",
        item_id: "msg-minimax",
        output_index: 1,
        annotation: {
          type: "url_citation",
          url: "https://platform.minimax.cn/docs/guides/server-tools",
          title: "Server Tools",
          start_index: 0,
          end_index: 6,
        },
      },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: {
          type: "message",
          id: "msg-minimax",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: "answer",
              annotations: [
                {
                  type: "url_citation",
                  url: "https://platform.minimax.cn/docs/guides/server-tools",
                  title: "Server Tools",
                  start_index: 0,
                  end_index: 6,
                },
              ],
            },
          ],
        },
      },
    ];
    for (const event of events) expect(map(event)).toBeNull();
    expect(HANDLED_OPENAI_EVENT_TYPES).toEqual(expect.arrayContaining([
      "response.web_search_call.in_progress",
      "response.web_search_call.searching",
      "response.web_search_call.completed",
      "response.output_text.annotation.added",
    ]));
  });

  it("keeps readCompletedUsage tolerant of MiniMax tool_usage fields", () => {
    expect(
      map({
        type: "response.completed",
        response: {
          id: "resp-minimax",
          status: "completed",
          usage: {
            input_tokens: 21,
            output_tokens: 9,
            total_tokens: 30,
            tool_usage: { web_search_call: { num_requests: 1 } },
            x_tools: { web_search: { count: 1 } },
          },
        },
      }),
    ).toEqual([
      {
        type: "usage",
        serviceTier: null,
        usage: {
          inputTokens: 21,
          outputTokens: 9,
          totalTokens: 30,
          cachedInputTokens: null,
          reasoningOutputTokens: null,
        },
      },
      { type: "response.completed", responseId: "resp-minimax" },
    ]);

    // A provider that reports only tool usage (no token counters) must still
    // complete rather than failing usage parsing.
    expect(
      map({
        type: "response.completed",
        response: {
          id: "resp-minimax",
          status: "completed",
          usage: { tool_usage: { web_search_call: 1 } },
        },
      }),
    ).toEqual({ type: "response.completed", responseId: "resp-minimax" });
  });

  it("treats pause_turn and incomplete terminations as terminal failures without continuation", () => {
    expect(
      map({
        type: "response.incomplete",
        response: { id: "resp-pause", incomplete_details: { reason: "pause_turn" } },
      }),
    ).toEqual({
      type: "response.failed",
      responseId: "resp-pause",
      failure: { kind: "incomplete", reason: "pause_turn", requestId: "req-header" },
    });
    for (const status of ["incomplete", "pause_turn"]) {
      expect(
        map({
          type: "response.completed",
          response: { id: "resp-pause", status, incomplete_details: { reason: "pause_turn" } },
        }),
      ).toEqual({
        type: "response.failed",
        responseId: "resp-pause",
        failure: { kind: "protocol", code: "unexpected_response_status", requestId: "req-header" },
      });
    }
  });

  it("keeps the handled type list free of duplicates", () => {
    expect(new Set(HANDLED_OPENAI_EVENT_TYPES).size).toBe(HANDLED_OPENAI_EVENT_TYPES.length);
  });
});

describe("OpenAiResponsesModelProvider", () => {
  it("collects text, parallel tool calls and exact usage from a real-shaped stream", async () => {
    const events: readonly OpenAiResponsesRawEvent[] = [
      { type: "response.created", response: { id: "resp-1" } },
      { type: "response.in_progress", response: { id: "resp-1" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg-1" } },
      { type: "response.content_part.added", item_id: "msg-1" },
      { type: "response.output_text.delta", item_id: "msg-1", delta: "hel" },
      { type: "response.output_text.delta", item_id: "msg-1", delta: "lo" },
      { type: "response.output_text.done", item_id: "msg-1", text: "hello" },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { type: "function_call", id: "fc-1", call_id: "call-1", name: "read_file", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", item_id: "fc-1", delta: '{"path"' },
      { type: "response.function_call_arguments.delta", item_id: "fc-1", delta: ':"a.ts"}' },
      {
        type: "response.function_call_arguments.done",
        item_id: "fc-1",
        call_id: "call-1",
        output_index: 1,
        name: "read_file",
        arguments: '{"path":"a.ts"}',
      },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: {
          type: "function_call",
          id: "fc-1",
          call_id: "call-1",
          name: "read_file",
          arguments: '{"path":"a.ts"}',
        },
      },
      {
        type: "response.output_item.added",
        output_index: 2,
        item: { type: "function_call", id: "fc-2", call_id: "call-2", name: "list_files", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", item_id: "fc-2", delta: '{"path":"."}' },
      {
        type: "response.output_item.done",
        output_index: 2,
        item: {
          type: "function_call",
          id: "fc-2",
          call_id: "call-2",
          name: "list_files",
          arguments: '{"path":"."}',
        },
      },
      {
        type: "response.completed",
        response: {
          id: "resp-1",
          status: "completed",
          service_tier: "flex",
          usage: {
            input_tokens: 20,
            output_tokens: 8,
            total_tokens: 28,
            input_tokens_details: { cached_tokens: 16 },
            output_tokens_details: { reasoning_tokens: 5 },
          },
        },
      },
    ];
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: streamOf(events),
    });

    await expect(
      collectCompletedModelResponse({
        provider,
        request: openAiRequest(),
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({
      responseId: "resp-1",
      textItems: [{ text: "hello" }],
      toolCalls: [
        { name: "read_file", argumentsJson: '{"path":"a.ts"}' },
        { name: "list_files", argumentsJson: '{"path":"."}' },
      ],
      usage: {
        inputTokens: 20,
        outputTokens: 8,
        totalTokens: 28,
        cachedInputTokens: 16,
        reasoningOutputTokens: 5,
      },
      serviceTier: "flex",
    });
  });

  it("ignores hosted web_search_call events without affecting text or completion", async () => {
    const provider = new OpenAiResponsesModelProvider({
      model: "hy4",
      client: streamOf([
        { type: "response.created", response: { id: "resp-hy4" } },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "web_search_call", id: "ws-1", status: "in_progress" },
        },
        { type: "response.web_search_call.in_progress", item_id: "ws-1", output_index: 0 },
        { type: "response.web_search_call.searching", item_id: "ws-1", output_index: 0 },
        { type: "response.web_search_call.completed", item_id: "ws-1", output_index: 0 },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: { type: "web_search_call", id: "ws-1", status: "completed" },
        },
        { type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg-1" } },
        { type: "response.output_text.delta", item_id: "msg-1", delta: "answer" },
        {
          type: "response.output_text.annotation.added",
          item_id: "msg-1",
          annotation: { type: "url_citation", url: "https://example.invalid" },
        },
        { type: "response.output_text.done", item_id: "msg-1", text: "answer" },
        {
          type: "response.completed",
          response: {
            id: "resp-hy4",
            status: "completed",
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              total_tokens: 15,
              tool_usage: { web_search_call: 1 },
            },
          },
        },
      ]),
    });
    const collected: ModelStreamEvent[] = [];
    for await (const event of provider.sample(openAiRequest(), new AbortController().signal)) collected.push(event);

    expect(collected).toContainEqual({ type: "output_text.delta", providerItemId: "msg-1", delta: "answer" });
    expect(collected).toContainEqual({ type: "output_text.done", providerItemId: "msg-1", text: "answer" });
    expect(collected).toContainEqual({ type: "response.completed", responseId: "resp-hy4" });
    expect(collected.some((event) => event.type === "tool_call.started" || event.type === "tool_call.done")).toBe(false);
  });

  it("streams a MiniMax-shaped hosted web_search response without dispatching a local tool call", async () => {
    const provider = new OpenAiResponsesModelProvider({
      model: "MiniMax-M2.1",
      client: streamOf([
        { type: "response.created", response: { id: "resp-minimax" } },
        { type: "response.in_progress", response: { id: "resp-minimax" } },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "web_search_call", id: "ws-minimax", status: "in_progress" },
        },
        { type: "response.web_search_call.in_progress", item_id: "ws-minimax", output_index: 0 },
        { type: "response.web_search_call.searching", item_id: "ws-minimax", output_index: 0 },
        { type: "response.web_search_call.completed", item_id: "ws-minimax", output_index: 0 },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "web_search_call",
            id: "ws-minimax",
            status: "completed",
            action: { type: "search", query: "MiniMax server tools web_search" },
          },
        },
        {
          type: "response.output_item.added",
          output_index: 1,
          item: { type: "reasoning", id: "rs-minimax", summary: [] },
        },
        {
          type: "response.output_item.done",
          output_index: 1,
          item: { type: "reasoning", id: "rs-minimax", summary: [{ type: "summary_text", text: "planned" }] },
        },
        { type: "response.output_item.added", output_index: 2, item: { type: "message", id: "msg-minimax" } },
        { type: "response.output_text.delta", item_id: "msg-minimax", delta: "MiniMax " },
        { type: "response.output_text.delta", item_id: "msg-minimax", delta: "answer" },
        {
          type: "response.output_text.annotation.added",
          item_id: "msg-minimax",
          annotation: {
            type: "url_citation",
            url: "https://platform.minimax.cn/docs/guides/server-tools",
            title: "Server Tools",
          },
        },
        { type: "response.output_text.done", item_id: "msg-minimax", text: "MiniMax answer" },
        {
          type: "response.output_item.done",
          output_index: 2,
          item: {
            type: "message",
            id: "msg-minimax",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: "MiniMax answer",
                annotations: [
                  {
                    type: "url_citation",
                    url: "https://platform.minimax.cn/docs/guides/server-tools",
                    title: "Server Tools",
                  },
                ],
              },
            ],
          },
        },
        {
          type: "response.completed",
          response: {
            id: "resp-minimax",
            status: "completed",
            usage: {
              input_tokens: 18,
              output_tokens: 6,
              total_tokens: 24,
              tool_usage: { web_search_call: 1 },
            },
          },
        },
      ]),
    });
    const collected: ModelStreamEvent[] = [];
    for await (const event of provider.sample(openAiRequest(), new AbortController().signal)) collected.push(event);

    expect(collected).toContainEqual({ type: "output_text.delta", providerItemId: "msg-minimax", delta: "MiniMax " });
    expect(collected).toContainEqual({ type: "output_text.delta", providerItemId: "msg-minimax", delta: "answer" });
    expect(collected).toContainEqual({ type: "output_text.done", providerItemId: "msg-minimax", text: "MiniMax answer" });
    expect(collected).toContainEqual({
      type: "usage",
      serviceTier: null,
      usage: {
        inputTokens: 18,
        outputTokens: 6,
        totalTokens: 24,
        cachedInputTokens: null,
        reasoningOutputTokens: null,
      },
    });
    expect(collected).toContainEqual({ type: "response.completed", responseId: "resp-minimax" });
    expect(collected.some((event) => event.type === "tool_call.started" || event.type === "tool_call.done")).toBe(false);
    expect(collected.some((event) => event.type === "provider_opaque_state")).toBe(false);
  });

  it("terminates on a MiniMax pause_turn incomplete response without attempting continuation", async () => {
    const provider = new OpenAiResponsesModelProvider({
      model: "MiniMax-M2.1",
      client: streamOf([
        { type: "response.created", response: { id: "resp-minimax-pause" } },
        { type: "response.output_text.done", item_id: "msg-minimax", text: "partial" },
        {
          type: "response.incomplete",
          response: {
            id: "resp-minimax-pause",
            status: "incomplete",
            incomplete_details: { reason: "pause_turn" },
          },
        },
      ]),
    });

    const error = await collectCompletedModelResponse({
      provider,
      request: openAiRequest(),
      signal: new AbortController().signal,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ModelProviderError);
    expect((error as ModelProviderError).failure).toEqual({
      kind: "incomplete",
      reason: "pause_turn",
      requestId: null,
    });
  });

  it("keeps opaque state per reasoning item when the request allows it", async () => {
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: streamOf([
        { type: "response.created", response: { id: "resp-opaque" } },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: { type: "reasoning", id: "rs-1", encrypted_content: "cipher-one" },
        },
        { type: "response.completed", response: { id: "resp-opaque", status: "completed" } },
      ]),
    });

    await expect(
      collectCompletedModelResponse({
        provider,
        request: openAiRequest(true),
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({
      responseId: "resp-opaque",
      opaqueStateItems: [
        { providerItemId: "rs-1", payload: { encrypted_content: "cipher-one" } },
      ],
    });
  });

  it("refuses to execute a call that never finished its item", async () => {
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: streamOf([
        { type: "response.created", response: { id: "resp-partial" } },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "function_call", id: "fc-1", call_id: "call-1", name: "read_file", arguments: "" },
        },
        { type: "response.function_call_arguments.delta", item_id: "fc-1", delta: "{}" },
        {
          type: "response.function_call_arguments.done",
          item_id: "fc-1",
          call_id: "call-1",
          output_index: 0,
          name: "read_file",
          arguments: "{}",
        },
        { type: "response.completed", response: { id: "resp-partial", status: "completed" } },
      ]),
    });

    const error = await collectCompletedModelResponse({
      provider,
      request: openAiRequest(),
      signal: new AbortController().signal,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ModelProviderError);
    expect((error as ModelProviderError).failure.kind).toBe("protocol");
  });

  it("maps incomplete responses to provider-neutral terminal failures", async () => {
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: streamOf([
        { type: "response.created", response: { id: "resp-1" } },
        {
          type: "response.incomplete",
          response: { id: "resp-1", incomplete_details: { reason: "max_output_tokens" } },
        },
      ]),
    });

    const error = await collectCompletedModelResponse({
      provider,
      request: openAiRequest(),
      signal: new AbortController().signal,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ModelProviderError);
    expect((error as ModelProviderError).failure).toEqual({
      kind: "incomplete",
      reason: "max_output_tokens",
      requestId: null,
    });
  });

  it("keeps transport failures in provider-neutral errors", async () => {
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: {
        async stream() {
          throw { status: 429, request_id: "req-1" };
        },
      },
    });

    const error = await collectCompletedModelResponse({
      provider,
      request: openAiRequest(),
      signal: new AbortController().signal,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ModelProviderError);
    expect((error as ModelProviderError).failure).toEqual({
      kind: "http",
      status: 429,
      retryable: true,
      requestId: "req-1",
    });
  });

  it("allows explicit image input disablement without inferring model names", async () => {
    const provider = new OpenAiResponsesModelProvider({ model: "image-looking-name", client: streamOf([]), capabilities: { imageInput: false } });
    expect((await provider.resolveModel("another-name")).capabilities.imageInput).toBe(false);
  });

  it("exposes the declared capabilities as the resolved model", async () => {
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: streamOf([]),
    });

    await expect(provider.resolveModel("gpt-other")).resolves.toEqual({
      provider: "openai",
      model: "gpt-other",
      capabilities: {
        toolCalls: true,
        parallelToolCalls: true,
        reasoningSummaries: true,
        providerOpaqueState: true,
        structuredOutput: true,
        imageInput: true,
      },
      opaqueStateCompatibilityKey: "openai:gpt-test:responses",
    });
  });
});
