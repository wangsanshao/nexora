import { describe, expect, it } from "vitest";

import {
  DefaultSideEffectSafetyGate,
  ProductionSideEffectSafetyGate,
  createWriteToolGate,
} from "../../../src/application/tools/side-effect-safety-gate.js";
import type { DurabilityCapability } from "../../../src/domain/durability.js";

const processCrash: DurabilityCapability = { tier: "process-crash", reasonCode: null };

function decide(
  gate: ProductionSideEffectSafetyGate,
  tool: { readonly name: string; readonly sideEffect: "none" | "read" | "write" | "process" | "network"; readonly duplicateExecutionGuard?: "preimage" },
) {
  return gate.decide({ tool });
}

describe("production side effect gate", () => {
  it("always allows tools without side effects", () => {
    const gate = new ProductionSideEffectSafetyGate({ durability: { tier: "none", reasonCode: "unverified" } });
    expect(decide(gate, { name: "read_file", sideEffect: "read" })).toEqual({ outcome: "allow" });
    expect(decide(gate, { name: "noop", sideEffect: "none" })).toEqual({ outcome: "allow" });
  });

  it("denies writes without a durability tier using the capability reason", () => {
    const gate = new ProductionSideEffectSafetyGate({
      durability: { tier: "none", reasonCode: "production_durability_unverified" },
      allowedWriteTools: ["apply_patch"],
    });
    expect(decide(gate, { name: "apply_patch", sideEffect: "write", duplicateExecutionGuard: "preimage" }))
      .toEqual({ outcome: "deny", reasonCode: "production_durability_unverified" });

    const noReason = new ProductionSideEffectSafetyGate({ durability: { tier: "none", reasonCode: null }, allowedWriteTools: ["apply_patch"] });
    expect(decide(noReason, { name: "apply_patch", sideEffect: "write", duplicateExecutionGuard: "preimage" }))
      .toEqual({ outcome: "deny", reasonCode: "durability_tier_insufficient" });
  });

  it("requires the tool to be allowlisted and to make duplicates detectable", () => {
    const notListed = new ProductionSideEffectSafetyGate({ durability: processCrash, allowedWriteTools: [] });
    expect(decide(notListed, { name: "apply_patch", sideEffect: "write", duplicateExecutionGuard: "preimage" }))
      .toEqual({ outcome: "deny", reasonCode: "write_tool_not_allowed" });

    const noGuard = new ProductionSideEffectSafetyGate({ durability: processCrash, allowedWriteTools: ["apply_patch"] });
    expect(decide(noGuard, { name: "apply_patch", sideEffect: "write" }))
      .toEqual({ outcome: "deny", reasonCode: "duplicate_guard_missing" });
  });

  it("allows a guarded write at process-crash tier", () => {
    const gate = new ProductionSideEffectSafetyGate({ durability: processCrash, allowedWriteTools: ["apply_patch"] });
    expect(decide(gate, { name: "apply_patch", sideEffect: "write", duplicateExecutionGuard: "preimage" }))
      .toEqual({ outcome: "allow" });
  });

  it("allows process regardless of tier and keeps network denied", () => {
    const gate = new ProductionSideEffectSafetyGate({ durability: { tier: "none", reasonCode: null }, allowedWriteTools: ["apply_patch"] });
    expect(decide(gate, { name: "exec", sideEffect: "process" })).toEqual({ outcome: "allow" });

    const highTier = new ProductionSideEffectSafetyGate({ durability: { tier: "os-crash", reasonCode: null }, allowedWriteTools: ["apply_patch"] });
    expect(decide(highTier, { name: "exec", sideEffect: "process" })).toEqual({ outcome: "allow" });
    expect(decide(highTier, { name: "fetch", sideEffect: "network" }))
      .toEqual({ outcome: "deny", reasonCode: "production_side_effect_not_allowed" });
  });

  it("downgrades the capability when the operator has not accepted the tier", () => {
    const unaccepted = createWriteToolGate({ accepted: false, allowedWriteTools: ["apply_patch"] });
    expect(unaccepted(processCrash).decide({ tool: { name: "apply_patch", sideEffect: "write", duplicateExecutionGuard: "preimage" } }))
      .toEqual({ outcome: "deny", reasonCode: "production_durability_unverified" });

    const accepted = createWriteToolGate({ accepted: true, allowedWriteTools: ["apply_patch"] });
    expect(accepted(processCrash).decide({ tool: { name: "apply_patch", sideEffect: "write", duplicateExecutionGuard: "preimage" } }))
      .toEqual({ outcome: "allow" });
  });

  it("leaves the default gate closed for every side effect", () => {
    const gate = new DefaultSideEffectSafetyGate();
    expect(gate.decide({ tool: { name: "apply_patch", sideEffect: "write" } }))
      .toEqual({ outcome: "deny", reasonCode: "stage3_side_effects_disabled" });
  });
});
