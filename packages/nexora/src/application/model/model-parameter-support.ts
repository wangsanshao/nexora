/**
 * Which model parameters a transport can put on the wire (ADR-0047).
 *
 * Pure data plus a check, no SDK and no I/O, so configuration resolution and the
 * request builders share one answer. A parameter the transport cannot express is
 * an error, never silently dropped: the operator asked for a behaviour the
 * request would not carry.
 */
import type { JsonObject } from "../../domain/json-value.js";
import type { ModelCapabilities } from "../../domain/step-snapshot.js";
import type { ProviderKind } from "./provider-registry.js";

/** Parameters only the Responses transport implements; Chat and Messages have no wire mapping for them. */
export const responsesOnlyModelParameters = Object.freeze(["reasoning", "text", "service_tier"] as const);

export type ResponsesOnlyModelParameter = (typeof responsesOnlyModelParameters)[number];

/**
 * Returns the configured parameters the target cannot honour, in a fixed order.
 * `reasoning.summary` additionally needs the model's `reasoningSummaries`
 * capability; `"none"` asks for no summary and is always honourable.
 */
export function unsupportedModelParameters(
  kind: ProviderKind,
  capabilities: Pick<ModelCapabilities, "reasoningSummaries">,
  parameters: JsonObject,
): readonly ResponsesOnlyModelParameter[] {
  const configured = responsesOnlyModelParameters.filter((key) => parameters[key] !== undefined);
  if (kind !== "openai-responses") return configured;
  const unsupported: ResponsesOnlyModelParameter[] = [];
  const summary = (parameters["reasoning"] as JsonObject | undefined)?.["summary"];
  if (summary !== undefined && summary !== "none" && !capabilities.reasoningSummaries) unsupported.push("reasoning");
  return unsupported;
}
