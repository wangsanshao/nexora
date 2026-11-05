import type { JsonValue } from "../../domain/json-value.js";
import type { ApprovalMode, PermissionProfile } from "../../domain/policy.js";
import type { ModelRetryPolicy } from "../agent/model-request-retry.js";
import { parseMcpConfig, type McpConfig } from "../tools/mcp-config.js";
import { applyConfigMigrations, currentConfigSchemaVersion, planConfigMigration, readConfigSchemaVersion } from "./migrations.js";

export type ConfigErrorCode = "CONFIG_INVALID" | "CONFIG_POLICY_VIOLATION" | "CONFIG_JSONC_INVALID" | "CONFIG_SCHEMA_UNSUPPORTED";

const errorMessages: Record<ConfigErrorCode, string> = {
  CONFIG_INVALID: "Configuration is invalid.",
  CONFIG_POLICY_VIOLATION: "Configuration violates layer policy.",
  CONFIG_JSONC_INVALID: "Configuration JSONC is invalid.",
  CONFIG_SCHEMA_UNSUPPORTED: "Configuration schemaVersion is not supported.",
};

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;

  constructor(code: ConfigErrorCode = "CONFIG_INVALID") {
    super(errorMessages[code]);
    this.name = "ConfigError";
    this.code = code;
  }
}

export interface ConfigModelParameters {
  readonly temperature?: number;
  readonly top_p?: number;
  readonly max_output_tokens?: number;
}

export interface ConfigContextBudget {
  readonly contextWindowTokens: number;
  readonly reserveOutputTokens: number;
  readonly compactAtRatio: number;
}

export type ConfigProvider = "scripted" | "openai";

export interface ConfigPatch {
  readonly provider?: ConfigProvider;
  readonly stateDir?: string;
  readonly modelName?: string;
  readonly modelParameters?: ConfigModelParameters;
  readonly retryPolicy?: Partial<ModelRetryPolicy>;
  readonly contextBudget?: Partial<ConfigContextBudget>;
  readonly permissionProfile?: PermissionProfile;
  readonly approvalMode?: ApprovalMode;
  /** MCP servers from the user layer; validated by the MCP document parser. */
  readonly mcp?: McpConfig;
}

export interface EffectiveConfig {
  readonly provider: ConfigProvider;
  readonly stateDir: string;
  readonly modelName: string;
  readonly modelParameters: ConfigModelParameters;
  readonly retryPolicy: ModelRetryPolicy;
  readonly contextBudget: ConfigContextBudget;
  readonly permissionProfile: PermissionProfile;
  readonly approvalMode: ApprovalMode;
  readonly mcp?: McpConfig;
}

type Definition =
  | { readonly type: "object"; readonly properties: Readonly<Record<string, Definition>> }
  | { readonly type: "string"; readonly minLength: number; readonly maxLength: number; readonly pattern: string }
  | { readonly type: "string"; readonly enum: readonly string[] }
  | { readonly type: "number" | "integer"; readonly minimum?: number; readonly exclusiveMinimum?: number; readonly maximum: number }
  | { readonly type: "integer"; readonly const: number }
  | { readonly type: "custom"; readonly jsonSchema: JsonValue; readonly parse: (value: unknown) => unknown };

const mcpServerJsonSchema: JsonValue = {
  type: "object",
  oneOf: [{ required: ["command"] }, { required: ["url"] }],
  required: ["name"],
  properties: {
    name: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,31}$" },
    kind: { type: "string", enum: ["stdio", "http"] },
    command: { type: "string", maxLength: 1_024 },
    args: { type: "array", maxItems: 32, items: { type: "string", maxLength: 512 } },
    env: { type: "object", maxProperties: 32, additionalProperties: { type: "string", maxLength: 2_048 } },
    url: { type: "string", maxLength: 2_048 },
    headers: { type: "object", maxProperties: 16, additionalProperties: { type: "string", maxLength: 2_048 } },
    readOnly: { type: "boolean" },
    timeoutMs: { type: "integer", minimum: 1_000, maximum: 120_000 },
    tools: { type: "array", maxItems: 64, items: { type: "string" } },
  },
};

const mcpJsonSchema: JsonValue = {
  type: "object",
  additionalProperties: false,
  required: ["servers"],
  properties: {
    servers: { type: "array", minItems: 1, maxItems: 8, items: mcpServerJsonSchema },
  },
};

/**
 * `mcp` is validated by the same parser as the explicit MCP document, so the
 * two sources cannot drift. That parser is idempotent, which matters because
 * layers are re-parsed on every resolve.
 */
function parseMcpField(value: unknown): McpConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError();
  const record = value as Record<string, unknown>;
  // A parsed value carries the document version too; accepting it is what makes
  // re-parsing a resolved layer a no-op.
  if (record["schemaVersion"] !== undefined && record["schemaVersion"] !== 1) throw new ConfigError();
  const keys = Object.keys(record).filter((key) => key !== "schemaVersion");
  if (keys.length !== 1 || keys[0] !== "servers") throw new ConfigError();
  try {
    return parseMcpConfig({ schemaVersion: 1, servers: record["servers"] });
  } catch {
    throw new ConfigError();
  }
}

const fields: Readonly<Record<string, Definition>> = {
  provider: { type: "string", enum: ["scripted", "openai"] },
  stateDir: { type: "string", minLength: 1, maxLength: 4_096, pattern: "^[^\\u0000]*$" },
  modelName: { type: "string", minLength: 1, maxLength: 128, pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f]*(?![\\s\\S])" },
  modelParameters: {
    type: "object",
    properties: {
      temperature: { type: "number", minimum: 0, maximum: 2 },
      top_p: { type: "number", minimum: 0, maximum: 1 },
      max_output_tokens: { type: "integer", minimum: 1, maximum: 1_048_576 },
    },
  },
  retryPolicy: {
    type: "object",
    properties: {
      maxAttempts: { type: "integer", minimum: 1, maximum: 10 },
      baseDelayMs: { type: "integer", minimum: 0, maximum: 60_000 },
      maxDelayMs: { type: "integer", minimum: 0, maximum: 60_000 },
      jitterRatio: { type: "number", minimum: 0, maximum: 1 },
    },
  },
  contextBudget: {
    type: "object",
    properties: {
      contextWindowTokens: { type: "integer", minimum: 1, maximum: 1_048_576 },
      reserveOutputTokens: { type: "integer", minimum: 0, maximum: 1_048_575 },
      compactAtRatio: { type: "number", exclusiveMinimum: 0, maximum: 1 },
    },
  },
  permissionProfile: { type: "string", enum: ["untrusted", "workspace-write", "dangerous-host-access"] },
  approvalMode: { type: "string", enum: ["always", "on-risk", "never"] },
  mcp: { type: "custom", jsonSchema: mcpJsonSchema, parse: parseMcpField },
};

function toJsonSchema(definition: Definition): JsonValue {
  if (definition.type === "custom") return definition.jsonSchema;
  if (definition.type !== "object") return { ...definition } as JsonValue;
  return {
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(Object.entries(definition.properties).map(([key, child]) => [key, toJsonSchema(child)])),
  };
}

export const configSchema = freeze({
  ...toJsonSchema({ type: "object", properties: { schemaVersion: { type: "integer", const: currentConfigSchemaVersion }, ...fields } }) as Record<string, JsonValue>,
  required: ["schemaVersion"],
});

export function parseConfigPatch(value: unknown): ConfigPatch {
  const patch = parseValue(value, { type: "object", properties: fields }) as ConfigPatch;
  checkCrossLimits(patch);
  return freeze(patch);
}

export function parseConfigDocument(value: unknown): ConfigPatch {
  // A missing or non-integer version is a malformed document; a valid but
  // different version is a version we cannot read, and the two must be
  // distinguishable in diagnostics.
  if (readConfigSchemaVersion(value) === null) throw new ConfigError();
  const plan = planConfigMigration(value);
  if (plan.status === "unsupported") throw new ConfigError("CONFIG_SCHEMA_UNSUPPORTED");
  const migrated = plan.status === "required" ? applyConfigMigrations(value).document : value;
  const document = parseValue(migrated, {
    type: "object",
    properties: { schemaVersion: { type: "integer", const: currentConfigSchemaVersion }, ...fields },
  }) as Record<string, unknown>;
  if (document.schemaVersion !== currentConfigSchemaVersion) throw new ConfigError();
  delete document.schemaVersion;
  return parseConfigPatch(document);
}

function parseValue(value: unknown, definition: Definition): unknown {
  if (definition.type === "custom") return definition.parse(value);
  if (definition.type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError();
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new ConfigError();
    const output: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new ConfigError();
      }
      const property = Object.getOwnPropertyDescriptor(value, key);
      const field = Object.hasOwn(definition.properties, key) ? definition.properties[key] : undefined;
      if (!property || !property.enumerable || !("value" in property) || !field) throw new ConfigError();
      output[key] = parseValue(property.value, field);
    }
    return output;
  }
  if (definition.type === "string") {
    if (typeof value !== "string") throw new ConfigError();
    if ("enum" in definition) {
      if (!definition.enum.includes(value)) throw new ConfigError();
    } else if (value.length < definition.minLength || value.length > definition.maxLength || !new RegExp(definition.pattern, "u").test(value)) {
      throw new ConfigError();
    }
    return value;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) throw new ConfigError();
  if (definition.type === "integer" && !Number.isSafeInteger(value)) throw new ConfigError();
  if ("const" in definition) {
    if (value !== definition.const) throw new ConfigError();
  } else if (value > definition.maximum || (definition.minimum !== undefined && value < definition.minimum)
    || (definition.exclusiveMinimum !== undefined && value <= definition.exclusiveMinimum)) {
    throw new ConfigError();
  }
  return value;
}

function checkCrossLimits(patch: ConfigPatch): void {
  const retry = patch.retryPolicy;
  if (retry?.baseDelayMs !== undefined && retry.maxDelayMs !== undefined && retry.baseDelayMs > retry.maxDelayMs) {
    throw new ConfigError();
  }
  const budget = patch.contextBudget;
  if (budget?.contextWindowTokens !== undefined && budget.reserveOutputTokens !== undefined
    && budget.reserveOutputTokens >= budget.contextWindowTokens) {
    throw new ConfigError();
  }
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
