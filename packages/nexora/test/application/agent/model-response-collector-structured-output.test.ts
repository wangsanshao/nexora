import { describe, expect, it } from "vitest";

import { collectCompletedModelResponse } from "../../../src/application/agent/model-response-collector.js";
import { modelItemId } from "../../../src/domain/model.js";
import type { JsonObject } from "../../../src/domain/json-value.js";
import { parseStepSnapshot } from "../../../src/domain/step-snapshot.js";
import {
  ModelProviderError,
  createModelRequest,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "../../../src/ports/model-provider.js";
import {
  createStepSnapshotInput,
  TEST_STEP_SNAPSHOT_LIMITS,
} from "../../fixtures/step-snapshot-fixture.js";
import { requestFixture } from "./model-response-collector-fixture.js";

const outputSchema = {
  type: "object",
  properties: {
    status: { type: "string" },
    count: { type: "integer" },
  },
  required: ["status", "count"],
  additionalProperties: false,
} as const satisfies JsonObject;

function structuredRequest(schema: JsonObject | null): ModelRequest {
  const base = requestFixture();
  const source = createStepSnapshotInput({ itemIds: [modelItemId("user-1")] });
  const snapshot = parseStepSnapshot(
    {
      ...source,
      model: {
        ...source.model,
        capabilities: { ...source.model.capabilities, structuredOutput: schema !== null },
        outputSchema: schema,
      },
    },
    TEST_STEP_SNAPSHOT_LIMITS,
  );
  return createModelRequest({ snapshot, input: base.input, limits: base.limits });
}

function providerFor(events: readonly ModelStreamEvent[]): ModelProvider {
  return {
    id: "scripted",
    async resolveModel() {
      return {
        provider: "scripted",
        model: "scripted-model",
        capabilities: {
          toolCalls: true,
          parallelToolCalls: true,
          reasoningSummaries: true,
          providerOpaqueState: false,
          structuredOutput: true,
        },
        opaqueStateCompatibilityKey: null,
      };
    },
    sample() {
      return {
        async *[Symbol.asyncIterator]() {
          for (const event of events) yield event;
        },
      };
    },
  };
}

function textResponse(text: string): readonly ModelStreamEvent[] {
  return [
    { type: "response.started", responseId: "response-1", requestId: "req-1" },
    { type: "output_text.done", providerItemId: "text-1", text },
    { type: "response.completed", responseId: "response-1" },
  ];
}

function collect(events: readonly ModelStreamEvent[], request: ModelRequest) {
  return collectCompletedModelResponse({
    provider: providerFor(events),
    request,
    signal: new AbortController().signal,
  });
}

describe("structured output validation", () => {
  it("accepts text that matches the requested schema", async () => {
    const text = JSON.stringify({ status: "ok", count: 2 });

    await expect(collect(textResponse(text), structuredRequest(outputSchema))).resolves.toMatchObject({
      textItems: [{ text }],
    });
  });

  it("rejects text that is not JSON", async () => {
    const error = (await collect(textResponse("not json"), structuredRequest(outputSchema)).catch(
      (caught: unknown) => caught,
    )) as ModelProviderError;

    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error.failure).toEqual({
      kind: "output_validation",
      code: "structured_output_invalid_json",
      requestId: "req-1",
    });
  });

  it("rejects JSON that does not satisfy the schema", async () => {
    const error = (await collect(
      textResponse(JSON.stringify({ status: 1, count: 2 })),
      structuredRequest(outputSchema),
    ).catch((caught: unknown) => caught)) as ModelProviderError;

    expect(error.failure).toEqual({
      kind: "output_validation",
      code: "structured_output_mismatch",
      requestId: "req-1",
    });
  });

  it("does not validate a response that still wants tools", async () => {
    const events: readonly ModelStreamEvent[] = [
      { type: "response.started", responseId: "response-1", requestId: "req-1" },
      {
        type: "tool_call.started",
        providerItemId: "call-item-1",
        providerCallId: "call-1",
        providerOutputIndex: 0,
        name: "read_file",
      },
      {
        type: "tool_call.done",
        providerItemId: "call-item-1",
        providerCallId: "call-1",
        providerOutputIndex: 0,
        name: "read_file",
        argumentsJson: '{"path":"a.ts"}',
      },
      { type: "response.completed", responseId: "response-1" },
    ];

    await expect(collect(events, structuredRequest(outputSchema))).resolves.toMatchObject({
      textItems: [],
      toolCalls: [{ name: "read_file" }],
    });
  });

  it("leaves plain text untouched when no schema was requested", async () => {
    await expect(collect(textResponse("plain answer"), structuredRequest(null))).resolves.toMatchObject({
      textItems: [{ text: "plain answer" }],
    });
  });
});
