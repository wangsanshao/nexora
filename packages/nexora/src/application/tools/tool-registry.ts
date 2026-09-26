import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import type { JsonObject, JsonValue } from "../../domain/json-value.js";
import { cloneJsonValue, deepFreeze } from "../../domain/json-value.js";
import type { CapturedToolSpec, ResolvedToolRef } from "../../domain/step-snapshot.js";

export type ToolConcurrency = "parallel-safe" | "exclusive";

export interface ToolInputContract<TInput> {
  readonly schema: JsonObject;
  parse(input: unknown): TInput;
}

export interface ToolExecutionContext {
  readonly signal: AbortSignal;
}

export interface ToolDefinition<TInput = unknown> {
  readonly name: string;
  readonly description: string;
  readonly revision: string;
  readonly input: ToolInputContract<TInput>;
  readonly concurrency: ToolConcurrency;
  readonly sideEffect: "none";
  execute(input: TInput, context: ToolExecutionContext): Promise<JsonValue>;
}

export interface ToolRouterSnapshot {
  readonly catalogRevision: string;
  readonly visibleSpecsHash: string;
  readonly entries: readonly ResolvedToolRef[];
  readonly visibleSpecs: readonly CapturedToolSpec[];
  resolve(name: string): ToolDefinition | null;
}

export class ToolRegistry {
  readonly #definitions = new Map<string, ToolDefinition>();

  register(definition: ToolDefinition): void {
    if (definition.name.length === 0 || definition.revision.length === 0) {
      throw new TypeError("Tool name and revision must not be empty");
    }
    if (definition.sideEffect !== "none") {
      throw new TypeError("Stage 2 ToolRegistry only accepts side-effect-free tools");
    }
    if (this.#definitions.has(definition.name)) {
      throw new TypeError(`Duplicate tool definition: ${definition.name}`);
    }
    this.#definitions.set(definition.name, definition);
  }

  snapshot(): ToolRouterSnapshot {
    const tools = [...this.#definitions.values()].sort((left, right) => left.name.localeCompare(right.name));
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
      resolve(name: string): ToolDefinition | null {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
