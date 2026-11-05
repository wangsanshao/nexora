import type { LogLevel } from "../ports/logger.js";

/** Channels that consume log records. Each has its own projection policy. */
export const logAudiences = Object.freeze(["local-log", "otel", "doctor-bundle"] as const);
export type LogAudience = (typeof logAudiences)[number];

export interface LogRecord {
  readonly time: string;
  readonly level: LogLevel;
  readonly event: string;
  readonly bindings: Readonly<Record<string, unknown>>;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly error: unknown;
}

/** Keys whose values are conversation or file content; never logged. */
export const contentFieldKeys: ReadonlySet<string> = new Set([
  "arguments",
  "argumentsjson",
  "base64",
  "body",
  "content",
  "contents",
  "database64",
  "diff",
  "filetext",
  "images",
  "input",
  "items",
  "messages",
  "output",
  "patch",
  "prompt",
  "requestbody",
  "responsebody",
  "stderr",
  "stdout",
  "summary",
  "text",
  "tooloutput",
]);

/** Keys that look like credentials; dropped even when a caller passes one. */
export const secretFieldPattern = /(?:authorization|cookie|api[-_]?key|secret|password|passwd|token|credential|private[-_]?key|session[-_]?key|bearer)/i;

/** Value shapes that are credentials regardless of the key. */
export const secretValuePatterns: readonly RegExp[] = Object.freeze([
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]{16,}/g,
]);

/** Keys the logger owns; a caller field cannot overwrite them. */
export const reservedLogKeys: ReadonlySet<string> = new Set([
  "time",
  "level",
  "event",
  "error",
  "invocationId",
  "threadId",
  "turnId",
  "stepId",
  "callId",
]);

export interface LogBounds {
  readonly maxDepth: number;
  readonly maxEntries: number;
  readonly maxArrayItems: number;
  readonly maxStringBytes: number;
  readonly maxRecordBytes: number;
}

export const defaultLogBounds: LogBounds = Object.freeze({
  maxDepth: 4,
  maxEntries: 32,
  maxArrayItems: 24,
  maxStringBytes: 512,
  maxRecordBytes: 8_192,
});

/** Fields an external telemetry surface may carry; no identifiers, no content. */
export const telemetryAttributeKeys: readonly string[] = Object.freeze([
  "provider",
  "model",
  "mode",
  "status",
  "code",
  "kind",
  "reason",
  "retryable",
  "attempt",
  "delayMs",
  "retries",
  "stepOrdinal",
  "toolName",
  "toolCount",
  "count",
  "droppedCount",
  "records",
  "bytes",
  "truncated",
  "durationMs",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cachedInputTokens",
  "reasoningOutputTokens",
  "serviceTier",
  "estimatedTokens",
  "compacted",
  "keptItems",
  "projection",
  "dispatch",
]);

export function isTelemetryAttributeKey(key: string): boolean {
  return telemetryAttributeKeys.includes(key);
}
