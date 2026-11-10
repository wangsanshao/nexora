import type { JsonValue } from "../../domain/json-value.js";
import type { ApprovalMode, PermissionProfile } from "../../domain/policy.js";
import type { ModelCapabilities } from "../../domain/step-snapshot.js";
import type { ModelRetryPolicy } from "../agent/model-request-retry.js";
import { parseMcpConfig, type McpConfig } from "../tools/mcp-config.js";
import {
  providerKinds,
  type ProviderCredentialConfig,
  type ProviderEntry,
  type ProviderKind,
  type ProviderModelDescriptor,
  type ProviderRegistry,
} from "../model/provider-registry.js";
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

/** The model a Turn will use, independent of how the provider is reached. */
export interface ConfigModelSelection {
  readonly provider: string;
  readonly id: string;
}

/**
 * Items the TUI footer may show. The list is part of the configuration
 * vocabulary (a typo is a configuration error, not a silently missing field),
 * and the renderer switches on the same union.
 */
export const tuiStatusItems = Object.freeze([
  "run-state",
  "model",
  "provider",
  "context-used",
  "context-window-size",
  "used-tokens",
  "input-tokens",
  "output-tokens",
  "status",
  "durability",
  "projection",
  "thread-id",
] as const);

export type TuiStatusItem = (typeof tuiStatusItems)[number];

export interface ConfigTui {
  /** Ordered footer items; absent means the default list. */
  readonly statusLine?: readonly TuiStatusItem[];
}

export interface ConfigPatch {
  /** Retained as a compatibility alias; validation folds it into `model`. */
  readonly provider?: ConfigProvider;
  readonly stateDir?: string;
  readonly modelName?: string;
  readonly modelParameters?: ConfigModelParameters;
  readonly retryPolicy?: Partial<ModelRetryPolicy>;
  readonly contextBudget?: Partial<ConfigContextBudget>;
  readonly permissionProfile?: PermissionProfile;
  readonly approvalMode?: ApprovalMode;
  /**
   * Codex-compatible alias for `permissionProfile`; folded by
   * `mapPolicyAliases`. `read-only` / `workspace-write` / `danger-full-access`
   * map onto `untrusted` / `workspace-write` / `dangerous-host-access`.
   * Snake case on purpose: it is Codex's exact config key.
   */
  readonly sandbox_mode?: "read-only" | "workspace-write" | "danger-full-access";
  /**
   * Codex-compatible alias for `approvalMode`; folded by `mapPolicyAliases`.
   * Codex's `never` ("auto-approve everything") is intentionally unsupported:
   * this engine's `never` means "deny side effects", so the alias would
   * invert the intent. Snake case on purpose: it is Codex's exact config key.
   */
  readonly approval_policy?: "on-request" | "on-failure";
  /**
   * Codex-compatible alias for `allowMcpNetwork`: the agent's outbound
   * network reach (MCP servers over HTTP). User layer only. Snake case on
   * purpose: it is Codex's exact config key.
   */
  readonly network_access?: boolean;
  /**
   * Invocation consent, not configuration: it never enters the effective
   * config or its revision hash. Only the user layer may persist it; a
   * project config carrying consent is a policy violation.
   */
  readonly allowModelNetwork?: boolean;
  /** Invocation consent for MCP servers reached over HTTP(S). User layer only. */
  readonly allowMcpNetwork?: boolean;
  /** MCP servers from the user layer; validated by the MCP document parser. */
  readonly mcp?: McpConfig;
  /** Provider/model selection; supersedes `provider` + `modelName` (ADR-0045). */
  readonly model?: ConfigModelSelection;
  /** Provider definitions; user layer only, see ADR-0045. */
  readonly providers?: ProviderRegistry;
  /** Presentation preferences; no effect on what runs. */
  readonly tui?: ConfigTui;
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
  readonly model?: ConfigModelSelection;
  readonly providers?: ProviderRegistry;
  readonly tui?: ConfigTui;
}

type Definition =
  | { readonly type: "object"; readonly properties: Readonly<Record<string, Definition>> }
  | { readonly type: "string"; readonly minLength: number; readonly maxLength: number; readonly pattern: string }
  | { readonly type: "string"; readonly enum: readonly string[] }
  | { readonly type: "number" | "integer"; readonly minimum?: number; readonly exclusiveMinimum?: number; readonly maximum: number }
  | { readonly type: "integer"; readonly const: number }
  | { readonly type: "boolean" }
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
const capabilitiesJsonSchema: JsonValue = {
  type: "object",
  additionalProperties: false,
  properties: {
    toolCalls: { type: "boolean" },
    parallelToolCalls: { type: "boolean" },
    reasoningSummaries: { type: "boolean" },
    providerOpaqueState: { type: "boolean" },
    structuredOutput: { type: "boolean" },
    imageInput: { type: "boolean" },
  },
};

const modelSelectionJsonSchema: JsonValue = {
  type: "object",
  additionalProperties: false,
  required: ["provider", "id"],
  properties: {
    provider: { type: "string", minLength: 1, maxLength: 32, pattern: "^[a-z][a-z0-9_-]{0,31}$" },
    id: { type: "string", minLength: 1, maxLength: 128 },
  },
};

const providersJsonSchema: JsonValue = {
  type: "object",
  additionalProperties: false,
  maxProperties: 16,
  properties: {
    kind: { type: "string", enum: [...providerKinds] },
    baseUrl: { type: "string", maxLength: 2_048 },
    credential: {
      type: "object",
      additionalProperties: false,
      properties: { env: { type: "string" }, keychain: { type: "string" } },
    },
    models: {
      type: "array",
      maxItems: 64,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", maxLength: 128 },
          contextWindowTokens: { type: "integer", minimum: 1, maximum: 1_048_576 },
          maxOutputTokens: { type: "integer", minimum: 1, maximum: 1_048_576 },
          capabilities: capabilitiesJsonSchema,
        },
      },
    },
    discovery: { type: "object", additionalProperties: false, required: ["enabled"], properties: { enabled: { type: "boolean" } } },
  },
};

const providerNamePattern = /^[a-z][a-z0-9_-]{0,31}$/u;
const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const capabilityKeys = [
  "toolCalls",
  "parallelToolCalls",
  "reasoningSummaries",
  "providerOpaqueState",
  "structuredOutput",
  "imageInput",
] as const;
const maxProviders = 16;
const maxModelsPerProvider = 64;

function parseModelField(value: unknown): ConfigModelSelection {
  const record = requireRecord(value);
  requireExactKeys(record, ["provider", "id"]);
  const provider = record["provider"];
  const id = record["id"];
  if (typeof provider !== "string" || !providerNamePattern.test(provider)) throw new ConfigError();
  if (typeof id !== "string" || id.length === 0 || id.length > 128 || /[\u0000-\u001f\u007f-\u009f]/u.test(id)) {
    throw new ConfigError();
  }
  return freeze({ provider, id });
}

/**
 * Provider definitions are validated here rather than by the registry so a bad
 * document fails before any resolution happens. Re-parsing a resolved value
 * must succeed: the resolver re-parses every layer.
 */
function parseProvidersField(value: unknown): ProviderRegistry {
  const record = requireRecord(value);
  const names = Object.keys(record);
  if (names.length === 0 || names.length > maxProviders) throw new ConfigError();
  const registry: Record<string, ProviderEntry> = {};
  for (const name of names) {
    if (!providerNamePattern.test(name)) throw new ConfigError();
    registry[name] = parseProviderEntry(requireRecord(record[name]));
  }
  return freeze(registry);
}

function parseProviderEntry(entry: Record<string, unknown>): ProviderEntry {
  const allowed = ["baseUrl", "credential", "discovery", "kind", "models"];
  requireExactKeys(entry, allowed, true);
  const kind = entry["kind"];
  if (typeof kind !== "string" || !providerKinds.includes(kind as ProviderKind)) throw new ConfigError();
  const baseUrl = parseProviderBaseUrl(entry["baseUrl"]);
  const rawModels = entry["models"];
  if (!Array.isArray(rawModels) || rawModels.length > maxModelsPerProvider) throw new ConfigError();
  const models = rawModels.map((model) => parseModelDescriptor(requireRecord(model)));
  const credential = entry["credential"] === undefined
    ? undefined
    : parseProviderCredential(requireRecord(entry["credential"]));
  const discovery = entry["discovery"] === undefined
    ? undefined
    : parseDiscovery(requireRecord(entry["discovery"]));
  return freeze({
    kind: kind as ProviderKind,
    baseUrl,
    models,
    ...(credential === undefined ? {} : { credential }),
    ...(discovery === undefined ? {} : { discovery }),
  });
}

function parseProviderBaseUrl(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048 || value.includes("\0")) {
    throw new ConfigError();
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError();
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new ConfigError();
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") throw new ConfigError();
  if (parsed.protocol === "http:" && !loopbackHosts.has(parsed.hostname)) throw new ConfigError();
  return parsed.toString();
}

function parseModelDescriptor(model: Record<string, unknown>): ProviderModelDescriptor {
  requireExactKeys(model, ["capabilities", "contextWindowTokens", "id", "maxOutputTokens"], true);
  const id = model["id"];
  if (typeof id !== "string" || id.length === 0 || id.length > 128 || /[\u0000-\u001f\u007f-\u009f]/u.test(id)) {
    throw new ConfigError();
  }
  const contextWindowTokens = optionalTokenBudget(model["contextWindowTokens"]);
  const maxOutputTokens = optionalTokenBudget(model["maxOutputTokens"]);
  const capabilities = model["capabilities"] === undefined
    ? undefined
    : parseCapabilities(requireRecord(model["capabilities"]));
  return freeze({
    id,
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(capabilities === undefined ? {} : { capabilities }),
  });
}

function optionalTokenBudget(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 1_048_576) throw new ConfigError();
  return value;
}

function parseCapabilities(value: Record<string, unknown>): Partial<ModelCapabilities> {
  requireExactKeys(value, capabilityKeys, true);
  const capabilities: Record<string, boolean> = {};
  for (const key of capabilityKeys) {
    const flag = value[key];
    if (flag === undefined) continue;
    if (typeof flag !== "boolean") throw new ConfigError();
    capabilities[key] = flag;
  }
  return freeze(capabilities) as Partial<ModelCapabilities>;
}

function parseProviderCredential(value: Record<string, unknown>): ProviderCredentialConfig {
  requireExactKeys(value, ["env", "keychain"], true);
  const env = value["env"];
  const keychain = value["keychain"];
  if (env === undefined && keychain === undefined) throw new ConfigError();
  if (env !== undefined && (typeof env !== "string" || !envNamePattern.test(env))) throw new ConfigError();
  if (keychain !== undefined && (typeof keychain !== "string" || keychain.length === 0 || keychain.length > 128)) {
    throw new ConfigError();
  }
  return freeze({
    ...(env === undefined ? {} : { env }),
    ...(keychain === undefined ? {} : { keychain }),
  });
}

function parseDiscovery(value: Record<string, unknown>): { readonly enabled: boolean } {
  requireExactKeys(value, ["enabled"]);
  const enabled = value["enabled"];
  if (typeof enabled !== "boolean") throw new ConfigError();
  return freeze({ enabled });
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new ConfigError();
  return value as Record<string, unknown>;
}

function requireExactKeys(value: Record<string, unknown>, allowed: readonly string[], optional = false): void {
  for (const key of Object.keys(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") throw new ConfigError();
    if (!allowed.includes(key)) throw new ConfigError();
  }
  if (optional) return;
  for (const key of allowed) {
    if (!(key in value)) throw new ConfigError();
  }
}

const tuiJsonSchema: JsonValue = {
  type: "object",
  additionalProperties: false,
  properties: {
    statusLine: { type: "array", minItems: 1, maxItems: 12, items: { type: "string", enum: [...tuiStatusItems] } },
  },
};

const maxTuiStatusItems = 12;

function parseTuiField(value: unknown): ConfigTui {
  const record = requireRecord(value);
  requireExactKeys(record, ["statusLine"], true);
  const raw = record["statusLine"];
  if (raw === undefined) return freeze({});
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > maxTuiStatusItems) throw new ConfigError();
  const items: TuiStatusItem[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !(tuiStatusItems as readonly string[]).includes(entry)) throw new ConfigError();
    if (items.includes(entry as TuiStatusItem)) throw new ConfigError();
    items.push(entry as TuiStatusItem);
  }
  return freeze({ statusLine: items });
}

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
  sandbox_mode: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
  approval_policy: { type: "string", enum: ["on-request", "on-failure"] },
  network_access: { type: "boolean" },
  allowModelNetwork: { type: "boolean" },
  allowMcpNetwork: { type: "boolean" },
  mcp: { type: "custom", jsonSchema: mcpJsonSchema, parse: parseMcpField },
  model: { type: "custom", jsonSchema: modelSelectionJsonSchema, parse: parseModelField },
  providers: { type: "custom", jsonSchema: providersJsonSchema, parse: parseProvidersField },
  tui: { type: "custom", jsonSchema: tuiJsonSchema, parse: parseTuiField },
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

const sandboxModeProfiles: Readonly<Record<string, PermissionProfile>> = Object.freeze({
  "read-only": "untrusted",
  "workspace-write": "workspace-write",
  "danger-full-access": "dangerous-host-access",
});

const approvalPolicyModes: Readonly<Record<string, ApprovalMode>> = Object.freeze({
  "on-request": "always",
  "on-failure": "on-risk",
});

/**
 * Folds the Codex-compatible aliases into the canonical policy fields. An
 * alias and its canonical field may both appear, but only when they agree; a
 * conflict is a configuration error rather than a silent tie-break. Consent
 * fields (`allowModelNetwork` etc.) pass through untouched and are stripped
 * by `stripInvocationConsent` before merging.
 */
export function mapPolicyAliases(patch: ConfigPatch): ConfigPatch {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === "sandbox_mode") {
      const profile = sandboxModeProfiles[value as string]!;
      if (patch.permissionProfile !== undefined && patch.permissionProfile !== profile) throw new ConfigError();
      output["permissionProfile"] = profile;
    } else if (key === "approval_policy") {
      const mode = approvalPolicyModes[value as string]!;
      if (patch.approvalMode !== undefined && patch.approvalMode !== mode) throw new ConfigError();
      output["approvalMode"] = mode;
    } else {
      output[key] = value;
    }
  }
  return output as ConfigPatch;
}

/** Consent is not configuration: it must not enter the effective config or revision. */
const invocationConsentKeys = new Set(["allowModelNetwork", "allowMcpNetwork", "network_access"]);

export function stripInvocationConsent(patch: ConfigPatch): ConfigPatch {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!invocationConsentKeys.has(key)) output[key] = value;
  }
  return output as ConfigPatch;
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
  if (definition.type === "boolean") {
    if (typeof value !== "boolean") throw new ConfigError();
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
