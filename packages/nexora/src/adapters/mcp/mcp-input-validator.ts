import { Ajv2020 } from "ajv/dist/2020.js";

import type { JsonObject } from "../../domain/json-value.js";

export interface McpInputValidator {
  validate(input: unknown): boolean;
}

export type McpInputValidatorCompiler = (schema: JsonObject) => McpInputValidator | null;

/**
 * Draft 2020-12 validator for MCP tool arguments.
 *
 * Deliberately non-coercing: a model that sends `"5"` for an integer must get a
 * validation failure rather than a silent conversion, because the server would
 * otherwise receive data the model never wrote. Defaults, additional-property
 * removal and format checking are disabled for the same reason: validation must
 * not rewrite the arguments.
 *
 * A schema that cannot compile (unresolvable `$ref`, duplicate `$id`, invalid
 * keyword) returns null so the caller can skip that tool instead of registering
 * something it cannot check.
 */
export function createMcpInputValidatorCompiler(): McpInputValidatorCompiler {
  const ajv = new Ajv2020({
    strict: false,
    allErrors: false,
    validateFormats: false,
    validateSchema: false,
    coerceTypes: false,
    useDefaults: false,
    removeAdditional: false,
    allowUnionTypes: true,
  });
  return (schema) => {
    try {
      const validate = ajv.compile(schema);
      return { validate: (input: unknown) => validate(input) === true };
    } catch {
      return null;
    }
  };
}
