import type { ThreadId, ThreadLifecycle } from "../domain/model.js";
import type { ThreadProjectionSummary } from "../ports/projection-store.js";

/** Row shown by the resume picker. */
export interface TuiThreadSummary {
  readonly threadId: ThreadId;
  readonly lifecycle: ThreadLifecycle;
  readonly updatedAtMs: number;
  readonly activeTurnId: string | null;
}

export interface ThreadCatalog {
  list(): Promise<readonly TuiThreadSummary[]>;
}

export function toThreadSummary(summary: ThreadProjectionSummary): TuiThreadSummary {
  return {
    threadId: summary.threadId,
    lifecycle: summary.lifecycle,
    updatedAtMs: summary.updatedAtMs,
    activeTurnId: summary.activeTurnId,
  };
}

/** Stable, timezone-free rendering so snapshot tests do not vary by machine. */
export function formatUpdatedAt(updatedAtMs: number): string {
  const date = new Date(updatedAtMs);
  if (Number.isNaN(date.getTime())) return "unknown";
  return date.toISOString().slice(0, 16).replace("T", " ");
}
