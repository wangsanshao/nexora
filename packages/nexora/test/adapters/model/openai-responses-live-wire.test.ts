import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SafeCredentialProvider } from "../../../src/adapters/credentials/safe-credential-provider.js";
import { CredentialProviderError } from "../../../src/ports/credential-provider.js";

import { OpenAiResponsesSdkClient } from "../../../src/adapters/model/openai-responses-sdk-client.js";
import { OpenAiResponsesModelProvider } from "../../../src/adapters/model/openai-responses-model-provider.js";
import { collectCompletedModelResponse } from "../../../src/application/agent/model-response-collector.js";
import { collectModelResponseWithRetry } from "../../../src/application/agent/model-request-retry.js";
import { modelItemId } from "../../../src/domain/model.js";
import { parseStepSnapshot } from "../../../src/domain/step-snapshot.js";
import {
  ModelProviderError,
  createModelRequest,
  type ModelProvider,
  type ModelRequest,
} from "../../../src/ports/model-provider.js";
import {
  createStepSnapshotInput,
  TEST_STEP_SNAPSHOT_LIMITS,
} from "../../fixtures/step-snapshot-fixture.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";
import { startFakeSseServer, type FakeSseServer } from "../../fakes/fake-sse-server.js";

const opaqueKey = "openai:gpt-test:responses";
const outputSchema = {
  type: "object",
  properties: { status: { type: "string" } },
  required: ["status"],
  additionalProperties: false,
} as const;
let server: FakeSseServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

function openAiRequest(): ModelRequest {
  const base = requestFixture({ capabilities: { providerOpaqueState: true } });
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
            providerOpaqueState: true,
            structuredOutput: false,
          },
          opaqueStateCompatibilityKey: opaqueKey,
        },
      },
      TEST_STEP_SNAPSHOT_LIMITS,
    ),
  });
}

function structuredOpenAiRequest(): ModelRequest {
  const base = requestFixture({ capabilities: { providerOpaqueState: true, structuredOutput: true } });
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
          outputSchema,
          capabilities: {
            toolCalls: true,
            parallelToolCalls: true,
            reasoningSummaries: true,
            providerOpaqueState: true,
            structuredOutput: true,
          },
          opaqueStateCompatibilityKey: opaqueKey,
        },
      },
      TEST_STEP_SNAPSHOT_LIMITS,
    ),
  });
}

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

describe("OpenAI wire contract", () => {
  it("runs transport, provider and collector over a real socket", async () => {
    server = await startFakeSseServer([
      {
        headers: { "x-request-id": "req-wire" },
        chunks: [
          sse({ type: "response.created", response: { id: "resp-wire" } }),
          sse({ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs-1" } }),
          sse({
            type: "response.reasoning_summary_text.delta",
            item_id: "rs-1",
            summary_index: 0,
            delta: "plan",
          }),
          sse({
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "reasoning", id: "rs-1", encrypted_content: "cipher-wire", summary: [] },
          }),
          sse({ type: "response.output_text.delta", item_id: "msg-1", delta: "done" }),
          sse({
            type: "response.completed",
            response: {
              id: "resp-wire",
              status: "completed",
              usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 },
            },
          }),
        ],
      },
    ]);

    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: new OpenAiResponsesSdkClient({ baseUrl: server.baseUrl, apiKey: "sk-wire" }),
    });

    await expect(
      collectCompletedModelResponse({
        provider,
        request: openAiRequest(),
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({
      responseId: "resp-wire",
      requestId: "req-wire",
      textItems: [{ text: "done" }],
      reasoningSummaryItems: [{ text: "plan" }],
      opaqueStateItems: [{ providerItemId: "rs-1", payload: { encrypted_content: "cipher-wire" } }],
      usage: {
        inputTokens: 9,
        outputTokens: 3,
        totalTokens: 12,
        cachedInputTokens: null,
        reasoningOutputTokens: null,
      },
    });

    const body = JSON.parse(server.requests[0]?.body ?? "{}");
    expect(body.include).toEqual(["reasoning.encrypted_content"]);
    expect(body.input).toContainEqual({ role: "user", content: [{ type: "input_text", text: "Fix it" }] });
  });

  it("surfaces a real HTTP rejection with its retry hint", async () => {
    server = await startFakeSseServer([
      {
        status: 503,
        headers: { "retry-after": "1", "x-request-id": "req-503" },
        chunks: ['{"error":{"code":"server_error"}}'],
      },
    ]);

    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: new OpenAiResponsesSdkClient({ baseUrl: server.baseUrl, apiKey: "sk-wire" }),
    });

    const error = await collectCompletedModelResponse({
      provider,
      request: openAiRequest(),
      signal: new AbortController().signal,
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      failure: {
        kind: "http",
        status: 503,
        retryable: true,
        requestId: "req-503",
        providerCode: "server_error",
        retryAfterMs: 1_000,
      },
    });
  });

  it.each(["missing", "unavailable", "interaction_required", "denied", "timeout", "invalid", "candidate_failure", "aborted", "raw_sync", "raw_async", "deadline"] as const)("does not retry or send HTTP when credential resolution fails with %s", async (kind) => {
    server = await startFakeSseServer([]);
    const dummySecret = "sk-dummy-secret-never-live";
    const injected = vi.fn(() => {
      if (kind === "raw_sync") throw Object.assign(new Error(dummySecret, { cause: dummySecret }), { code: "ETIMEDOUT" });
      if (kind === "raw_async") return Promise.reject(new Error(dummySecret, { cause: dummySecret }));
      if (kind === "deadline") return new Promise<string>(() => {});
      throw new CredentialProviderError(kind);
    });
    const credentialProvider = new SafeCredentialProvider({ env: {}, injected, timeoutMs: 20 });
    const resolve = vi.spyOn(credentialProvider, "resolve");
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: new OpenAiResponsesSdkClient({ baseUrl: server.baseUrl, credentialProvider }),
    });
    const error: unknown = await collectModelResponseWithRetry({
      provider,
      request: openAiRequest(),
      signal: new AbortController().signal,
      policy: { maxAttempts: 3, baseDelayMs: 0, jitterRatio: 0 },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelProviderError);
    const code = kind === "raw_sync" || kind === "raw_async" ? "candidate_failure" : kind === "deadline" ? "timeout" : kind;
    expect((error as ModelProviderError).failure).toEqual(code === "aborted" ? { kind: "aborted" } : { kind: "protocol", code: `credential_${code}`, requestId: null });
    expect(inspect(error)).not.toContain(dummySecret);
    expect(JSON.stringify(error)).not.toContain(dummySecret);
    expect(error).not.toHaveProperty("cause");
    expect(resolve).toHaveBeenCalledOnce();
    expect(injected).toHaveBeenCalledOnce();
    expect(server.requests).toHaveLength(0);
  });

  it.each(["sync", "async"] as const)("does not retry a legacy API key callback after a %s raw credential exception", async (mode) => {
    server = await startFakeSseServer([]);
    const dummySecret = "sk-dummy-secret-never-live";
    const raw = Object.assign(new Error(dummySecret, { cause: dummySecret }), { code: "ETIMEDOUT" });
    const apiKey = vi.fn(() => { if (mode === "sync") throw raw; return Promise.reject(raw); });
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: new OpenAiResponsesSdkClient({ baseUrl: server.baseUrl, apiKey }),
    });
    const error: unknown = await collectModelResponseWithRetry({
      provider,
      request: openAiRequest(),
      signal: new AbortController().signal,
      policy: { maxAttempts: 3, baseDelayMs: 0, jitterRatio: 0 },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelProviderError);
    expect((error as ModelProviderError).failure).toEqual({ kind: "protocol", code: "credential_candidate_failure", requestId: null });
    expect(inspect(error)).not.toContain(dummySecret);
    expect(JSON.stringify(error)).not.toContain(dummySecret);
    expect(error).not.toHaveProperty("cause");
    expect(apiKey).toHaveBeenCalledOnce();
    expect(server.requests).toHaveLength(0);
  });

  it("does not retry a partial SSE stream that already produced a tool call", async () => {
    server = await startFakeSseServer([
      {
        headers: { "x-request-id": "req-partial" },
        chunks: [
          sse({ type: "response.created", response: { id: "resp-partial" } }),
          sse({
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "function_call", id: "fc-1", call_id: "call-1", name: "read_file", arguments: "" },
          }),
          sse({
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
          // The response never completes; the stream just ends.
        ],
      },
    ]);

    const inner = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: new OpenAiResponsesSdkClient({ baseUrl: server.baseUrl, apiKey: "sk-wire" }),
    });
    let attempts = 0;
    const counting: ModelProvider = {
      id: inner.id,
      resolveModel: (requested) => inner.resolveModel(requested),
      sample: (request, signal) => {
        attempts += 1;
        return inner.sample(request, signal);
      },
    };

    const error = (await collectModelResponseWithRetry({
      provider: counting,
      request: openAiRequest(),
      signal: new AbortController().signal,
      policy: { baseDelayMs: 0, jitterRatio: 0 },
    }).catch((caught: unknown) => caught)) as ModelProviderError;

    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error.failure).toMatchObject({ kind: "unexpected_eof", emittedItems: true });
    expect(attempts).toBe(1);
    // The fake server would have answered a second request with a 500, so one
    // recorded request is also proof that no retry was issued.
    expect(server.requests).toHaveLength(1);
  });

  it("enforces a structured output schema over the OpenAI wire", async () => {
    const text = JSON.stringify({ status: "ok" });
    server = await startFakeSseServer([
      {
        headers: { "x-request-id": "req-so" },
        chunks: [
          sse({ type: "response.created", response: { id: "resp-so" } }),
          sse({ type: "response.output_text.delta", item_id: "msg-1", delta: text.slice(0, 6) }),
          sse({ type: "response.output_text.delta", item_id: "msg-1", delta: text.slice(6) }),
          sse({ type: "response.output_text.done", item_id: "msg-1", text }),
          sse({ type: "response.completed", response: { id: "resp-so", status: "completed" } }),
        ],
      },
    ]);
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: new OpenAiResponsesSdkClient({ baseUrl: server.baseUrl, apiKey: "sk-wire" }),
    });

    await expect(
      collectCompletedModelResponse({
        provider,
        request: structuredOpenAiRequest(),
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({ responseId: "resp-so", textItems: [{ text }] });

    const body = JSON.parse(server.requests[0]?.body ?? "{}");
    expect(body.text.format).toEqual({
      type: "json_schema",
      name: "nexora_output",
      schema: outputSchema,
      strict: true,
    });
  });

  it("rejects non-JSON structured output over the OpenAI wire", async () => {
    server = await startFakeSseServer([
      {
        headers: { "x-request-id": "req-so-bad" },
        chunks: [
          sse({ type: "response.created", response: { id: "resp-so-bad" } }),
          sse({ type: "response.output_text.delta", item_id: "msg-1", delta: "not json" }),
          sse({ type: "response.output_text.done", item_id: "msg-1", text: "not json" }),
          sse({ type: "response.completed", response: { id: "resp-so-bad", status: "completed" } }),
        ],
      },
    ]);
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: new OpenAiResponsesSdkClient({ baseUrl: server.baseUrl, apiKey: "sk-wire" }),
    });

    const error = (await collectCompletedModelResponse({
      provider,
      request: structuredOpenAiRequest(),
      signal: new AbortController().signal,
    }).catch((caught: unknown) => caught)) as ModelProviderError;

    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error.failure).toEqual({
      kind: "output_validation",
      code: "structured_output_invalid_json",
      requestId: "req-so-bad",
    });
  });

  it("rejects schema-mismatching structured output over the OpenAI wire", async () => {
    const text = JSON.stringify({ status: 1 });
    server = await startFakeSseServer([
      {
        headers: { "x-request-id": "req-so-mismatch" },
        chunks: [
          sse({ type: "response.created", response: { id: "resp-so-mismatch" } }),
          sse({ type: "response.output_text.delta", item_id: "msg-1", delta: text }),
          sse({ type: "response.output_text.done", item_id: "msg-1", text }),
          sse({ type: "response.completed", response: { id: "resp-so-mismatch", status: "completed" } }),
        ],
      },
    ]);
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: new OpenAiResponsesSdkClient({ baseUrl: server.baseUrl, apiKey: "sk-wire" }),
    });

    const error = (await collectCompletedModelResponse({
      provider,
      request: structuredOpenAiRequest(),
      signal: new AbortController().signal,
    }).catch((caught: unknown) => caught)) as ModelProviderError;

    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error.failure).toEqual({
      kind: "output_validation",
      code: "structured_output_mismatch",
      requestId: "req-so-mismatch",
    });
  });

  it("records a standalone response.usage event before completion", async () => {
    server = await startFakeSseServer([
      {
        headers: { "x-request-id": "req-usage" },
        chunks: [
          sse({ type: "response.created", response: { id: "resp-usage" } }),
          sse({ type: "response.output_text.delta", item_id: "msg-1", delta: "ok" }),
          sse({ type: "response.output_text.done", item_id: "msg-1", text: "ok" }),
          sse({
            type: "response.usage",
            service_tier: "flex",
            input_tokens: 9,
            output_tokens: 3,
            total_tokens: 12,
            input_cached_tokens: 4,
            reasoning_tokens: 2,
          }),
          sse({ type: "response.completed", response: { id: "resp-usage", status: "completed" } }),
        ],
      },
    ]);
    const provider = new OpenAiResponsesModelProvider({
      model: "gpt-test",
      client: new OpenAiResponsesSdkClient({ baseUrl: server.baseUrl, apiKey: "sk-wire" }),
    });

    await expect(
      collectCompletedModelResponse({
        provider,
        request: openAiRequest(),
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({
      responseId: "resp-usage",
      usage: {
        inputTokens: 9,
        outputTokens: 3,
        totalTokens: 12,
        cachedInputTokens: 4,
        reasoningOutputTokens: 2,
      },
      serviceTier: "flex",
    });
  });
});
