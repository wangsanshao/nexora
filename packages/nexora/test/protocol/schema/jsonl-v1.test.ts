import { describe, expect, it } from "vitest";

import type { PublicDraftEvent } from "../../../src/application/projection/public-draft-events.js";
import {
  createJsonlV1Result,
  projectPublicDraftToJsonlV1,
  projectTransportEventToJsonlV1,
} from "../../../src/protocol/jsonl/v1/index.js";
import { jsonlV1EventTypes, jsonlV1Schema, protocolSchemas } from "../../../src/protocol/schema/index.js";
import { validateSchema } from "./schema-validate.js";

function draft(overrides: Partial<PublicDraftEvent> & Pick<PublicDraftEvent, "type">): PublicDraftEvent {
  return { protocol: "nexora.public.draft", version: 0, ...overrides } as PublicDraftEvent;
}

function sampleEvents(): readonly unknown[] {
  const events: unknown[] = [];
  const turn = projectPublicDraftToJsonlV1(draft({ type: "turn", status: "turn.completed", threadId: "thread-1", turnId: "turn-1" }), 1);
  const modelItem = projectPublicDraftToJsonlV1(draft({ type: "model_item", itemType: "assistant_message", itemId: "model-1", turnId: "turn-1", stepId: "step-1", phase: "completed" }), 2);
  const agentItem = projectPublicDraftToJsonlV1(draft({ type: "model_item", itemType: "agentMessage", itemId: "agent-1", turnId: "turn-1", textHash: "sha256:" + "a".repeat(64) }), 3);
  const toolCall = projectPublicDraftToJsonlV1(draft({ type: "tool_call", itemId: "call-item", callId: "call-1", callIndex: 0, name: "read_file", argumentsHash: "sha256:" + "b".repeat(64) }), 4);
  const toolOutput = projectPublicDraftToJsonlV1(draft({ type: "tool_output", itemId: "output-item", callId: "call-1", callIndex: 0, status: "ok", outputHash: "sha256:" + "c".repeat(64) }), 5);
  const fault = projectTransportEventToJsonlV1({ kind: "fault", sequence: 1, code: "backpressure_overflow", resyncRequired: true }, 6);
  const result = createJsonlV1Result({ seq: 7, status: "completed", threadId: "thread-1", turnId: "turn-1" });
  for (const event of [turn, modelItem, agentItem, toolCall, toolOutput, fault, result]) {
    if (event === null) throw new Error("sample projection returned null");
    events.push(event);
  }
  return events;
}

describe("jsonl v1 schema", () => {
  it("is published as a frozen protocol artifact", () => {
    expect(protocolSchemas["jsonl/v1"]).toBe(jsonlV1Schema);
    expect(jsonlV1Schema).toMatchObject({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "https://nexora.dev/protocol/jsonl-v1.json",
    });
    expect(jsonlV1EventTypes).toEqual(["turn", "model_item", "agent_item", "tool_call", "tool_output", "fault", "result"]);
  });

  it("covers every event type exactly once and closes the surface", () => {
    const branches = jsonlV1Schema["oneOf"] as Array<Record<string, unknown>>;
    expect(branches).toHaveLength(jsonlV1EventTypes.length);
    const types = branches.map((branch) => ((branch["properties"] as Record<string, Record<string, unknown>>)["type"] ?? {})["const"]);
    expect(types.sort()).toEqual([...jsonlV1EventTypes].sort());
    for (const branch of branches) {
      expect(branch["additionalProperties"]).toBe(false);
      expect(branch["required"]).toEqual(expect.arrayContaining(["protocol", "v", "seq", "type"]));
      expect((branch["properties"] as Record<string, Record<string, unknown>>)["protocol"]).toEqual({ const: "nexora.jsonl" });
      expect((branch["properties"] as Record<string, Record<string, unknown>>)["v"]).toEqual({ const: 1 });
    }
  });

  it("accepts every projected event, including its wire form", () => {
    const events = sampleEvents();
    expect(events).toHaveLength(7);
    for (const event of events) {
      expect(validateSchema(jsonlV1Schema, event), JSON.stringify(event)).toBe(true);
      expect(validateSchema(jsonlV1Schema, JSON.parse(JSON.stringify(event)))).toBe(true);
    }
  });

  it("rejects extra fields, unknown enums, missing fields and bad sequences", () => {
    const built = createJsonlV1Result({ seq: 1, status: "completed", threadId: "thread-1", turnId: "turn-1" });
    const valid = { ...built } as Record<string, unknown>;

    expect(validateSchema(jsonlV1Schema, { ...valid, text: "leaked" })).toBe(false);
    expect(validateSchema(jsonlV1Schema, { ...valid, status: "unknown_status" })).toBe(false);
    expect(validateSchema(jsonlV1Schema, { ...valid, seq: 0 })).toBe(false);
    expect(validateSchema(jsonlV1Schema, { ...valid, seq: 1.5 })).toBe(false);
    expect(validateSchema(jsonlV1Schema, { ...valid, protocol: "nexora.public.draft" })).toBe(false);
    const { turnId: _omitted, ...missing } = valid;
    expect(validateSchema(jsonlV1Schema, missing)).toBe(false);
    expect(validateSchema(jsonlV1Schema, { ...valid, type: "turn", itemType: "assistant_message" })).toBe(false);
  });
});
