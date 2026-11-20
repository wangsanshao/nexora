import { durabilityAtLeast, type DurabilityCapability } from "../../domain/durability.js";
import type { ToolSideEffect } from "./tool-registry.js";

export interface SideEffectGateInput {
  readonly tool: {
    readonly name: string;
    readonly sideEffect: ToolSideEffect;
    /** Structural proof that re-execution is detectable rather than duplicated. */
    readonly duplicateExecutionGuard?: "preimage";
  };
}

export type SideEffectGateDecision =
  | { readonly outcome: "allow" }
  | { readonly outcome: "deny"; readonly reasonCode: string };

export interface SideEffectSafetyGate {
  decide(input: SideEffectGateInput): SideEffectGateDecision;
}

export interface ProductionSideEffectSafetyGateOptions {
  readonly durability: DurabilityCapability;
  readonly allowedWriteTools?: readonly string[];
}

export class DefaultSideEffectSafetyGate implements SideEffectSafetyGate {
  decide(input: SideEffectGateInput): SideEffectGateDecision {
    return input.tool.sideEffect === "none" || input.tool.sideEffect === "read"
      ? { outcome: "allow" }
      : { outcome: "deny", reasonCode: "stage3_side_effects_disabled" };
  }
}

/**
 * Builds the gate for an invocation. Without an explicit operator
 * acknowledgement the capability is downgraded to `none`, so the reason is the
 * same as an unverified store and no write tool can pass.
 */
export function createWriteToolGate(options: {
  readonly accepted: boolean;
  readonly allowedWriteTools: readonly string[];
}): (durability: DurabilityCapability) => SideEffectSafetyGate {
  return (durability) => new ProductionSideEffectSafetyGate({
    durability: options.accepted ? durability : { tier: "none", reasonCode: "production_durability_unverified" },
    allowedWriteTools: options.allowedWriteTools,
  });
}

/**
 * Allows write tools only when three independent facts hold: the storage claims
 * at least process-crash durability, the tool is explicitly allowlisted for this
 * invocation, and the tool's duplicate execution is detectable (preimage check).
 *
 * `process` is allowed here and delegated to the policy layer, which maps it to
 * `dangerous-host-access` risk and requires on-risk approval. A child process
 * can outlive a killed parent and has no preimage, so crash recovery no longer
 * guarantees idempotency for it; the human approval is the safety net.
 *
 * `network` stays denied even at a higher tier: no MCP tool currently maps to
 * this side effect, and a repeated request has no preimage that would turn a
 * duplicate into an error. Keep it closed until a real network tool exists.
 */
export class ProductionSideEffectSafetyGate implements SideEffectSafetyGate {
  readonly #durability: DurabilityCapability;
  readonly #allowedWriteTools: ReadonlySet<string>;

  constructor(options: ProductionSideEffectSafetyGateOptions) {
    this.#durability = options.durability;
    this.#allowedWriteTools = new Set(options.allowedWriteTools ?? []);
  }

  decide(input: SideEffectGateInput): SideEffectGateDecision {
    if (input.tool.sideEffect === "none" || input.tool.sideEffect === "read") {
      return { outcome: "allow" };
    }
    if (input.tool.sideEffect === "process") {
      // The policy layer already ranked this as dangerous-host-access and will
      // prompt for approval before execution; the gate only guards durability.
      return { outcome: "allow" };
    }
    if (input.tool.sideEffect === "network") {
      return { outcome: "deny", reasonCode: "production_side_effect_not_allowed" };
    }
    if (!durabilityAtLeast(this.#durability.tier, "process-crash")) {
      return { outcome: "deny", reasonCode: this.#durability.reasonCode ?? "durability_tier_insufficient" };
    }
    if (!this.#allowedWriteTools.has(input.tool.name)) {
      return { outcome: "deny", reasonCode: "write_tool_not_allowed" };
    }
    if (input.tool.duplicateExecutionGuard !== "preimage") {
      return { outcome: "deny", reasonCode: "duplicate_guard_missing" };
    }
    return { outcome: "allow" };
  }
}
