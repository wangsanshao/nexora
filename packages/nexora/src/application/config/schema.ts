import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import type { JsonValue } from "../../domain/json-value.js";
import type { ApprovalMode, PermissionProfile } from "../../domain/policy.js";
import type { ModelCapabilities } from "../../domain/step-snapshot.js";
import type { ModelRetryPolicy } from "../agent/model-request-retry.js";
import { parseMcpConfig, type McpConfig } from "../tools/mcp-config.js";
import {
  codexUnsupportedMcpServerKeys,
  codexUnsupportedTopLevelKeys,
  codexUnsupportedTuiKeys,
  isReportableUnsupportedKey,
  mcpServerKeyName,
} from "./codex-compat.js";
import {
  glmSearchEngines,
  providerKinds,
  stepfunSearchCategories,
  webSearchBackendIds,
  type GlmSearchEngine,
  type StepFunSearchCategory,
  type ProviderCredentialConfig,
  type ProviderEntry,
  type ProviderKind,
  type ProviderModelDescriptor,
  type ProviderRegistry,
  type ProviderWebSearchConfig,
  type WebSearchBackendId,
} from "../model/provider-registry.js";
import { MigrationError } from "../migration/migration-chain.js";
import { applyConfigMigrations } from "./migrations.js";

export type ConfigErrorCode =
  | "CONFIG_INVALID"
  | "CONFIG_POLICY_VIOLATION"
  | "CONFIG_JSONC_INVALID"
  | "CONFIG_SCHEMA_UNSUPPORTED"
  | "CONFIG_MIGRATION_MISSING"
  | "CONFIG_UNSUPPORTED_KEY";

const errorMessages: Record<ConfigErrorCode, string> = {
  CONFIG_INVALID: "Configuration is invalid.",
  CONFIG_POLICY_VIOLATION: "Configuration violates layer policy.",
  CONFIG_JSONC_INVALID: "Configuration JSONC is invalid.",
  CONFIG_SCHEMA_UNSUPPORTED: "Configuration schemaVersion is not supported.",
  CONFIG_MIGRATION_MISSING: "Configuration schemaVersion predates this runtime and has no migration path.",
  CONFIG_UNSUPPORTED_KEY: "Configuration uses a Codex key that nexora does not support.",
};

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  /**
   * Set only for `CONFIG_UNSUPPORTED_KEY`, and only to a name from the closed
   * Codex vocabulary. Never a value, a path, or user-chosen text.
   */
  readonly key: string | undefined;

  constructor(code: ConfigErrorCode = "CONFIG_INVALID", key?: string) {
    super(errorMessages[code]);
    this.name = "ConfigError";
    this.code = code;
    this.key = code === "CONFIG_UNSUPPORTED_KEY" && key !== undefined && isReportableUnsupportedKey(key) ? key : undefined;
  }
}

function unsupportedKey(key: string): ConfigError {
  return new ConfigError("CONFIG_UNSUPPORTED_KEY", key);
}

/**
 * Wire-shaped on purpose: `reasoning`, `text` and `service_tier` carry the
 * Responses API field names, so the resolved parameters reach the request
 * builder unchanged. Values follow Codex (codex-rs protocol `ReasoningEffort`,
 * `ReasoningSummary`, `Verbosity`; docs/CODEX_CONFIG_ALIGNMENT.md section 3.3).
 * Codex's free-form `Custom` effort and the legacy `fast` tier are not accepted.
 */
export const reasoningEfforts = Object.freeze(
  ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const,
);
export const reasoningSummaryModes = Object.freeze(["auto", "concise", "detailed", "none"] as const);
export const textVerbosityLevels = Object.freeze(["low", "medium", "high"] as const);
export const serviceTiers = Object.freeze(["default", "flex", "priority"] as const);

export type ConfigReasoningEffort = (typeof reasoningEfforts)[number];
export type ConfigReasoningSummary = (typeof reasoningSummaryModes)[number];
export type ConfigTextVerbosity = (typeof textVerbosityLevels)[number];
export type ConfigServiceTier = (typeof serviceTiers)[number];

export interface ConfigModelParameters {
  readonly temperature?: number;
  readonly top_p?: number;
  readonly max_output_tokens?: number;
  readonly reasoning?: { readonly effort?: ConfigReasoningEffort; readonly summary?: ConfigReasoningSummary };
  readonly text?: { readonly verbosity?: ConfigTextVerbosity };
  readonly service_tier?: ConfigServiceTier;
}

/**
 * The compaction threshold is one of two mutually exclusive spellings: a ratio
 * of the available window, or an absolute token count. A layer that sets one
 * replaces the other from lower layers; one layer setting both is an error.
 */
export interface ConfigContextBudget {
  readonly contextWindowTokens: number;
  readonly reserveOutputTokens: number;
  readonly compactAtRatio?: number;
  readonly compactAtTokens?: number;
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

/**
 * Custom command settings (ADR-0049). User layer only: which directories nexora
 * reads is a property of the installation, so a project config carrying this
 * key is a policy violation, trusted or not.
 */
export interface ConfigCommands {
  /**
   * Read `~/.codex/prompts/*.md` as custom commands. Absent means on; set
   * `false` to stop nexora from reading another tool's directory.
   */
  readonly codexPrompts?: boolean;
}

export interface ConfigTui {
  /** Ordered footer items; absent means the default list. */
  readonly statusLine?: readonly TuiStatusItem[];
  /**
   * Enter the terminal's alternate screen buffer while the TUI runs (Codex
   * `alternate_screen`). Absent means on; set `false` to keep the terminal's
   * scrollback, at the cost of Ink's bottom-anchored repaints drifting when the
   * operator scrolls.
   */
  readonly alternateScreen?: boolean;
  /**
   * Check the npm registry for a newer release on startup. Absent means on;
   * set `false` to disable the check (same effect as
   * `NEXORA_DISABLE_UPDATE_CHECK=1`).
   */
  readonly updateCheck?: boolean;
}

export interface ConfigPatch {
  /** Retained as a compatibility alias; validation folds it into `model`. */
  readonly provider?: ConfigProvider;
  readonly stateDir?: string;
  readonly modelName?: string;
  readonly modelParameters?: ConfigModelParameters;
  readonly retryPolicy?: Partial<ModelRetryPolicy>;
  readonly contextBudget?: Partial<ConfigContextBudget>;
  /** Upper bound on model-tool loop rounds per Turn (one round = one model request plus its tool calls). */
  readonly maxSamplingSteps?: number;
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
   * `on-request` -> `always`, `on-failure` -> `on-risk`, `untrusted` -> `always`:
   * Codex lets sandboxed commands run unprompted, nexora has no OS sandbox, so
   * every mapping asks at least as often as Codex would.
   *
   * Codex's `never` is deliberately not accepted. It does not mean "auto-approve
   * everything" (escalations are rejected, dangerous commands forbidden), and it
   * does not mean "deny every side effect" either: sandboxed commands still run
   * unprompted (codex-rs core/src/exec_policy.rs `AskForApproval::Never =>
   * Decision::Allow`). This engine's `never` denies every side effect, so either
   * mapping would change what the operator wrote. `granular` has no counterpart.
   * Both raise CONFIG_UNSUPPORTED_KEY. Snake case on purpose: it is Codex's exact
   * config key. See docs/CODEX_CONFIG_ALIGNMENT.md.
   */
  readonly approval_policy?: "on-request" | "on-failure" | "untrusted";
  /**
   * Codex `model_provider`: which configured provider serves the model. Folded by
   * the resolver into `model.provider`; user layer only, like `provider`.
   */
  readonly model_provider?: string;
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
  /** Invocation consent for outbound web search/fetch (ADR-0058). User layer only. */
  readonly allowWebSearch?: boolean;
  /** MCP servers from the user layer; validated by the MCP document parser. */
  readonly mcp?: McpConfig;
  /** Provider/model selection; supersedes `provider` + `modelName` (ADR-0045). */
  readonly model?: ConfigModelSelection;
  /** Provider definitions; user layer only, see ADR-0045. */
  readonly providers?: ProviderRegistry;
  /** Presentation preferences; no effect on what runs. */
  readonly tui?: ConfigTui;
  /** Custom command discovery; user layer only, see ADR-0049. */
  readonly commands?: ConfigCommands;
  /**
   * Name of the profile to apply (ADR-0046). Selection only: it never enters the
   * effective config. The project layer may not select one.
   */
  readonly profile?: string;
  /** Named partial configs, expanded inside the layer that defines them (ADR-0046). */
  readonly profiles?: ConfigProfiles;
}

/**
 * A profile body: any top-level field except profile selection itself, so a
 * profile can neither nest nor choose another profile. `mcp_servers` is kept
 * unfolded (the other aliases are folded) so the resolver can reject it by name
 * even when every server in it is disabled.
 */
export type ConfigProfileBody = Omit<ConfigPatch, "profile" | "profiles"> & { readonly mcp_servers?: CodexMcpServersTable };

export type ConfigProfiles = Readonly<Record<string, ConfigProfileBody>>;

export interface EffectiveConfig {
  readonly provider: ConfigProvider;
  readonly stateDir: string;
  readonly modelName: string;
  readonly modelParameters: ConfigModelParameters;
  readonly retryPolicy: ModelRetryPolicy;
  readonly contextBudget: ConfigContextBudget;
  readonly maxSamplingSteps: number;
  readonly permissionProfile: PermissionProfile;
  readonly approvalMode: ApprovalMode;
  readonly mcp?: McpConfig;
  readonly model?: ConfigModelSelection;
  readonly providers?: ProviderRegistry;
  readonly tui?: ConfigTui;
  readonly commands?: ConfigCommands;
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
    auth: {
      type: "object",
      additionalProperties: false,
      required: ["type"],
      properties: {
        type: { type: "string", enum: ["oauth"] },
        clientId: { type: "string", minLength: 1, maxLength: 256 },
        scope: { type: "string", minLength: 1, maxLength: 512 },
        callbackPort: { type: "integer", minimum: 1_024, maximum: 65_535 },
      },
    },
    readOnly: { type: "boolean" },
    timeoutMs: { type: "integer", minimum: 1_000, maximum: 120_000, description: "Per-tool timeout in milliseconds (Codex `tool_timeout_sec` is seconds)." },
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
    webSearch: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["mode"],
          properties: { mode: { type: "string", enum: ["hosted"] } },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["mode", "backend"],
          properties: {
            mode: { type: "string", enum: ["active"] },
            backend: { type: "string", enum: [...webSearchBackendIds] },
            baseUrl: { type: "string", maxLength: 2_048 },
            searchEngine: { type: "string", enum: [...glmSearchEngines] },
            category: { type: "string", enum: [...stepfunSearchCategories] },
          },
        },
      ],
    },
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
  const allowed = ["baseUrl", "credential", "discovery", "kind", "models", "webSearch"];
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
  const webSearch = entry["webSearch"] === undefined
    ? undefined
    : parseProviderWebSearch(requireRecord(entry["webSearch"]), kind as ProviderKind);
  return freeze({
    kind: kind as ProviderKind,
    baseUrl,
    models,
    ...(credential === undefined ? {} : { credential }),
    ...(discovery === undefined ? {} : { discovery }),
    ...(webSearch === undefined ? {} : { webSearch }),
  });
}

function parseProviderWebSearch(value: Record<string, unknown>, kind: ProviderKind): ProviderWebSearchConfig {
  const mode = value["mode"];
  if (mode === "hosted") {
    // Hosted web_search is a Responses API tool; other transports cannot carry it.
    if (kind !== "openai-responses") throw new ConfigError();
    requireExactKeys(value, ["mode"]);
    return freeze({ mode: "hosted" });
  }
  if (mode === "active") {
    requireExactKeys(value, ["mode", "backend", "baseUrl", "searchEngine", "category"], true);
    const backend = value["backend"];
    if (typeof backend !== "string" || !(webSearchBackendIds as readonly string[]).includes(backend)) throw new ConfigError();
    const rawBaseUrl = value["baseUrl"];
    const baseUrl = rawBaseUrl === undefined ? undefined : parseProviderBaseUrl(rawBaseUrl);
    const rawSearchEngine = value["searchEngine"];
    if (rawSearchEngine !== undefined
      && (typeof rawSearchEngine !== "string" || !(glmSearchEngines as readonly string[]).includes(rawSearchEngine))) {
      throw new ConfigError();
    }
    const rawCategory = value["category"];
    if (rawCategory !== undefined
      && (typeof rawCategory !== "string" || !(stepfunSearchCategories as readonly string[]).includes(rawCategory))) {
      throw new ConfigError();
    }
    return freeze({
      mode: "active",
      backend: backend as WebSearchBackendId,
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(rawSearchEngine === undefined ? {} : { searchEngine: rawSearchEngine as GlmSearchEngine }),
      ...(rawCategory === undefined ? {} : { category: rawCategory as StepFunSearchCategory }),
    });
  }
  throw new ConfigError();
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

const statusLineJsonSchema: JsonValue = {
  type: "array", minItems: 1, maxItems: 12, items: { type: "string", enum: [...tuiStatusItems] },
};

const tuiJsonSchema: JsonValue = {
  type: "object",
  additionalProperties: false,
  properties: {
    statusLine: statusLineJsonSchema,
    // Codex spelling of `statusLine`; the entry vocabulary is still nexora's.
    status_line: statusLineJsonSchema,
    alternateScreen: { type: "boolean" },
    // Codex spelling of `alternateScreen`.
    alternate_screen: { type: "boolean" },
    updateCheck: { type: "boolean" },
  },
};

const maxTuiStatusItems = 12;

function parseStatusLine(raw: unknown): TuiStatusItem[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > maxTuiStatusItems) throw new ConfigError();
  const items: TuiStatusItem[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !(tuiStatusItems as readonly string[]).includes(entry)) throw new ConfigError();
    if (items.includes(entry as TuiStatusItem)) throw new ConfigError();
    items.push(entry as TuiStatusItem);
  }
  return items;
}

function parseTuiField(value: unknown): ConfigTui {
  const record = requireRecord(value);
  for (const key of Object.keys(record)) {
    if (key === "statusLine" || key === "status_line" || key === "alternateScreen" || key === "alternate_screen" || key === "updateCheck") continue;
    // Recognised Codex keys get their own code; anything else is a typo.
    if (codexUnsupportedTuiKeys.has(key)) throw unsupportedKey(`tui.${key}`);
    throw new ConfigError();
  }
  const camel = record["statusLine"] === undefined ? undefined : parseStatusLine(record["statusLine"]);
  const snake = record["status_line"] === undefined ? undefined : parseStatusLine(record["status_line"]);
  if (camel !== undefined && snake !== undefined && camel.join("\0") !== snake.join("\0")) throw new ConfigError();
  const items = camel ?? snake;
  const alternateCamel = record["alternateScreen"];
  const alternateSnake = record["alternate_screen"];
  if (alternateCamel !== undefined && typeof alternateCamel !== "boolean") throw new ConfigError();
  if (alternateSnake !== undefined && typeof alternateSnake !== "boolean") throw new ConfigError();
  if (alternateCamel !== undefined && alternateSnake !== undefined && alternateCamel !== alternateSnake) throw new ConfigError();
  const alternate = alternateCamel ?? alternateSnake;
  const updateCheck = record["updateCheck"];
  if (updateCheck !== undefined && typeof updateCheck !== "boolean") throw new ConfigError();
  return freeze({
    ...(items === undefined ? {} : { statusLine: items }),
    ...(alternate === undefined ? {} : { alternateScreen: alternate }),
    ...(updateCheck === undefined ? {} : { updateCheck }),
  });
}

const commandsJsonSchema: JsonValue = {
  type: "object",
  additionalProperties: false,
  properties: { codexPrompts: { type: "boolean" } },
};

function parseCommandsField(value: unknown): ConfigCommands {
  const record = requireRecord(value);
  for (const key of Object.keys(record)) {
    if (key !== "codexPrompts") throw new ConfigError();
  }
  const codexPrompts = record["codexPrompts"];
  if (codexPrompts === undefined) return freeze({});
  if (typeof codexPrompts !== "boolean") throw new ConfigError();
  return freeze({ codexPrompts });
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

/** `[mcp_servers.<id>]` as Codex spells it; the subset nexora can express. */
export interface CodexMcpServerEntry {
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly url?: string;
  readonly http_headers?: Readonly<Record<string, string>>;
  readonly tool_timeout_sec?: number;
  readonly enabled_tools?: readonly string[];
  readonly disabled_tools?: readonly string[];
  readonly enabled?: boolean;
  readonly required?: true;
  /** nexora extension: the operator's read-only assertion (ADR-0044). */
  readonly read_only?: boolean;
}

export type CodexMcpServersTable = Readonly<Record<string, CodexMcpServerEntry>>;

const mcpServerEntryKeys = [
  "command", "args", "env", "url", "http_headers", "tool_timeout_sec", "enabled_tools", "disabled_tools", "enabled", "required", "read_only",
] as const;
const maxMcpServerTableEntries = 16;
const mcpServerNamePattern = /^[a-z][a-z0-9_-]{0,31}$/u;

const mcpServersJsonSchema: JsonValue = {
  type: "object",
  maxProperties: maxMcpServerTableEntries,
  propertyNames: { pattern: "^[a-z][a-z0-9_-]{0,31}$" },
  additionalProperties: {
    type: "object",
    additionalProperties: false,
    properties: {
      command: { type: "string", maxLength: 1_024 },
      args: { type: "array", maxItems: 32, items: { type: "string", maxLength: 512 } },
      env: { type: "object", maxProperties: 32, additionalProperties: { type: "string", maxLength: 2_048 } },
      url: { type: "string", maxLength: 2_048 },
      http_headers: { type: "object", maxProperties: 16, additionalProperties: { type: "string", maxLength: 2_048 } },
      tool_timeout_sec: { type: "number", minimum: 1, maximum: 120 },
      enabled_tools: { type: "array", maxItems: 64, items: { type: "string" } },
      disabled_tools: { type: "array", maxItems: 64, items: { type: "string" } },
      enabled: { type: "boolean" },
      required: { type: "boolean", const: true },
      read_only: { type: "boolean" },
    },
  },
};

/** Copies a JSON value so the caller's objects are never frozen or aliased. */
function copyJson(value: unknown, depth = 0): unknown {
  if (depth > 3) throw new ConfigError();
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item) => copyJson(item, depth + 1));
  const record = requireRecord(value);
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") throw new ConfigError();
    copy[key] = copyJson(record[key], depth + 1);
  }
  return copy;
}

/**
 * Validates a Codex `mcp_servers` table and returns a normalised copy in the
 * same (Codex) spelling, so re-parsing is a no-op. The conversion to the nexora
 * document runs here too: a table that can not become a valid `mcp` block fails
 * at the layer that wrote it.
 */
function parseMcpServersField(value: unknown): CodexMcpServersTable {
  const table = requireRecord(value);
  const names = Object.keys(table).sort();
  if (names.length > maxMcpServerTableEntries) throw new ConfigError();
  const normalized: Record<string, CodexMcpServerEntry> = {};
  for (const name of names) {
    if (!mcpServerNamePattern.test(name)) throw new ConfigError();
    const entry = requireRecord(table[name]);
    for (const key of Object.keys(entry)) {
      if (key === "required" && entry[key] === false) throw unsupportedKey(mcpServerKeyName("required"));
      if (codexUnsupportedMcpServerKeys.has(key)) throw unsupportedKey(mcpServerKeyName(key));
      if (!(mcpServerEntryKeys as readonly string[]).includes(key)) throw new ConfigError();
    }
    if (entry["enabled"] !== undefined && typeof entry["enabled"] !== "boolean") throw new ConfigError();
    if (entry["required"] !== undefined && entry["required"] !== true) throw new ConfigError();
    normalized[name] = copyJson(entry) as CodexMcpServerEntry;
  }
  mcpServersToConfig(normalized);
  return freeze(normalized);
}

/**
 * Codex `mcp_servers` -> nexora `mcp`. `kind` follows from `command`/`url`;
 * `enabled = false` drops the server after it validated. Returns undefined when
 * no enabled server remains.
 */
export function mcpServersToConfig(table: CodexMcpServersTable): McpConfig | undefined {
  const servers: Record<string, unknown>[] = [];
  const disabled = new Set<string>();
  for (const name of Object.keys(table).sort()) {
    const entry = table[name]!;
    const server: Record<string, unknown> = { name };
    if (entry.command !== undefined) server["command"] = entry.command;
    if (entry.args !== undefined) server["args"] = entry.args;
    if (entry.env !== undefined) server["env"] = entry.env;
    if (entry.url !== undefined) server["url"] = entry.url;
    if (entry.http_headers !== undefined) server["headers"] = entry.http_headers;
    if (entry.enabled_tools !== undefined) server["tools"] = entry.enabled_tools;
    if (entry.disabled_tools !== undefined) server["disabledTools"] = entry.disabled_tools;
    if (entry.read_only !== undefined) server["readOnly"] = entry.read_only;
    if (entry.tool_timeout_sec !== undefined) {
      const seconds = entry.tool_timeout_sec;
      if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) throw new ConfigError();
      server["timeoutMs"] = Math.round(seconds * 1_000);
    }
    if (entry.enabled === false) disabled.add(name);
    servers.push(server);
  }
  if (servers.length === 0) return undefined;
  let parsed: McpConfig;
  try {
    parsed = parseMcpConfig({ schemaVersion: 1, servers });
  } catch {
    throw new ConfigError();
  }
  const enabled = parsed.servers.filter((server) => !disabled.has(server.name));
  return enabled.length === 0 ? undefined : freeze({ schemaVersion: 1 as const, servers: enabled });
}

function sameMcpServers(left: McpConfig, right: McpConfig): boolean {
  const canonical = (config: McpConfig): string => hashCanonicalJson({
    servers: [...config.servers].sort((a, b) => a.name.localeCompare(b.name)),
  } as unknown as JsonValue);
  return canonical(left) === canonical(right);
}

/** `model` accepts Codex's bare model id as well as nexora's `{provider, id}`. */
function parseModelAliasField(value: unknown): ConfigModelSelection | string {
  if (typeof value === "string") {
    if (value.length === 0 || value.length > 128 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) throw new ConfigError();
    return value;
  }
  return parseModelField(value);
}

function parseModelProviderField(value: unknown): string {
  if (typeof value !== "string" || !providerNamePattern.test(value)) throw new ConfigError();
  return value;
}

const approvalPolicyAliases = ["on-request", "on-failure", "untrusted"] as const;

function parseApprovalPolicyField(value: unknown): string {
  if (typeof value === "string") {
    if ((approvalPolicyAliases as readonly string[]).includes(value)) return value;
    // Recognised Codex value with no faithful nexora equivalent.
    if (value === "never") throw unsupportedKey("approval_policy");
    throw new ConfigError();
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "granular") throw unsupportedKey("approval_policy");
  }
  throw new ConfigError();
}

/**
 * Keys whose only value nexora can honour is Codex's default behaviour. The
 * accepted value changes nothing, so it is dropped (returns undefined); any
 * other recognised value is unsupported.
 */
function parseIdentityOnly(key: string, accepted: string, rejected: readonly string[]): (value: unknown) => undefined {
  return (value) => {
    if (value === accepted) return undefined;
    if (typeof value === "string" && rejected.includes(value)) throw unsupportedKey(key);
    throw new ConfigError();
  };
}

/**
 * Codex: percent of the usable window that triggers compaction after a final
 * response; 0 or omitted disables turn-end compaction. nexora compacts before a
 * Turn and has no "off" state, so 0 is recognised but unsupported rather than
 * quietly mapped onto the default threshold.
 */
function parsePostTurnCompactPercent(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 100) throw new ConfigError();
  if (value === 0) throw unsupportedKey("model_post_turn_compact_threshold_percent");
  return value;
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
      reasoning: {
        type: "object",
        properties: {
          effort: { type: "string", enum: [...reasoningEfforts] },
          summary: { type: "string", enum: [...reasoningSummaryModes] },
        },
      },
      text: { type: "object", properties: { verbosity: { type: "string", enum: [...textVerbosityLevels] } } },
      service_tier: { type: "string", enum: [...serviceTiers] },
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
      compactAtTokens: { type: "integer", minimum: 1, maximum: 1_048_576 },
    },
  },
  maxSamplingSteps: { type: "integer", minimum: 1, maximum: 1_000_000 },
  permissionProfile: { type: "string", enum: ["untrusted", "workspace-write", "dangerous-host-access"] },
  approvalMode: { type: "string", enum: ["always", "on-risk", "never"] },
  sandbox_mode: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
  approval_policy: { type: "custom", jsonSchema: { type: "string", enum: [...approvalPolicyAliases] }, parse: parseApprovalPolicyField },
  approvals_reviewer: {
    type: "custom", jsonSchema: { type: "string", enum: ["user"] },
    parse: parseIdentityOnly("approvals_reviewer", "user", ["auto_review"]),
  },
  web_search: {
    type: "custom", jsonSchema: { type: "string", enum: ["disabled"] },
    parse: parseIdentityOnly("web_search", "disabled", ["cached", "indexed", "live"]),
  },
  network_access: { type: "boolean" },
  allowModelNetwork: { type: "boolean" },
  allowMcpNetwork: { type: "boolean" },
  allowWebSearch: { type: "boolean" },
  mcp: { type: "custom", jsonSchema: mcpJsonSchema, parse: parseMcpField },
  mcp_servers: { type: "custom", jsonSchema: mcpServersJsonSchema, parse: parseMcpServersField },
  model: {
    type: "custom",
    jsonSchema: { oneOf: [modelSelectionJsonSchema, { type: "string", minLength: 1, maxLength: 128 }] },
    parse: parseModelAliasField,
  },
  model_provider: {
    type: "custom", jsonSchema: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,31}$" }, parse: parseModelProviderField,
  },
  model_context_window: { type: "integer", minimum: 1, maximum: 1_048_576 },
  model_reasoning_effort: { type: "string", enum: [...reasoningEfforts] },
  model_reasoning_summary: { type: "string", enum: [...reasoningSummaryModes] },
  model_verbosity: { type: "string", enum: [...textVerbosityLevels] },
  service_tier: { type: "string", enum: [...serviceTiers] },
  model_auto_compact_token_limit: { type: "integer", minimum: 1, maximum: 1_048_576 },
  model_auto_compact_token_limit_scope: {
    type: "custom", jsonSchema: { type: "string", enum: ["total"] },
    parse: parseIdentityOnly("model_auto_compact_token_limit_scope", "total", ["body_after_prefix"]),
  },
  model_post_turn_compact_threshold_percent: {
    type: "custom", jsonSchema: { type: "integer", minimum: 1, maximum: 100 }, parse: parsePostTurnCompactPercent,
  },
  providers: { type: "custom", jsonSchema: providersJsonSchema, parse: parseProvidersField },
  tui: { type: "custom", jsonSchema: tuiJsonSchema, parse: parseTuiField },
  commands: { type: "custom", jsonSchema: commandsJsonSchema, parse: parseCommandsField },
};

const maxProfiles = 16;
const profileNamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/u;

export function isProfileName(value: unknown): value is string {
  return typeof value === "string" && profileNamePattern.test(value)
    && value !== "constructor" && value !== "prototype";
}

function parseProfileNameField(value: unknown): string {
  if (!isProfileName(value)) throw new ConfigError();
  return value;
}

/**
 * A profile body is parsed with the same field table, alias folds and cross
 * limits as the document itself. Keys outside that table (including `profile`
 * and `profiles`, so nesting) are rejected by the table; the layer rules
 * (what a profile may not set, what the project layer may not set) are the
 * resolver's, because only it knows the layer.
 */
function parseProfileBody(value: unknown): ConfigProfileBody {
  rejectUnsupportedTopLevelKeys(value);
  const parsed = parseValue(value, { type: "object", properties: fields }) as Record<string, unknown>;
  const { mcp_servers: mcpServers, ...rest } = parsed;
  const body = foldCodexAliases(rest);
  checkCrossLimits(body as ConfigPatch);
  return (mcpServers === undefined ? body : { ...body, mcp_servers: mcpServers }) as ConfigProfileBody;
}

function parseProfilesField(value: unknown): ConfigProfiles {
  const record = requireRecord(value);
  const names = Object.keys(record).sort();
  if (names.length > maxProfiles) throw new ConfigError();
  const profiles: Record<string, ConfigProfileBody> = {};
  for (const name of names) {
    if (!isProfileName(name)) throw new ConfigError();
    profiles[name] = parseProfileBody(record[name]);
  }
  return freeze(profiles);
}

const profileNameJsonPattern = "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$";

/** Selection and definition keys; kept apart from `fields` because a profile body is `fields`. */
const profileFields: Readonly<Record<string, Definition>> = {
  profile: {
    type: "custom",
    jsonSchema: { type: "string", minLength: 1, maxLength: 32, pattern: profileNameJsonPattern },
    parse: parseProfileNameField,
  },
  profiles: {
    type: "custom",
    jsonSchema: {
      type: "object",
      maxProperties: maxProfiles,
      propertyNames: { pattern: profileNameJsonPattern },
      additionalProperties: toJsonSchema({ type: "object", properties: fields }),
    },
    parse: parseProfilesField,
  },
};

const documentFields: Readonly<Record<string, Definition>> = { ...fields, ...profileFields };

function toJsonSchema(definition: Definition): JsonValue {
  if (definition.type === "custom") return definition.jsonSchema;
  if (definition.type !== "object") return { ...definition } as JsonValue;
  return {
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(Object.entries(definition.properties).map(([key, child]) => [key, toJsonSchema(child)])),
  };
}

/**
 * The one on-disk document version. Nexora has not shipped, so there is no
 * older file to read and no migration chain: the format is edited in place
 * until the first release, and a later version is introduced only when a
 * released format has to change (ADR-0016).
 */
export const currentConfigSchemaVersion = 1;

export const configSchema = freeze({
  ...toJsonSchema({ type: "object", properties: { schemaVersion: { type: "integer", const: currentConfigSchemaVersion }, ...documentFields } }) as Record<string, JsonValue>,
  required: ["schemaVersion"],
});

export function parseConfigPatch(value: unknown): ConfigPatch {
  rejectUnsupportedTopLevelKeys(value);
  const parsed = parseValue(value, { type: "object", properties: documentFields }) as Record<string, unknown>;
  const patch = foldCodexAliases(parsed) as ConfigPatch;
  checkCrossLimits(patch);
  return freeze(patch);
}

/**
 * A Codex key nexora recognises but can not honour must not read as a typo
 * (`CONFIG_INVALID`) and must never be dropped. Only the key name is reported.
 */
function rejectUnsupportedTopLevelKeys(value: unknown): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  for (const key of Object.keys(value)) {
    if (codexUnsupportedTopLevelKeys.has(key)) throw unsupportedKey(key);
  }
}

/**
 * Parse-time fold of the Codex spellings that map onto existing canonical
 * fields. Doing it here (rather than in the resolver) keeps every consumer of a
 * parsed patch on one vocabulary and keeps the fold idempotent: the output no
 * longer contains the alias, so re-parsing it is a no-op. An alias and its
 * canonical field may both appear, but only when they agree.
 *
 * Intentionally NOT folded here: `sandbox_mode`, `approval_policy`,
 * `network_access` (the project layer must see the raw intent, see
 * `mapPolicyAliases`) and `model_provider` (needs the layer below to know the
 * model id; resolved by the resolver).
 */
function foldCodexAliases(parsed: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = { ...parsed };

  const model = output["model"];
  if (typeof model === "string") {
    if (output["modelName"] !== undefined && output["modelName"] !== model) throw new ConfigError();
    output["modelName"] = model;
    delete output["model"];
  }

  const provider = output["model_provider"];
  if (typeof provider === "string") {
    const selected = output["model"] as ConfigModelSelection | undefined;
    if (selected !== undefined && selected.provider !== provider) throw new ConfigError();
    if (output["provider"] !== undefined && output["provider"] !== provider) throw new ConfigError();
  }

  const window = output["model_context_window"];
  if (window !== undefined) {
    delete output["model_context_window"];
    const budget = (output["contextBudget"] ?? {}) as Record<string, unknown>;
    if (budget["contextWindowTokens"] !== undefined && budget["contextWindowTokens"] !== window) throw new ConfigError();
    output["contextBudget"] = { ...budget, contextWindowTokens: window };
  }

  foldModelParameterAliases(output);
  foldCompactionAliases(output);

  const table = output["mcp_servers"];
  if (table !== undefined) {
    delete output["mcp_servers"];
    const converted = mcpServersToConfig(table as CodexMcpServersTable);
    const existing = output["mcp"] as McpConfig | undefined;
    if (converted !== undefined) {
      if (existing !== undefined && !sameMcpServers(existing, converted)) throw new ConfigError();
      output["mcp"] = existing ?? converted;
    }
  }
  return output;
}

/** Moves one Codex alias into `<group>.<leaf>`; an existing canonical value must agree. */
function foldInto(output: Record<string, unknown>, alias: string, group: string, path: readonly string[]): void {
  const value = output[alias];
  if (value === undefined) return;
  delete output[alias];
  const root = { ...((output[group] ?? {}) as Record<string, unknown>) };
  let node = root;
  for (const key of path.slice(0, -1)) {
    node[key] = { ...((node[key] ?? {}) as Record<string, unknown>) };
    node = node[key] as Record<string, unknown>;
  }
  const leaf = path[path.length - 1]!;
  if (node[leaf] !== undefined && node[leaf] !== value) throw new ConfigError();
  node[leaf] = value;
  output[group] = root;
}

function foldModelParameterAliases(output: Record<string, unknown>): void {
  foldInto(output, "model_reasoning_effort", "modelParameters", ["reasoning", "effort"]);
  foldInto(output, "model_reasoning_summary", "modelParameters", ["reasoning", "summary"]);
  foldInto(output, "model_verbosity", "modelParameters", ["text", "verbosity"]);
  foldInto(output, "service_tier", "modelParameters", ["service_tier"]);
}

/**
 * Compaction thresholds keep their native unit and are never converted into one
 * another: a token limit becomes `compactAtTokens`, a percent becomes
 * `compactAtRatio` (percent / 100, exact), and the two spellings exclude each
 * other (see `checkCrossLimits`). The window is therefore never needed here.
 */
function foldCompactionAliases(output: Record<string, unknown>): void {
  foldInto(output, "model_auto_compact_token_limit", "contextBudget", ["compactAtTokens"]);
  const percent = output["model_post_turn_compact_threshold_percent"];
  if (percent !== undefined) {
    delete output["model_post_turn_compact_threshold_percent"];
    const budget = { ...((output["contextBudget"] ?? {}) as Record<string, unknown>) };
    const ratio = (percent as number) / 100;
    if (budget["compactAtRatio"] !== undefined && budget["compactAtRatio"] !== ratio) throw new ConfigError();
    budget["compactAtRatio"] = ratio;
    output["contextBudget"] = budget;
  }
}

const sandboxModeProfiles: Readonly<Record<string, PermissionProfile>> = Object.freeze({
  "read-only": "untrusted",
  "workspace-write": "workspace-write",
  "danger-full-access": "dangerous-host-access",
});

const approvalPolicyModes: Readonly<Record<string, ApprovalMode>> = Object.freeze({
  "on-request": "always",
  "on-failure": "on-risk",
  "untrusted": "always",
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
const invocationConsentKeys = new Set(["allowModelNetwork", "allowMcpNetwork", "allowWebSearch", "network_access"]);

export function stripInvocationConsent(patch: ConfigPatch): ConfigPatch {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!invocationConsentKeys.has(key)) output[key] = value;
  }
  return output as ConfigPatch;
}

export function parseConfigDocument(value: unknown): ConfigPatch {
  // A missing or non-integer version is a malformed document; a newer version
  // is "upgrade nexora"; an older version is migrated in memory when a path
  // exists and fails closed otherwise. Each is a distinct diagnostic.
  const version = typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)["schemaVersion"]
    : undefined;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version <= 0) throw new ConfigError();
  let document: unknown = value;
  if (version !== currentConfigSchemaVersion) {
    if (version > currentConfigSchemaVersion) throw new ConfigError("CONFIG_SCHEMA_UNSUPPORTED");
    // Pre-1.0 the chain is empty and this branch is unreachable (there is no
    // version below 1). After 1.0 it upgrades released documents in memory.
    try {
      document = applyConfigMigrations(value as Record<string, unknown>, version, currentConfigSchemaVersion);
    } catch (error) {
      if (error instanceof MigrationError) throw new ConfigError("CONFIG_MIGRATION_MISSING");
      throw error;
    }
  }
  rejectUnsupportedTopLevelKeys(document);
  const parsed = parseValue(document, {
    type: "object",
    properties: { schemaVersion: { type: "integer", const: currentConfigSchemaVersion }, ...documentFields },
  }) as Record<string, unknown>;
  if (parsed.schemaVersion !== currentConfigSchemaVersion) throw new ConfigError();
  delete parsed.schemaVersion;
  return parseConfigPatch(parsed);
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
      const parsed = parseValue(property.value, field);
      // A custom parser returns undefined when the only accepted value carries
      // no state (e.g. `approvals_reviewer = "user"`); the key is dropped.
      if (parsed !== undefined) output[key] = parsed;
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
  if (budget?.compactAtRatio !== undefined && budget.compactAtTokens !== undefined) throw new ConfigError();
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
