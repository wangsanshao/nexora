import { describe, expect, it } from "vitest";

import { ContextManager } from "../../../src/application/agent/context-manager.js";
import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import {
  modelItemId,
  samplingStepId,
  threadId,
  toolCallId,
  turnId,
  type ModelItem,
} from "../../../src/domain/model.js";
import { parseStepSnapshot } from "../../../src/domain/step-snapshot.js";
import type { ModelRequestLimits } from "../../../src/ports/model-provider.js";
import {
  createStepSnapshotInput,
  TEST_STEP_SNAPSHOT_LIMITS,
} from "../../fixtures/step-snapshot-fixture.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const CALL_ID = toolCallId("call-1");

const limits: ModelRequestLimits = {
  maxInputItems: 16,
  maxInputBytes: 8_192,
  inputJson: {
    maxDepth: 8,
    maxArrayItems: 32,
    maxObjectEntries: 32,
    maxStringBytes: 2_048,
    maxNodes: 256,
    maxTotalBytes: 4_096,
  },
  outputJson: {
    maxDepth: 6,
    maxArrayItems: 16,
    maxObjectEntries: 16,
    maxStringBytes: 512,
    maxNodes: 128,
    maxTotalBytes: 2_048,
  },
  maxEvents: 100,
  maxEventBytes: 2_048,
  maxResponseBytes: 16_384,
  maxTextBytes: 2_048,
  maxReasoningSummaryBytes: 1_024,
  maxToolCalls: 8,
  maxToolArgumentsBytes: 1_024,
  maxOpaqueStateItems: 4,
  maxOpaqueStateBytes: 2_048,
  maxTotalOpaqueStateBytes: 4_096,
};

function itemFixtures(): ModelItem[] {
  return [
    {
      type: "user_message",
      id: modelItemId("user-1"),
      threadId: THREAD_ID,
      turnId: TURN_ID,
      appendedRecordSequence: 1,
      text: "Read it",
    },
    {
      type: "tool_call",
      id: modelItemId("tool-call-1"),
      threadId: THREAD_ID,
      turnId: TURN_ID,
      stepId: STEP_ID,
      appendedRecordSequence: 2,
      callId: CALL_ID,
      callIndex: 0,
      name: "read_file",
      argumentsJson: '{"path":"a.txt"}',
      argumentsHash: hashCanonicalJson({ path: "a.txt" }),
      providerItemId: "provider-item-1",
      providerCallId: "provider-call-1",
      providerOutputIndex: 0,
    },
    {
      type: "tool_output",
      id: modelItemId("tool-output-1"),
      threadId: THREAD_ID,
      turnId: TURN_ID,
      stepId: STEP_ID,
      appendedRecordSequence: 3,
      callId: CALL_ID,
      callIndex: 0,
      status: "ok",
      output: { content: "hello" },
      outputHash: hashCanonicalJson({ content: "hello" }),
    },
  ];
}

describe("ContextManager", () => {
  it("builds ModelRequest input exactly in snapshot context order", () => {
    const items = itemFixtures();
    const snapshot = parseStepSnapshot(
      createStepSnapshotInput({ itemIds: items.map(({ id }) => id) }),
      TEST_STEP_SNAPSHOT_LIMITS,
    );

    const request = new ContextManager({ limits }).buildModelRequest({ snapshot, modelItems: items });

    expect(request.input.map(({ itemId }) => itemId)).toEqual(items.map(({ id }) => id));
    expect(request.input.map(({ type }) => type)).toEqual(["user_message", "tool_call", "tool_output"]);
    expect(Object.isFrozen(request)).toBe(true);
    expect(Object.isFrozen(request.input)).toBe(true);
  });

  it("fails closed when a snapshot references a missing item", () => {
    const snapshot = parseStepSnapshot(
      createStepSnapshotInput({ itemIds: [modelItemId("missing")] }),
      TEST_STEP_SNAPSHOT_LIMITS,
    );

    expect(() =>
      new ContextManager({ limits }).buildModelRequest({ snapshot, modelItems: itemFixtures() }),
    ).toThrow("StepSnapshot references missing ModelItem missing");
  });

  it("rejects opaque state incompatible with the snapshot model", () => {
    const opaque: ModelItem = {
      type: "provider_opaque_state",
      id: modelItemId("opaque-1"),
      threadId: THREAD_ID,
      turnId: TURN_ID,
      stepId: STEP_ID,
      appendedRecordSequence: 1,
      providerItemId: "provider-item-1",
      provider: "other",
      compatibilityKey: "other:v1",
      payloadVersion: 1,
      payload: { cursor: "x" },
    };
    const source = createStepSnapshotInput({ itemIds: [opaque.id] });
    const snapshot = parseStepSnapshot(
      {
        ...source,
        model: {
          ...source.model,
          capabilities: { ...source.model.capabilities, providerOpaqueState: true },
          opaqueStateCompatibilityKey: "scripted-model:v1",
        },
      },
      TEST_STEP_SNAPSHOT_LIMITS,
    );

    expect(() =>
      new ContextManager({ limits }).buildModelRequest({ snapshot, modelItems: [opaque] }),
    ).toThrow("Provider opaque state is incompatible with the StepSnapshot model");
  });
});
