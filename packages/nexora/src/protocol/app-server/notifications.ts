import type { AgentStreamDelta } from "../../application/agent/stream-delta.js";
import type { ApprovalRequestView } from "../../application/approval/approval-queue.js";
import type { PublicDraftEvent } from "../../application/projection/public-draft-events.js";
import type { JsonValue } from "../../domain/json-value.js";
import type { AppServerNotificationMethod } from "./experimental.js";

export interface AppServerNotification {
  readonly method: AppServerNotificationMethod;
  readonly params: { readonly [key: string]: JsonValue };
}

/**
 * Audience projection for the experimental app-server (ADR-0034).
 *
 * Only durable observations are forwarded, and only as ids/statuses/hashes: raw
 * tool arguments and outputs never enter the protocol. Text content reaches
 * clients through advisory deltas and through `thread/read` on demand.
 */
export function projectDraftEventToNotification(
  event: PublicDraftEvent,
  seq: number,
  threadId: string,
): AppServerNotification | null {
  if (event.type === "turn") {
    const method = turnMethod(event.status);
    if (method === "turn/started") {
      return { method, params: { seq, threadId, turnId: event.turnId } };
    }
    if (method === "turn/failed" && event.status === "turn.recoverable") {
      return { method, params: { seq, threadId, turnId: event.turnId, recoverable: true } };
    }
    return { method, params: { seq, threadId, turnId: event.turnId } };
  }
  if (event.type === "tool_call") {
    return {
      method: "item/started",
      params: {
        seq,
        threadId,
        itemId: event.itemId,
        itemType: "tool_call",
        callId: event.callId,
        callIndex: event.callIndex,
        name: event.name,
        argumentsHash: event.argumentsHash,
      },
    };
  }
  if (event.type === "tool_output") {
    return {
      method: "item/completed",
      params: {
        seq,
        threadId,
        itemId: event.itemId,
        itemType: "tool_output",
        callId: event.callId,
        callIndex: event.callIndex,
        status: event.status,
        outputHash: event.outputHash,
      },
    };
  }
  return {
    method: event.phase === "started" ? "item/started" : "item/completed",
    params: {
      seq,
      threadId,
      itemId: event.itemId,
      itemType: event.itemType,
      turnId: event.turnId,
      ...(event.textHash === undefined ? {} : { textHash: event.textHash }),
    },
  };
}

export function projectStreamDeltaToNotification(
  delta: AgentStreamDelta,
  seq: number,
  threadId: string,
): AppServerNotification {
  return {
    method: delta.kind === "text" ? "item/agentMessage/delta" : "item/reasoningSummary/delta",
    params: {
      seq,
      threadId,
      turnId: delta.turnId,
      stepId: delta.stepId,
      itemId: delta.providerItemId,
      delta: delta.delta,
    },
  };
}

export function approvalRequestedNotification(view: ApprovalRequestView, seq: number, threadId: string): AppServerNotification {
  return {
    method: "approval/requested",
    params: {
      seq,
      threadId,
      approvalId: view.approvalId,
      toolName: view.toolName,
      risk: view.risk,
      ...(view.purpose === null ? {} : { purpose: view.purpose }),
      ...(view.target === null ? {} : { target: view.target }),
      argumentsHash: view.argumentsHash,
    },
  };
}

export function faultNotification(seq: number, threadId: string, code: string): AppServerNotification {
  return { method: "fault", params: { seq, threadId, code, resyncRequired: true } };
}

export function threadStartedNotification(seq: number, threadId: string): AppServerNotification {
  return { method: "thread/started", params: { seq, threadId } };
}

function turnMethod(status: string): AppServerNotificationMethod {
  switch (status) {
    case "turn.queued":
      return "turn/started";
    case "turn.completed":
      return "turn/completed";
    case "turn.interrupted":
      return "turn/interrupted";
    default:
      return "turn/failed";
  }
}
