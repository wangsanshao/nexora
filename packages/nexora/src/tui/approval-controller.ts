import type {
  ApprovalResolver,
  ApprovalResolverInput,
  ApprovalResolverResult,
} from "../application/tools/approval-resolver.js";
import type { JsonValue } from "../domain/json-value.js";

export type TuiApprovalDecision = "approved" | "denied";

/** What the modal shows. Deliberately narrow: no raw tool arguments. */
export interface TuiApprovalRequest {
  readonly approvalId: string;
  readonly toolName: string;
  readonly risk: string;
  readonly purpose: string | null;
  readonly title: string;
  readonly target: string | null;
  readonly argumentsHash: string;
}

export interface TuiApprovalController {
  readonly resolver: ApprovalResolver;
  /** Oldest unresolved request, if any. */
  current(): TuiApprovalRequest | null;
  /** Resolves the oldest request; returns false when nothing is pending. */
  respond(decision: TuiApprovalDecision): boolean;
  cancel(reason?: string): void;
  onChange(listener: () => void): () => void;
}

interface PendingApproval {
  readonly request: TuiApprovalRequest;
  readonly settle: (result: ApprovalResolverResult) => void;
}

const maxTargetChars = 160;

/**
 * Bridges the scheduler's approval resolver to an interactive surface.
 *
 * Requests are queued FIFO (the scheduler may resolve several tool calls in
 * parallel) and settled exactly once, either by the user, by the caller's
 * abort signal, or by controller shutdown. Aborting always wins over a late
 * approval so a cancelled Turn never executes a side effect.
 */
export class InProcessApprovalController implements TuiApprovalController {
  readonly resolver: ApprovalResolver;
  readonly #queue: PendingApproval[] = [];
  readonly #listeners = new Set<() => void>();
  #closed = false;

  constructor() {
    this.resolver = { resolve: (input) => this.#request(input) };
  }

  current(): TuiApprovalRequest | null {
    return this.#queue[0]?.request ?? null;
  }

  respond(decision: TuiApprovalDecision): boolean {
    const pending = this.#queue.shift();
    if (!pending) return false;
    pending.settle({ status: decision, reason: decision === "approved" ? null : "user_denied" });
    this.#notify();
    return true;
  }

  cancel(reason = "approval_wait_cancelled"): void {
    const pending = this.#queue.splice(0);
    for (const entry of pending) {
      entry.settle({ status: "cancelled", reason });
    }
    if (pending.length > 0) this.#notify();
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Resolves everything pending and stops accepting new requests. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.cancel("approval_controller_closed");
    this.#listeners.clear();
  }

  #request(input: ApprovalResolverInput): Promise<ApprovalResolverResult> {
    if (this.#closed) {
      return Promise.resolve({ status: "cancelled", reason: "approval_controller_closed" });
    }
    if (input.signal.aborted) {
      return Promise.resolve({ status: "cancelled", reason: "approval_wait_cancelled" });
    }
    const request = toApprovalRequest(input);
    return new Promise<ApprovalResolverResult>((resolve) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        this.#remove(request.approvalId);
        resolve({ status: "cancelled", reason: "approval_wait_cancelled" });
        this.#notify();
      };
      input.signal.addEventListener("abort", onAbort, { once: true });
      this.#queue.push({
        request,
        settle: (result) => {
          if (settled) return;
          settled = true;
          input.signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
      });
      this.#notify();
    });
  }

  #remove(approvalId: string): void {
    const index = this.#queue.findIndex((entry) => entry.request.approvalId === approvalId);
    if (index >= 0) this.#queue.splice(index, 1);
  }

  #notify(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch {
        // Observers are advisory.
      }
    }
  }
}

export function toApprovalRequest(input: ApprovalResolverInput): TuiApprovalRequest {
  const purpose = input.purpose ?? null;
  const qualifier = purpose && purpose !== "execution" ? `${input.decision.risk}, ${purpose}` : input.decision.risk;
  return {
    approvalId: input.approvalId,
    toolName: input.intent.tool.name,
    risk: input.decision.risk,
    purpose,
    title: `approval · ${input.intent.tool.name} (${qualifier})`,
    target: extractTarget(input.intent.arguments),
    argumentsHash: input.intent.argumentsHash,
  };
}

/**
 * Only shows the target-ish string fields. Paths are the minimum a user needs
 * to judge a file tool, and they are already part of the workspace view.
 */
function extractTarget(argumentsJson: JsonValue): string | null {
  if (typeof argumentsJson !== "object" || argumentsJson === null || Array.isArray(argumentsJson)) return null;
  const argumentsObject = argumentsJson as { readonly [key: string]: JsonValue };
  for (const key of ["relativePath", "path", "cwd", "query"]) {
    const value = argumentsObject[key];
    if (typeof value === "string" && value.length > 0) return sanitize(value);
  }
  // Structured patches carry the path inside the first change.
  const changes = argumentsObject["changes"];
  if (Array.isArray(changes)) {
    const first = changes[0];
    if (typeof first === "object" && first !== null && !Array.isArray(first)) {
      const change = first as { readonly [key: string]: JsonValue };
      for (const key of ["relativePath", "path"]) {
        const value = change[key];
        if (typeof value === "string" && value.length > 0) return sanitize(value);
      }
    }
  }
  return null;
}

function sanitize(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return cleaned.length > maxTargetChars ? `${cleaned.slice(0, maxTargetChars)}…` : cleaned;
}
