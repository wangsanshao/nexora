import { responsesOnlyModelParameters } from "../../application/model/model-parameter-support.js";
import type { JsonObject } from "../../domain/json-value.js";
import { ModelProviderError } from "../../ports/model-provider.js";

/**
 * Chat Completions and Messages have no wire mapping for reasoning, verbosity or
 * service tier. Configuration resolution already rejects them for the selected
 * model; this is the backstop for a snapshot built any other way, so the
 * request fails (non-retryable) instead of dropping what the operator asked for.
 */
export function assertNoResponsesOnlyParameters(parameters: JsonObject): void {
  for (const key of responsesOnlyModelParameters) {
    if (parameters[key] !== undefined) {
      throw new ModelProviderError("Request is not valid for this model", {
        kind: "protocol",
        code: "unsupported_model_parameter",
        requestId: null,
      });
    }
  }
}
