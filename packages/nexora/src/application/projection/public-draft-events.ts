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

export function projectCoreEventToPublicDraft(event: CoreEvent): PublicDraftEvent | null {
  const payload = event.event;
  if (payload.durability !== "durable") {
    return null;
  }
  switch (payload.type) {
    case "turn.queued":
    case "turn.completed":
    case "turn.failed":
    case "turn.interrupted":
    case "turn.recoverable":
      return { protocol, version, type: "turn", status: payload.type, threadId: event.threadId, turnId: payload.turnId };
    case "turn.steerQueued":
      // Steered input lands in the model window before sampling, so audiences
      // must see it as a committed item rather than only in a later snapshot.
      return {
        protocol,
        version,
        type: "model_item",
        itemType: payload.itemType,
        itemId: payload.itemId,
        turnId: payload.turnId,
      };
    case "modelItem.appended": {
      const item = payload.item;
      if (item.itemType === "tool_call") {
        return {
          protocol,
          version,
          type: "tool_call",
          itemId: item.itemId,
          callId: item.callId,
          callIndex: item.callIndex,
          name: item.name,
          argumentsHash: item.argumentsHash,
        };
      }
      if (item.itemType === "tool_output") {
        return {
          protocol,
          version,
          type: "tool_output",
          itemId: item.itemId,
          callId: item.callId,
          callIndex: item.callIndex,
          status: item.status,
          outputHash: item.outputHash,
        };
      }
      return {
        protocol,
        version,
        type: "model_item",
        itemType: item.itemType,
        itemId: item.itemId,
        turnId: item.turnId,
        ...("stepId" in item ? { stepId: item.stepId } : {}),
      };
    }
    case "agentItem.appended":
      return {
        protocol,
        version,
        type: "model_item",
        itemType: payload.item.itemType,
        itemId: payload.item.itemId,
        turnId: payload.item.turnId,
        textHash: hashText(payload.item.text),
      };
    default:
      return null;
  }
}

export function projectCoreEventsToPublicDraft(events: readonly CoreEvent[]): readonly PublicDraftEvent[] {
  return Object.freeze(events.map(projectCoreEventToPublicDraft).filter((event): event is PublicDraftEvent => event !== null));
}
