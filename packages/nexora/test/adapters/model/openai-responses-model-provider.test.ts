import { describe, expect, it } from "vitest";

import { OpenAiResponsesModelProvider } from "../../../src/adapters/model/openai-responses-model-provider.js";
import { collectCompletedModelResponse } from "../../../src/application/agent/model-response-collector.js";
import { modelItemId } from "../../../src/domain/model.js";
import { parseStepSnapshot } from "../../../src/domain/step-snapshot.js";
import { createModelRequest, ModelProviderError } from "../../../src/ports/model-provider.js";
import { createStepSnapshotInput, TEST_STEP_SNAPSHOT_LIMITS } from "../../fixtures/step-snapshot-fixture.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";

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

describe("OpenAiResponsesModelProvider", () => {
  it("maps fixture Responses events to provider-neutral stream events", async () => {
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: {
        async *stream() {
          yield { type: "response.created", response_id: "response-1", request_id: "request-1" };
          yield { type: "response.output_text.delta", item_id: "text-1", delta: "hel" };
          yield { type: "response.output_text.delta", item_id: "text-1", delta: "lo" };
          yield { type: "response.output_text.done", item_id: "text-1", text: "hello" };
          yield {
            type: "response.tool_call.started",
            item_id: "tool-1",
            call_id: "provider-call-1",
            output_index: 0,
            name: "read_file",
          };
          yield { type: "response.function_call_arguments.delta", item_id: "tool-1", delta: "{}" };
          yield {
            type: "response.function_call_arguments.done",
            item_id: "tool-1",
            call_id: "provider-call-1",
            output_index: 0,
            name: "read_file",
            arguments: "{}",
          };
          yield { type: "usage", input_tokens: 2, output_tokens: 3, total_tokens: 5 };
          yield { type: "response.completed", response_id: "response-1" };
        },
      },
    });

    await expect(
      collectCompletedModelResponse({
        provider,
        request: openAiRequest(),
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({
      responseId: "response-1",
      textItems: [{ text: "hello" }],
      toolCalls: [{ name: "read_file", argumentsJson: "{}" }],
      usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
    });
  });

  it("emits opaque state before completion when present", async () => {
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: {
        async *stream() {
          yield { type: "response.created", response_id: "response-opaque", request_id: "request-opaque" };
          yield {
            type: "response.completed",
            response_id: "response-opaque",
            opaqueState: { cursor: "opaque-cursor" },
          };
        },
      },
    });

    await expect(
      collectCompletedModelResponse({
        provider,
        request: openAiRequest(true),
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({
      responseId: "response-opaque",
      opaqueStateItems: [{ payload: { cursor: "opaque-cursor" } }],
    });
  });

  it("maps incomplete responses to provider-neutral terminal failures", async () => {
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: {
        async *stream() {
          yield { type: "response.incomplete", response_id: null, reason: "max_output_tokens", request_id: "request-1" };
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
      kind: "incomplete",
      reason: "max_output_tokens",
      requestId: "request-1",
    });
  });

  it("keeps transport failures in provider-neutral errors", async () => {
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: {
        async *stream() {
          throw { status: 429, request_id: "request-1" };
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
      requestId: "request-1",
    });
  });
});
