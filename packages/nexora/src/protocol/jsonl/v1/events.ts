import type { PublicDraftEvent } from "../../../application/projection/public-draft-events.js";
import type { TransportEvent } from "../../../transports/in-process/in-process-transport.js";

/** Stable-candidate JSONL version space. Separate from `nexora.public.draft`. */
export const jsonlV1Protocol = "nexora.jsonl" as const;
export const jsonlV1Version = 1 as const;

export type JsonlV1TurnStatus = "queued" | "completed" | "failed" | "interrupted" | "recoverable";

export type JsonlV1ModelItemType =
  | "user_message"
  | "assistant_message"
  | "reasoning_summary"
  | "provider_opaque_state";

export type JsonlV1AgentItemType = "user_message" | "agent_message" | "reasoning_summary";

export type JsonlV1ToolOutputStatus = "cancelled" | "denied" | "error" | "ok" | "uncertain" | "unknown_tool";

export type JsonlV1ResultStatus = "completed" | "interrupted" | "failed" | "unknown";

/**
 * One line of `jsonl/v1`. Fields are an explicit allowlist: no prompts,
 * assistant text, tool arguments or tool output ever appear here.
 */
export type JsonlV1Event =
  | {
      readonly protocol: typeof jsonlV1Protocol;
      readonly v: typeof jsonlV1Version;
      readonly seq: number;
      readonly type: "turn";
      readonly status: JsonlV1TurnStatus;
      readonly threadId: string;
      readonly turnId: string;
    }
  | {
      readonly protocol: typeof jsonlV1Protocol;
      readonly v: typeof jsonlV1Version;
      readonly seq: number;
      readonly type: "model_item";
      readonly itemType: JsonlV1ModelItemType;
      readonly itemId: string;
      readonly turnId: string;
      readonly stepId?: string;
    }
  | {
      readonly protocol: typeof jsonlV1Protocol;
      readonly v: typeof jsonlV1Version;
      readonly seq: number;
      readonly type: "agent_item";
      readonly itemType: JsonlV1AgentItemType;
      readonly itemId: string;
      readonly turnId: string;
      readonly textHash: string;
    }
  | {
      readonly protocol: typeof jsonlV1Protocol;
      readonly v: typeof jsonlV1Version;
      readonly seq: number;
      readonly type: "tool_call";
      readonly itemId: string;
      readonly callId: string;
      readonly callIndex: number;
      readonly name: string;
      readonly argumentsHash: string;
    }
  | {
      readonly protocol: typeof jsonlV1Protocol;
      readonly v: typeof jsonlV1Version;
      readonly seq: number;
      readonly type: "tool_output";
      readonly itemId: string;
      readonly callId: string;
      readonly callIndex: number;
      readonly status: JsonlV1ToolOutputStatus;
      readonly outputHash: string;
    }
  | {
      readonly protocol: typeof jsonlV1Protocol;
      readonly v: typeof jsonlV1Version;
      readonly seq: number;
      readonly type: "fault";
      readonly code: "backpressure_overflow";
      readonly resyncRequired: true;
    }
  | {
      readonly protocol: typeof jsonlV1Protocol;
      readonly v: typeof jsonlV1Version;
      readonly seq: number;
      readonly type: "result";
      readonly status: JsonlV1ResultStatus;
      readonly threadId: string;
      readonly turnId: string;
    };

const turnStatuses: ReadonlyMap<string, JsonlV1TurnStatus> = new Map([
  ["turn.queued", "queued"],
  ["turn.completed", "completed"],
  ["turn.failed", "failed"],
  ["turn.interrupted", "interrupted"],
  ["turn.recoverable", "recoverable"],
]);

const modelItemTypes: ReadonlySet<string> = new Set<JsonlV1ModelItemType>([
  "user_message",
  "assistant_message",
  "reasoning_summary",
  "provider_opaque_state",
]);

const agentItemTypes: ReadonlyMap<string, JsonlV1AgentItemType> = new Map([
  ["userMessage", "user_message"],
  ["agentMessage", "agent_message"],
  ["reasoningSummary", "reasoning_summary"],
]);

const toolOutputStatuses: ReadonlySet<string> = new Set<JsonlV1ToolOutputStatus>([
  "cancelled",
  "denied",
  "error",
  "ok",
  "uncertain",
  "unknown_tool",
]);

/**
 * Projects one transport delivery into `jsonl/v1`. `seq` is the line number of
 * the emitted stream (the transport's own sequence stays internal so that
 * allowlist drops cannot create gaps on stdout). Unknown internal event shapes
 * are dropped rather than widened, so the schema stays an allowlist.
 */
export function projectTransportEventToJsonlV1(item: TransportEvent, seq: number): JsonlV1Event | null {
  assertSequence(seq);
  if (item.kind === "fault") {
    return {
      protocol: jsonlV1Protocol,
      v: jsonlV1Version,
      seq,
      type: "fault",
      code: item.code,
      resyncRequired: true,
    };
  }
  return projectPublicDraftToJsonlV1(item.event, seq);
}

export function projectPublicDraftToJsonlV1(event: PublicDraftEvent, seq: number): JsonlV1Event | null {
  assertSequence(seq);
  switch (event.type) {
    case "turn": {
      const status = turnStatuses.get(event.status);
      if (!status) return null;
      return {
        protocol: jsonlV1Protocol,
        v: jsonlV1Version,
        seq,
        type: "turn",
        status,
        threadId: event.threadId,
        turnId: event.turnId,
      };
    }
    case "model_item": {
      // `jsonl/v1` only records committed items; a `started` phase is a surface
      // hint and must not duplicate the line.
      if (event.phase === "started") return null;
      if (modelItemTypes.has(event.itemType)) {
        return {
          protocol: jsonlV1Protocol,
          v: jsonlV1Version,
          seq,
          type: "model_item",
          itemType: event.itemType as JsonlV1ModelItemType,
          itemId: event.itemId,
          turnId: event.turnId,
          ...(event.stepId === undefined ? {} : { stepId: event.stepId }),
        };
      }
      const agentItemType = agentItemTypes.get(event.itemType);
      if (agentItemType && event.textHash !== undefined) {
        return {
          protocol: jsonlV1Protocol,
          v: jsonlV1Version,
          seq,
          type: "agent_item",
          itemType: agentItemType,
          itemId: event.itemId,
          turnId: event.turnId,
          textHash: event.textHash,
        };
      }
      return null;
    }
    case "tool_call":
      return {
        protocol: jsonlV1Protocol,
        v: jsonlV1Version,
        seq,
        type: "tool_call",
        itemId: event.itemId,
        callId: event.callId,
        callIndex: event.callIndex,
        name: event.name,
        argumentsHash: event.argumentsHash,
      };
    case "tool_output": {
      if (!toolOutputStatuses.has(event.status)) return null;
      return {
        protocol: jsonlV1Protocol,
        v: jsonlV1Version,
        seq,
        type: "tool_output",
        itemId: event.itemId,
        callId: event.callId,
        callIndex: event.callIndex,
        status: event.status as JsonlV1ToolOutputStatus,
        outputHash: event.outputHash,
      };
    }
    default:
      return null;
  }
}

/** The final line of a completed CLI stream; it is not a transport event. */
export function createJsonlV1Result(input: {
  readonly seq: number;
  readonly status: JsonlV1ResultStatus;
  readonly threadId: string;
  readonly turnId: string;
}): JsonlV1Event {
  assertSequence(input.seq);
  return {
    protocol: jsonlV1Protocol,
    v: jsonlV1Version,
    seq: input.seq,
    type: "result",
    status: input.status,
    threadId: input.threadId,
    turnId: input.turnId,
  };
}

function assertSequence(seq: number): void {
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new TypeError("jsonl/v1 seq must be a positive integer");
  }
}
