import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import type { JsonObject, JsonValue, JsonValueLimits } from "../../domain/json-value.js";
import { cloneJsonValue, deepFreeze } from "../../domain/json-value.js";
import type { CapturedToolSpec, ResolvedToolRef } from "../../domain/step-snapshot.js";
import type { ArtifactReference } from "../../ports/artifact-store.js";

export type ToolConcurrency = "parallel-safe" | "exclusive";
export type ToolSideEffect = "none" | "read" | "write" | "process" | "network";

export interface ToolBackendRef {
  readonly kind: string;
  readonly revision: string;
}

export interface ToolRuntimeMetadata {
  readonly sideEffect: ToolSideEffect;
  /** Present when re-running this tool cannot silently duplicate its effect. */
  readonly duplicateExecutionGuard?: "preimage";
  readonly backend: ToolBackendRef;
  readonly outputLimits?: JsonValueLimits;
  readonly timeoutMs?: number;
  readonly cancellationGraceMs?: number;
}

export interface ToolInputContract<TInput> {
  readonly schema: JsonObject;
  parse(input: unknown): TInput;
}

export interface ToolExecutionContext {
  readonly signal: AbortSignal;
  readonly metadataLossApproved?: boolean;
  readonly commitArtifact?: (content: Uint8Array, signal: AbortSignal) => Promise<ArtifactReference>;
}

export interface ToolIntentBindingContext {
  readonly signal: AbortSignal;
}

export interface ToolIntentBinding {
  readonly preconditions: JsonValue | null;
  readonly metadataLoss?: readonly string[];
  revalidate(signal: AbortSignal): Promise<void> | void;
  execute?(context: ToolExecutionContext): Promise<JsonValue>;
}

export interface ToolDefinition<TInput = unknown> {
  readonly name: string;
  readonly description: string;
  readonly revision: string;
  readonly input: ToolInputContract<TInput>;
  readonly concurrency: ToolConcurrency;
  readonly sideEffect: ToolSideEffect;
  readonly duplicateExecutionGuard?: "preimage";
  readonly backend?: ToolBackendRef;
  readonly outputLimits?: JsonValueLimits;
  readonly timeoutMs?: number;
  readonly cancellationGraceMs?: number;
  prepareIntentBinding?(input: TInput, context: ToolIntentBindingContext): Promise<ToolIntentBinding> | ToolIntentBinding;
  execute(input: TInput, context: ToolExecutionContext): Promise<JsonValue>;
}

export type RegisteredToolDefinition<TInput = unknown> = Omit<ToolDefinition<TInput>, "backend" | "outputLimits" | "timeoutMs"> & ToolRuntimeMetadata;

export interface ToolRouterSnapshot {
  readonly catalogRevision: string;
  readonly visibleSpecsHash: string;
  readonly entries: readonly ResolvedToolRef[];
  readonly visibleSpecs: readonly CapturedToolSpec[];
  /** Names of tools dropped by the snapshot cap; always empty when no cap is given. */
  readonly skipped: readonly string[];
  resolve(name: string): RegisteredToolDefinition | null;
}

export class ToolRegistry {
  readonly #definitions = new Map<string, RegisteredToolDefinition>();

  register(definition: ToolDefinition): void {
    if (definition.name.length === 0 || definition.revision.length === 0) {
      throw new TypeError("Tool name and revision must not be empty");
    }
    if (!isToolSideEffect(definition.sideEffect)) {
      throw new TypeError("Tool sideEffect is invalid");
    }
    if (definition.duplicateExecutionGuard !== undefined && definition.duplicateExecutionGuard !== "preimage") {
      throw new TypeError("Tool duplicateExecutionGuard is invalid");
    }
    if (this.#definitions.has(definition.name)) {
      throw new TypeError(`Duplicate tool definition: ${definition.name}`);
    }
    this.#definitions.set(definition.name, normalizeToolDefinition(definition));
  }

  snapshot(maxTools?: number): ToolRouterSnapshot {
    const registered = [...this.#definitions.values()];
    // The cap drops the tools registered last (MCP tools follow the built-ins),
    // so a large catalog degrades to the built-ins plus the first servers rather
    // than failing the Turn.
    const skipped = maxTools !== undefined && registered.length > maxTools
      ? registered.slice(maxTools).map(({ name }) => name)
      : [];
    const kept = skipped.length > 0 ? registered.slice(0, maxTools) : registered;
    const tools = kept.sort((left, right) => Buffer.compare(Buffer.from(left.name, "utf8"), Buffer.from(right.name, "utf8")));
    const entries = tools.map(({ name, revision }) => ({ name, revision }));
    const visibleSpecs = tools.map(({ name, description, input }) => ({
      name,
      description,
      inputSchema: cloneJsonValue(input.schema, {
        maxDepth: 64,
        maxArrayItems: 65_536,
        maxObjectEntries: 65_536,
        maxStringBytes: 1_048_576,
        maxNodes: 1_000_000,
        maxTotalBytes: 16_777_216,
      }) as JsonObject,
    }));
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const catalogRevision = hashCanonicalJson(entries as unknown as JsonValue);
    const visibleSpecsHash = hashCanonicalJson(visibleSpecs as unknown as JsonValue);
    return deepFreeze({
      catalogRevision,
      visibleSpecsHash,
      entries,
      visibleSpecs,
      skipped,
      resolve(name: string): RegisteredToolDefinition | null {
        return byName.get(name) ?? null;
      },
    });
  }
}

export class ObjectStringFieldContract implements ToolInputContract<{ readonly [key: string]: string }> {
  readonly schema: JsonObject;
  readonly #required: readonly string[];

  constructor(required: readonly string[]) {
    this.#required = [...required];
    this.schema = deepFreeze({
      type: "object",
      properties: Object.fromEntries(required.map((name) => [name, { type: "string" }])),
      required: [...required],
      additionalProperties: false,
    }) as JsonObject;
  }

  parse(input: unknown): { readonly [key: string]: string } {
    if (!isPlainObject(input)) {
      throw new TypeError("tool input must be an object");
    }
    const allowed = new Set(this.#required);
    for (const key of Object.keys(input)) {
      if (!allowed.has(key)) {
        throw new TypeError(`unknown tool input field: ${key}`);
      }
    }
    const result: Record<string, string> = {};
    for (const key of this.#required) {
      const value = input[key];
      if (typeof value !== "string") {
        throw new TypeError(`tool input field ${key} must be a string`);
      }
      result[key] = value;
    }
    return deepFreeze(result);
  }
}

function normalizeToolDefinition(definition: ToolDefinition): RegisteredToolDefinition {
  const backend = definition.backend ?? { kind: "none", revision: "none" };
  assertNonEmpty(backend.kind, "Tool backend kind");
  assertNonEmpty(backend.revision, "Tool backend revision");
  if (definition.timeoutMs !== undefined) {
    assertPositiveSafeInteger(definition.timeoutMs, "Tool timeoutMs");
  }
  if (definition.cancellationGraceMs !== undefined) {
    assertPositiveSafeInteger(definition.cancellationGraceMs, "Tool cancellationGraceMs");
    if (definition.cancellationGraceMs > 60_000) throw new RangeError("Tool cancellationGraceMs exceeds 60000");
  }
  if (definition.outputLimits !== undefined) {
    assertJsonValueLimits(definition.outputLimits);
  }
  const normalized = {
    ...definition,
    backend: { kind: backend.kind, revision: backend.revision },
    ...(definition.outputLimits ? { outputLimits: { ...definition.outputLimits } } : {}),
    ...(definition.timeoutMs !== undefined ? { timeoutMs: definition.timeoutMs } : {}),
  } as RegisteredToolDefinition;
  return deepFreeze(normalized);
}

function isToolSideEffect(value: unknown): value is ToolSideEffect {
  return value === "none" || value === "read" || value === "write" || value === "process" || value === "network";
}

function assertJsonValueLimits(limits: JsonValueLimits): void {
  assertPositiveSafeInteger(limits.maxDepth, "outputLimits.maxDepth");
  assertPositiveSafeInteger(limits.maxArrayItems, "outputLimits.maxArrayItems");
  assertPositiveSafeInteger(limits.maxObjectEntries, "outputLimits.maxObjectEntries");
  assertPositiveSafeInteger(limits.maxStringBytes, "outputLimits.maxStringBytes");
  assertPositiveSafeInteger(limits.maxNodes, "outputLimits.maxNodes");
  assertPositiveSafeInteger(limits.maxTotalBytes, "outputLimits.maxTotalBytes");
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive safe integer`);
  }
}

function assertNonEmpty(value: string, label: string): void {
  if (value.length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
