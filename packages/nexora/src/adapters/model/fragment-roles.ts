import type { CapturedContextFragment } from "../../domain/step-snapshot.js";
import { ModelProviderError } from "../../ports/model-provider.js";

/**
 * Fragment role contract for the Chat Completions and Messages adapters
 * (ADR-0050). Producers should emit `system` fragments only; the snapshot
 * format still allows `developer` and `user`, so every adapter maps them
 * explicitly instead of forwarding the role to a wire that may not know it:
 *
 * - `system` stays `system`.
 * - `developer` becomes `system` on these wires. The Messages API has no
 *   developer role, and `system` is the one instruction role every
 *   OpenAI-compatible server is guaranteed to understand.
 * - `user` stays a user turn placed before the conversation.
 *
 * Anything else cannot come from a validated snapshot; it fails the request
 * (non-retryable) rather than reaching the Provider.
 */
export function fragmentWireRole(fragment: Pick<CapturedContextFragment, "role" | "key">): "system" | "user" {
  switch (fragment.role) {
    case "system":
    case "developer":
      return "system";
    case "user":
      return "user";
    default:
      throw new ModelProviderError("Request is not valid for this model", {
        kind: "protocol",
        code: "unsupported_fragment_role",
        requestId: null,
      });
  }
}
