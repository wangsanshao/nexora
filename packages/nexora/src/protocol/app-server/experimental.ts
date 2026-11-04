/**
 * Experimental app-server surface version space.
 *
 * Deliberately independent of `nexora.jsonl` / v1: the app-server carries
 * request/response framing and may change shape without touching the stable
 * JSONL contract (ADR-0014, TECHNICAL_DESIGN 12.5).
 */
export const appServerProtocol = "nexora.app-server";
export const appServerRevision = 1;

export const appServerMethods = [
  "initialize",
  "thread/create",
  "thread/resume",
  "thread/list",
  "thread/read",
  "turn/start",
  "turn/interrupt",
  "approval/respond",
  "config/read",
  "model/list",
  "shutdown",
] as const;

export type AppServerMethod = (typeof appServerMethods)[number];

/** Declared in the protocol but rejected with `unsupported_method` for now. */
export const appServerUnsupportedMethods = ["turn/steer"] as const;

export const appServerNotifications = [
  "thread/started",
  "turn/started",
  "item/started",
  "item/updated",
  "item/completed",
  "item/agentMessage/delta",
  "item/reasoningSummary/delta",
  "approval/requested",
  "turn/completed",
  "turn/failed",
  "turn/interrupted",
  "fault",
] as const;

export type AppServerNotificationMethod = (typeof appServerNotifications)[number];

export const appServerCapabilities = Object.freeze({
  approval: true,
  steering: false,
  threads: true,
});

export const appServerLimits = Object.freeze({
  /**
   * One NDJSON line, including the newline. Sized for one Turn with the full
   * bounded image budget encoded as base64 (4 * ceil(1 MiB / 3) plus JSON).
   */
  maxLineBytes: 2_097_152,
  maxPendingRequests: 8,
  /** Queued notifications before the connection faults and asks for resync. */
  maxQueuedNotifications: 256,
  maxSnapshotTurns: 100,
  maxSnapshotItems: 200,
  maxPromptBytes: 16_384,
  maxApprovalIdChars: 128,
  maxThreadIdChars: 128,
  maxThreadListLimit: 100,
  maxListedThreads: 100,
});
