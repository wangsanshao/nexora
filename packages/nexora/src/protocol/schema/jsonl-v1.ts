import { jsonlV1Protocol, jsonlV1Version, type JsonlV1Event } from "../jsonl/v1/events.js";

/**
 * Machine-readable form of the stable `jsonl/v1` contract.
 *
 * The schema is generated from one declarative table so a new event type is a
 * single edit. `additionalProperties: false` everywhere is the point: the
 * stable surface is an allowlist, and a field that is not listed here must not
 * reach stdout.
 */

type JsonSchema = Readonly<Record<string, unknown>>;

interface EventVariant {
  readonly type: string;
  readonly required: readonly string[];
  readonly properties: Readonly<Record<string, JsonSchema>>;
}

const identifier: JsonSchema = { type: "string", minLength: 1 };
const nonNegativeInteger: JsonSchema = { type: "integer", minimum: 0 };

const common: Readonly<Record<string, JsonSchema>> = {
  protocol: { const: jsonlV1Protocol },
  v: { const: jsonlV1Version },
  seq: { type: "integer", minimum: 1 },
};

/**
 * Exhaustive by construction: adding a member to `JsonlV1Event` fails to
 * compile until the schema table also covers it.
 */
const coveredEventTypes: Readonly<Record<JsonlV1Event["type"], true>> = Object.freeze({
  turn: true,
  model_item: true,
  agent_item: true,
  tool_call: true,
  tool_output: true,
  fault: true,
  result: true,
});

export const jsonlV1EventTypes: readonly JsonlV1Event["type"][] = Object.freeze(Object.keys(coveredEventTypes) as JsonlV1Event["type"][]);

const variants: readonly EventVariant[] = [
  {
    type: "turn",
    required: ["protocol", "v", "seq", "type", "status", "threadId", "turnId"],
    properties: {
      type: { const: "turn" },
      status: { enum: ["queued", "completed", "failed", "interrupted", "recoverable"] },
      threadId: identifier,
      turnId: identifier,
    },
  },
  {
    type: "model_item",
    required: ["protocol", "v", "seq", "type", "itemType", "itemId", "turnId"],
    properties: {
      type: { const: "model_item" },
      itemType: { enum: ["user_message", "assistant_message", "reasoning_summary", "provider_opaque_state"] },
      itemId: identifier,
      turnId: identifier,
      stepId: identifier,
    },
  },
  {
    type: "agent_item",
    required: ["protocol", "v", "seq", "type", "itemType", "itemId", "turnId", "textHash"],
    properties: {
      type: { const: "agent_item" },
      itemType: { enum: ["user_message", "agent_message", "reasoning_summary"] },
      itemId: identifier,
      turnId: identifier,
      textHash: identifier,
    },
  },
  {
    type: "tool_call",
    required: ["protocol", "v", "seq", "type", "itemId", "callId", "callIndex", "name", "argumentsHash"],
    properties: {
      type: { const: "tool_call" },
      itemId: identifier,
      callId: identifier,
      callIndex: nonNegativeInteger,
      name: identifier,
      argumentsHash: identifier,
    },
  },
  {
    type: "tool_output",
    required: ["protocol", "v", "seq", "type", "itemId", "callId", "callIndex", "status", "outputHash"],
    properties: {
      type: { const: "tool_output" },
      itemId: identifier,
      callId: identifier,
      callIndex: nonNegativeInteger,
      status: { enum: ["cancelled", "denied", "error", "ok", "uncertain", "unknown_tool"] },
      outputHash: identifier,
    },
  },
  {
    type: "fault",
    required: ["protocol", "v", "seq", "type", "code", "resyncRequired"],
    properties: {
      type: { const: "fault" },
      code: { const: "backpressure_overflow" },
      resyncRequired: { const: true },
    },
  },
  {
    type: "result",
    required: ["protocol", "v", "seq", "type", "status", "threadId", "turnId"],
    properties: {
      type: { const: "result" },
      status: { enum: ["completed", "interrupted", "failed", "unknown"] },
      threadId: identifier,
      turnId: identifier,
    },
  },
];

function variantSchema(variant: EventVariant): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    required: variant.required,
    properties: { ...common, ...variant.properties },
  };
}

export const jsonlV1Schema: JsonSchema = Object.freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://nexora.dev/protocol/jsonl-v1.json",
  title: `${jsonlV1Protocol} v${jsonlV1Version} event`,
  description: "One stdout line of the stable-candidate JSONL contract. Every field is an allowlist; no prompt, text, arguments or output content appears.",
  oneOf: variants.map(variantSchema),
});
