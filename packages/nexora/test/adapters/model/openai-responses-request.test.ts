import { describe, expect, it } from "vitest";

import {
  buildOpenAiResponsesBody,
  isStrictJsonSchema,
} from "../../../src/adapters/model/openai-responses-request.js";
import { modelItemId, toolCallId } from "../../../src/domain/model.js";
import { parseStepSnapshot, type StepSnapshot } from "../../../src/domain/step-snapshot.js";
import {
  createModelRequest,
  ModelProviderError,
  type ModelInputItem,
  type ModelRequest,
} from "../../../src/ports/model-provider.js";
import {
  createStepSnapshotInput,
  TEST_STEP_SNAPSHOT_LIMITS,
} from "../../fixtures/step-snapshot-fixture.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";

const opaqueKey = "openai:gpt-test:responses";

const userMessage: ModelInputItem = {
  type: "user_message",
  itemId: modelItemId("user-1"),
  text: "Fix it",
};

interface RequestOptions {
  readonly items?: readonly ModelInputItem[];
  readonly model?: Partial<StepSnapshot["model"]>;
}

function build(options: RequestOptions = {}): ModelRequest {
  const items = options.items ?? [userMessage];
  const source = createStepSnapshotInput({ itemIds: items.map((item) => item.itemId) });
  const snapshot = parseStepSnapshot(
    {
      ...source,
      model: {
        ...source.model,
        provider: "openai",
        model: "gpt-test",
        ...options.model,
      },
    },
    TEST_STEP_SNAPSHOT_LIMITS,
  );
  return createModelRequest({ snapshot, input: items, limits: requestFixture().limits });
}

function captureError(run: () => unknown): ModelProviderError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ModelProviderError);
    return error as ModelProviderError;
  }
  throw new Error("expected a ModelProviderError");
}

describe("buildOpenAiResponsesBody", () => {
  it.each(["describe these", ""])("maps ordered low-detail inline images after optional user text %s", (text) => {
    const first = { mediaType: "image/png" as const, width: 1, height: 1, detail: "low" as const, sizeBytes: 1, base64: "AA==" };
    const second = { ...first, mediaType: "image/webp" as const, base64: "AQ==" };
    const source = createStepSnapshotInput();
    const body = buildOpenAiResponsesBody(build({
      items: [{ type: "user_message", itemId: modelItemId("user-1"), text, images: [first, second] }],
      model: { capabilities: { ...source.model.capabilities, imageInput: true } },
    }));
    expect(body.input).toEqual([
      { role: "developer", content: [{ type: "input_text", text: "Keep changes focused." }] },
      { role: "user", content: [
        ...(text ? [{ type: "input_text", text }] : []),
        { type: "input_image", image_url: "data:image/png;base64,AA==", detail: "low" },
        { type: "input_image", image_url: "data:image/webp;base64,AQ==", detail: "low" },
      ] },
    ]);
    expect(JSON.stringify(body)).not.toContain("artifact");
  });

  it("emits a stable key order with streaming and no stored response", () => {
    const body = buildOpenAiResponsesBody(build());

    expect(Object.keys(body)).toEqual([
      "model",
      "input",
      "tools",
      "parallel_tool_calls",
      "temperature",
      "store",
      "stream",
    ]);
    expect(body.model).toBe("gpt-test");
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
  });

  it("places captured fragments before the conversation", () => {
    const body = buildOpenAiResponsesBody(build());

    expect(body.input).toEqual([
      { role: "developer", content: [{ type: "input_text", text: "Keep changes focused." }] },
      { role: "user", content: [{ type: "input_text", text: "Fix it" }] },
    ]);
  });

  it("maps every input variant except display-only reasoning summaries", () => {
    const items: readonly ModelInputItem[] = [
      userMessage,
      { type: "assistant_message", itemId: modelItemId("assistant-1"), text: "Working" },
      { type: "reasoning_summary", itemId: modelItemId("reasoning-1"), text: "thinking" },
      {
        type: "tool_call",
        itemId: modelItemId("call-item-1"),
        callId: toolCallId("call-1"),
        callIndex: 0,
        name: "read_file",
        argumentsJson: '{"path":"a.ts"}',
      },
      {
        type: "tool_output",
        itemId: modelItemId("output-1"),
        callId: toolCallId("call-1"),
        status: "ok",
        output: { content: "file body" },
      },
      {
        type: "tool_output",
        itemId: modelItemId("output-2"),
        callId: toolCallId("call-2"),
        status: "denied",
        output: "policy refused",
      },
    ];

    const body = buildOpenAiResponsesBody(build({ items }));
    const input = body.input as readonly Record<string, unknown>[];

    expect(input.slice(1)).toEqual([
      { role: "user", content: [{ type: "input_text", text: "Fix it" }] },
      { role: "assistant", content: [{ type: "output_text", text: "Working" }] },
      {
        type: "function_call",
        call_id: "call-1",
        name: "read_file",
        arguments: '{"path":"a.ts"}',
      },
      { type: "function_call_output", call_id: "call-1", output: "file body" },
      {
        type: "function_call_output",
        call_id: "call-2",
        output: '{"status":"denied","output":"policy refused"}',
      },
    ]);
  });

  it("replays opaque reasoning items under the compatible provider", () => {
    const items: readonly ModelInputItem[] = [
      userMessage,
      {
        type: "provider_opaque_state",
        itemId: modelItemId("opaque-1"),
        providerItemId: "rs-1",
        provider: "openai",
        compatibilityKey: opaqueKey,
        payloadVersion: 1,
        payload: { encrypted_content: "ciphertext" },
      },
    ];
    const body = buildOpenAiResponsesBody(
      build({
        items,
        model: {
          capabilities: {
            toolCalls: true,
            parallelToolCalls: true,
            reasoningSummaries: true,
            providerOpaqueState: true,
            structuredOutput: false,
          },
          opaqueStateCompatibilityKey: opaqueKey,
        },
      }),
    );

    expect(body.include).toEqual(["reasoning.encrypted_content"]);
    expect((body.input as readonly unknown[]).at(-1)).toEqual({
      type: "reasoning",
      id: "rs-1",
      encrypted_content: "ciphertext",
      summary: [],
    });
  });

  it("drops opaque state bound to another provider or version", () => {
    const items: readonly ModelInputItem[] = [
      {
        type: "provider_opaque_state",
        itemId: modelItemId("opaque-1"),
        providerItemId: "rs-1",
        provider: "openai",
        compatibilityKey: opaqueKey,
        payloadVersion: 2,
        payload: { encrypted_content: "ciphertext" },
      },
    ];
    const request = build({
      items,
      model: {
        capabilities: {
          toolCalls: true,
          parallelToolCalls: true,
          reasoningSummaries: true,
          providerOpaqueState: true,
          structuredOutput: false,
        },
        opaqueStateCompatibilityKey: opaqueKey,
      },
    });

    // Replaying a payload the provider never issued would be rejected by the
    // API, and failing the Turn after a model switch is worse than losing the
    // continuation hint.
    const body = buildOpenAiResponsesBody(request);
    expect((body.input as readonly unknown[]).some(
      (item) => typeof item === "object" && item !== null && (item as Record<string, unknown>)["type"] === "reasoning",
    )).toBe(false);
  });

  it("marks compatible tool schemas strict", () => {
    const body = buildOpenAiResponsesBody(build());

    expect(body.tools).toEqual([
      {
        type: "function",
        name: "read_file",
        description: "Read a workspace file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
        strict: true,
      },
    ]);
    expect(body.parallel_tool_calls).toBe(false);
  });

  it("appends hosted web_search after function tools only when enabled", () => {
    const request = build();
    const plain = buildOpenAiResponsesBody(request);
    expect(plain.tools).toEqual([
      {
        type: "function",
        name: "read_file",
        description: "Read a workspace file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
        strict: true,
      },
    ]);
    expect(JSON.stringify(plain)).not.toContain('"web_search"');
    expect(buildOpenAiResponsesBody(request, { hostedWebSearch: false }).tools).toEqual(plain.tools);

    const hosted = buildOpenAiResponsesBody(request, { hostedWebSearch: true });
    expect(hosted.tools).toEqual([
      ...(plain.tools as readonly unknown[]),
      { type: "web_search" },
    ]);
    expect(Object.keys(hosted)).toEqual(Object.keys(plain));
    expect(JSON.stringify(hosted)).toBe(JSON.stringify(buildOpenAiResponsesBody(request, { hostedWebSearch: true })));
  });

  it("builds the MiniMax hosted web_search request shape without provider-name hardcoding", () => {
    const request = build({ model: { provider: "minimax", model: "MiniMax-M2.1" } });
    const plain = buildOpenAiResponsesBody(request, { hostedWebSearch: false });
    expect(plain.model).toBe("MiniMax-M2.1");
    expect(plain.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "function", name: "read_file" }),
    ]));
    expect(plain.tools).not.toEqual(expect.arrayContaining([{ type: "web_search" }]));
    expect(JSON.stringify(plain)).not.toContain('"web_search"');

    const hosted = buildOpenAiResponsesBody(request, { hostedWebSearch: true });
    expect(hosted.tools).toEqual([
      ...(plain.tools as readonly unknown[]),
      { type: "web_search" },
    ]);
    expect(hosted.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "function", name: "read_file" }),
      { type: "web_search" },
    ]));
  });

  it("accepts only allowlisted model parameters", () => {
    const body = buildOpenAiResponsesBody(
      build({
        model: {
          parameters: {
            temperature: 0.5,
            top_p: 0.9,
            max_output_tokens: 256,
            reasoning: { effort: "medium" },
            text: { verbosity: "low" },
          },
        },
      }),
    );

    expect(body.temperature).toBe(0.5);
    expect(body.top_p).toBe(0.9);
    expect(body.max_output_tokens).toBe(256);
    expect(body.reasoning).toEqual({ effort: "medium", summary: "auto" });
    expect(body.text).toEqual({ verbosity: "low" });
  });

  it("rejects unknown and out-of-range parameters without becoming retryable", () => {
    const unknown = build({ model: { parameters: { seed: 1 } } });
    const outOfRange = build({ model: { parameters: { temperature: 3 } } });
    const nestedUnknown = build({ model: { parameters: { reasoning: { budget: 1 } } } });

    expect(captureError(() => buildOpenAiResponsesBody(unknown)).failure).toEqual({
      kind: "protocol",
      code: "unsupported_model_parameter",
      requestId: null,
    });
    expect(captureError(() => buildOpenAiResponsesBody(outOfRange)).failure).toEqual({
      kind: "protocol",
      code: "invalid_model_parameter",
      requestId: null,
    });
    expect(captureError(() => buildOpenAiResponsesBody(nestedUnknown)).failure).toEqual({
      kind: "protocol",
      code: "unsupported_model_parameter",
      requestId: null,
    });
  });

  it("rejects malformed tool arguments", () => {
    const items: readonly ModelInputItem[] = [
      {
        type: "tool_call",
        itemId: modelItemId("call-item-1"),
        callId: toolCallId("call-1"),
        callIndex: 0,
        name: "read_file",
        argumentsJson: "{",
      },
    ];

    expect(captureError(() => buildOpenAiResponsesBody(build({ items }))).failure).toEqual({
      kind: "protocol",
      code: "invalid_tool_arguments",
      requestId: null,
    });
  });

  it("emits a strict response format when the snapshot carries an output schema", () => {
    const outputSchema = {
      type: "object",
      properties: { status: { type: "string" } },
      required: ["status"],
      additionalProperties: false,
    } as const;
    const enabled = build({
      model: {
        outputSchema,
        capabilities: {
          toolCalls: true,
          parallelToolCalls: true,
          reasoningSummaries: true,
          providerOpaqueState: false,
          structuredOutput: true,
        },
      },
    });

    expect(buildOpenAiResponsesBody(enabled).text).toEqual({
      format: { type: "json_schema", name: "nexora_output", schema: outputSchema, strict: true },
    });
  });

  it("rejects an output schema the runtime cannot enforce", () => {
    // `minLength` cannot be checked by the strict validator, so accepting the
    // schema would promise validation the caller would not get.
    const unenforceable = build({
      model: {
        outputSchema: {
          type: "object",
          properties: { status: { type: "string", minLength: 1 } },
          required: ["status"],
          additionalProperties: false,
        },
        capabilities: {
          toolCalls: true,
          parallelToolCalls: true,
          reasoningSummaries: true,
          providerOpaqueState: false,
          structuredOutput: true,
        },
      },
    });

    expect(captureError(() => buildOpenAiResponsesBody(unenforceable)).failure).toEqual({
      kind: "protocol",
      code: "invalid_output_schema",
      requestId: null,
    });
  });
});

describe("isStrictJsonSchema", () => {
  it("requires closed objects with fully required properties", () => {
    expect(
      isStrictJsonSchema({
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      }),
    ).toBe(true);
    expect(
      isStrictJsonSchema({
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: true,
      }),
    ).toBe(false);
    expect(
      isStrictJsonSchema({
        type: "object",
        properties: { path: { type: "string" }, limit: { type: "number" } },
        required: ["path"],
        additionalProperties: false,
      }),
    ).toBe(false);
    expect(isStrictJsonSchema({ type: "object", properties: {}, required: [] })).toBe(false);
    expect(isStrictJsonSchema({ anyOf: [{ type: "string" }] })).toBe(false);
  });
});
