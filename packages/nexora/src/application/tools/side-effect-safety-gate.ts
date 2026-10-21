import type { ToolSideEffect } from "./tool-registry.js";

export interface SideEffectGateInput {
  readonly tool: {
    readonly name: string;
    readonly sideEffect: ToolSideEffect;
  };
}

export type SideEffectGateDecision =
  | { readonly outcome: "allow" }
  | { readonly outcome: "deny"; readonly reasonCode: string };

export interface SideEffectSafetyGate {
  decide(input: SideEffectGateInput): SideEffectGateDecision;
}

export interface ProductionDurabilityCapability {
  readonly verified: boolean;
  readonly reasonCode?: string;
}

export interface ProductionSideEffectSafetyGateOptions {
  readonly durability: ProductionDurabilityCapability;
  readonly allowedWriteTools?: readonly string[];
}

export class DefaultSideEffectSafetyGate implements SideEffectSafetyGate {
  decide(input: SideEffectGateInput): SideEffectGateDecision {
    return input.tool.sideEffect === "none" || input.tool.sideEffect === "read"
      ? { outcome: "allow" }
      : { outcome: "deny", reasonCode: "stage3_side_effects_disabled" };
  }
}

export class ProductionSideEffectSafetyGate implements SideEffectSafetyGate {
  readonly #durability: ProductionDurabilityCapability;
  readonly #allowedWriteTools: ReadonlySet<string>;

  constructor(options: ProductionSideEffectSafetyGateOptions) {
    this.#durability = options.durability;
    this.#allowedWriteTools = new Set(options.allowedWriteTools ?? []);
  }

  decide(input: SideEffectGateInput): SideEffectGateDecision {
    if (input.tool.sideEffect === "none" || input.tool.sideEffect === "read") {
      return { outcome: "allow" };
    }
    if (!this.#durability.verified) {
      return { outcome: "deny", reasonCode: this.#durability.reasonCode ?? "production_durability_unverified" };
    }
    if (input.tool.sideEffect === "write" && this.#allowedWriteTools.has(input.tool.name)) {
      return { outcome: "allow" };
    }
    return { outcome: "deny", reasonCode: "production_side_effect_not_allowed" };
  }
}
