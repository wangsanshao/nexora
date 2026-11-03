import { DeterministicIdSource } from "@nexora-codeworks/testkit";
import { describe, expect, it } from "vitest";

import { normalizeCompletedModelResponse } from "../../../src/application/agent/model-response-normalizer.js";
import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import { samplingStepId, threadId, turnId } from "../../../src/domain/model.js";
import type { CompletedModelResponse } from "../../../src/application/agent/model-response-collector.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");

function responseFixture(): CompletedModelResponse {
  return {
    responseId: "response-1",
    requestId: "request-1",
    textItems: [{ providerItemId: "text-1", text: "Done" }],
    reasoningSummaryItems: [{ providerItemId: "reasoning-1", text: "Checked" }],
    toolCalls: [
      {
        providerItemId: "tool-b",
        providerCallId: "provider-call-b",
        providerOutputIndex: 2,
        name: "read_file",
        argumentsJson: '{"path":"b.txt"}',
      },
      {
        providerItemId: "tool-a",
        providerCallId: "provider-call-a",
        providerOutputIndex: 1,
        name: "read_file",
        argumentsJson: '{"path":"a.txt"}',
      },
    ],
    opaqueStateItems: [
      {
        providerItemId: "opaque-1",
        provider: "scripted",
        compatibilityKey: "scripted:v1",
        payloadVersion: 1,
        payload: { cursor: "secret" },
      },
    ],
    usage: null,
    serviceTier: null,
  };
}

describe("normalizeCompletedModelResponse", () => {
  it("rejects credential arguments before producing canonical commands", () => {
    const response = responseFixture();
    const toolCalls = response.toolCalls.map((call) => ({ ...call, argumentsJson: '{"nested":{"api_key":"DO_NOT_PERSIST"}}' }));
    expect(() => normalizeCompletedModelResponse({
      threadId: THREAD_ID, turnId: TURN_ID, stepId: STEP_ID,
      response: { ...response, toolCalls },
      ids: {
        modelItemIds: new DeterministicIdSource("model", 1),
        agentItemIds: new DeterministicIdSource("agent", 1),
        toolCallIds: new DeterministicIdSource("call", 1),
      },
    })).toThrow(/forbidden credential/);
  });

  it("normalizes text, reasoning, sorted tool calls, and opaque state", () => {
    const normalized = normalizeCompletedModelResponse({
      threadId: THREAD_ID,
      turnId: TURN_ID,
      stepId: STEP_ID,
      response: responseFixture(),
      ids: {
        modelItemIds: new DeterministicIdSource("model", 1),
        agentItemIds: new DeterministicIdSource("agent", 1),
        toolCallIds: new DeterministicIdSource("call", 1),
      },
    });

    expect(normalized.toolCalls.map(({ providerOutputIndex, callIndex }) => [providerOutputIndex, callIndex])).toEqual([
      [1, 0],
      [2, 1],
    ]);
    expect(normalized.toolCalls[0]?.argumentsHash).toBe(hashCanonicalJson({ path: "a.txt" }));
    expect(normalized.modelItemCommands.map((command) => command.type)).toEqual([
      "modelItem.append",
      "modelItem.append",
      "modelItem.append",
      "modelItem.append",
      "modelItem.append",
    ]);
    expect(normalized.agentItemCommands).toHaveLength(2);
    expect(normalized.modelItemCommands.at(-1)).toMatchObject({
      item: { itemType: "provider_opaque_state" },
    });
    expect(normalized.finalText).toBe("Done");
  });
});
