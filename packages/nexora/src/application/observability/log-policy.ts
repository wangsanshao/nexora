import { logLevelRank, type LogLevel } from "../../ports/logger.js";
import type { LogAudience } from "../../domain/log-record.js";

/**
 * Audience policy for log-derived channels.
 *
 * `local-log` may carry bound identifiers and redacted operational fields.
 * `otel` drops identifiers and free-form fields entirely: metric and trace
 * attributes with thread/turn/call ids would explode cardinality. A
 * `doctor-bundle` keeps the invocation id and stable codes only, because a
 * bundle is shared outside the machine while conversation identifiers are not.
 *
 * Public JSONL and the app-server DTOs have their own allowlist projectors; they
 * never consume this policy and never receive a log record.
 */

export interface AudiencePolicy {
  readonly minimumLevel: LogLevel;
  readonly identifiers: "all" | "invocation" | "none";
  readonly fields: readonly string[] | "all";
}

const identifierKeys = Object.freeze(["invocationId", "threadId", "turnId", "stepId", "callId"] as const);

/** Operation-shaped fields only; none of these can carry model or file content. */
const operationalFields = Object.freeze([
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
] as const);

export const audiencePolicies: Readonly<Record<LogAudience, AudiencePolicy>> = Object.freeze({
  "local-log": Object.freeze({ minimumLevel: "debug", identifiers: "all", fields: "all" }),
  otel: Object.freeze({ minimumLevel: "info", identifiers: "none", fields: operationalFields }),
  "doctor-bundle": Object.freeze({ minimumLevel: "warn", identifiers: "invocation", fields: operationalFields }),
});

export type ProjectedLogRecord = Readonly<Record<string, unknown>>;

/**
 * Drops a record the audience may not receive. `event` and `level` survive
 * every audience; identifiers and fields follow the policy above.
 */
export function projectLogRecord(
  record: ProjectedLogRecord,
  audience: LogAudience,
  level: LogLevel,
): ProjectedLogRecord | null {
  const policy = audiencePolicies[audience];
  if (logLevelRank(level) < logLevelRank(policy.minimumLevel)) return null;

  const projected: Record<string, unknown> = {
    event: record["event"],
    level,
  };
  for (const key of identifierKeys) {
    if (policy.identifiers === "none") break;
    if (policy.identifiers === "invocation" && key !== "invocationId") continue;
    if (record[key] !== undefined) projected[key] = record[key];
  }
  if (policy.fields === "all") {
    for (const [key, value] of Object.entries(record)) {
      if (key === "event" || key === "level" || identifierKeys.includes(key as (typeof identifierKeys)[number])) continue;
      projected[key] = value;
    }
    return projected;
  }
  for (const key of policy.fields) {
    if (record[key] !== undefined) projected[key] = record[key];
  }
  const error = record["error"];
  if (error !== null && typeof error === "object" && "code" in error) {
    projected["errorCode"] = (error as { readonly code: unknown }).code;
  }
  return projected;
}
