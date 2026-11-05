import { jsonlV1Schema } from "./jsonl-v1.js";

/** Machine-readable forms of the public protocol surfaces that are frozen. */
export const protocolSchemas = Object.freeze({
  "jsonl/v1": jsonlV1Schema,
});

export type ProtocolSchemaName = keyof typeof protocolSchemas;

export { jsonlV1EventTypes, jsonlV1Schema } from "./jsonl-v1.js";
