import { hashText } from "../../domain/canonical-hash.js";
import type { CoreEvent } from "../../domain/core-events.js";

export type PublicDraftEvent =
  | {
      readonly protocol: "nexora.public.draft";
      readonly version: 0;
      readonly type: "turn";
      readonly status: string;
      readonly threadId: string;
      readonly turnId: string;
    }
  | {
      readonly protocol: "nexora.public.draft";
      readonly version: 0;
      readonly type: "model_item";
      readonly itemType: string;
      readonly itemId: string;
      readonly turnId: string;
      readonly stepId?: string;
      readonly textHash?: string;
      /**
       * Item lifecycle. Absent means `completed` (a durable item was appended).
       * Atomic items such as steered input emit `started` and then `completed`
       * so surfaces can treat every item uniformly.
       */
      readonly phase?: "started" | "completed";
    }
  | {
      readonly protocol: "nexora.public.draft";
      readonly version: 0;
      readonly type: "tool_call";
      readonly itemId: string;
      readonly callId: string;
      readonly callIndex: number;
      readonly name: string;
      readonly argumentsHash: string;
    }
  | {
      readonly protocol: "nexora.public.draft";
      readonly version: 0;
      readonly type: "tool_output";
      readonly itemId: string;
      readonly callId: string;
      readonly callIndex: number;
      readonly status: string;
      readonly outputHash: string;
    };

const protocol = "nexora.public.draft" as const;
const version = 0 as const;

/**
 * Projects one durable CoreEvent into zero or more public draft events.
 *
 * One record can yield two events: steered input is atomic, so it is announced
 * as `item/started` immediately followed by `item/completed`.
 */
export function projectCoreEventToPublicDrafts(event: CoreEvent): readonly PublicDraftEvent[] {
  const payload = event.event;
  if (payload.durability !== "durable") {
    return [];
  }
  switch (payload.type) {
    case "turn.queued":
    case "turn.completed":
    case "turn.failed":
    case "turn.interrupted":
    case "turn.recoverable":
      return [{ protocol, version, type: "turn", status: payload.type, threadId: event.threadId, turnId: payload.turnId }];
    case "turn.steerQueued": {
      // Steered input lands in the model window before sampling, so audiences
      // must see it as a committed item rather than only in a later snapshot.
      const item = {
        protocol,
        version,
        type: "model_item" as const,
        itemType: payload.itemType,
        itemId: payload.itemId,
        turnId: payload.turnId,
      };
      return [
        { ...item, phase: "started" },
        { ...item, phase: "completed" },
      ];
    }
    case "modelItem.appended": {
      const item = payload.item;
      if (item.itemType === "tool_call") {
        return [{
          protocol,
          version,
          type: "tool_call",
          itemId: item.itemId,
          callId: item.callId,
          callIndex: item.callIndex,
          name: item.name,
          argumentsHash: item.argumentsHash,
        }];
      }
      if (item.itemType === "tool_output") {
        return [{
          protocol,
          version,
          type: "tool_output",
          itemId: item.itemId,
          callId: item.callId,
          callIndex: item.callIndex,
          status: item.status,
          outputHash: item.outputHash,
        }];
      }
      return [{
        protocol,
        version,
        type: "model_item",
        itemType: item.itemType,
        itemId: item.itemId,
        turnId: item.turnId,
        ...("stepId" in item ? { stepId: item.stepId } : {}),
      }];
    }
    case "agentItem.appended":
      return [{
        protocol,
        version,
        type: "model_item",
        itemType: payload.item.itemType,
        itemId: payload.item.itemId,
        turnId: payload.item.turnId,
        textHash: hashText(payload.item.text),
      }];
    default:
      return [];
  }
}

export function projectCoreEventsToPublicDraft(events: readonly CoreEvent[]): readonly PublicDraftEvent[] {
  return Object.freeze(events.flatMap(projectCoreEventToPublicDrafts));
}
