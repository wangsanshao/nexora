import { decidePolicy, type PolicyConfig, type PolicyDecision, type PolicyEvaluationInput } from "../../domain/policy.js";

export class PolicyEngine {
  readonly #config: PolicyConfig;

  constructor(config: PolicyConfig) {
    this.#config = deepFreeze(structuredClone(config) as PolicyConfig);
  }

  evaluate(input: PolicyEvaluationInput): PolicyDecision {
    return decidePolicy(this.#config, input);
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  Object.freeze(value);
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return value;
}
