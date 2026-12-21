import type { JsonValueLimits } from "../../domain/json-value.js";
import { type ToolDefinition } from "../../application/tools/tool-registry.js";
import { WebSearchBackendError, type WebSearchBackend } from "../../ports/web-search.js";
import { WebSearchBudget } from "./web-search-common.js";

export interface WebSearchToolOptions {
  readonly backend: WebSearchBackend;
  readonly budget: WebSearchBudget;
  /**
   * Invocation acknowledgement that outbound web search is permitted
   * (`--allow-web-search`). When false the tool fails closed with
   * `web_search_network_not_allowed`; the runtime only registers the tool when
   * the flag was granted, so this is a defensive, testable guard.
   */
  readonly allowWebSearch?: boolean;
  readonly maxQueryLength?: number;
  readonly defaultCount?: number;
  readonly maxCount?: number;
  readonly outputLimits?: JsonValueLimits;
}

interface WebSearchInput { readonly query: string; readonly count: number }

const defaultMaxQueryLength = 500;
const defaultCount = 5;
const defaultMaxCount = 10;

const defaultOutputLimits: JsonValueLimits = Object.freeze({
  maxDepth: 8, maxArrayItems: 64, maxObjectEntries: 16, maxStringBytes: 16_384, maxNodes: 4_096, maxTotalBytes: 256 * 1024,
});

export function createWebSearchTool(options: WebSearchToolOptions): ToolDefinition<WebSearchInput> {
  const allowWebSearch = options.allowWebSearch !== false;
  const maxQueryLength = options.maxQueryLength ?? defaultMaxQueryLength;
  const defaultCountValue = options.defaultCount ?? defaultCount;
  const maxCount = options.maxCount ?? defaultMaxCount;

  return {
    name: "web_search",
    description: "Search the web and return candidate URLs with titles, snippets and source attribution. Read-only.",
    revision: "deepseek-web:v1",
    input: {
      schema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: maxQueryLength },
          count: { type: "integer", minimum: 1, maximum: maxCount },
        },
        required: ["query"],
        additionalProperties: false,
      },
      parse(input) {
        if (typeof input !== "object" || input === null || Array.isArray(input)) throw new TypeError("web_search input must be an object");
        for (const key of Object.keys(input)) {
          if (key !== "query" && key !== "count") throw new TypeError(`unknown web_search field: ${key}`);
        }
        const value = input as { readonly query?: unknown; readonly count?: unknown };
        if (typeof value.query !== "string") throw new TypeError("web_search query must be a string");
        if (value.query.length === 0 || value.query.length > maxQueryLength) throw new TypeError("web_search query length out of range");
        if (/[\u0000-\u001f\u007f-\u009f]/u.test(value.query)) throw new TypeError("web_search query contains control characters");
        const count = value.count === undefined ? defaultCountValue : value.count;
        if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > maxCount) {
          throw new TypeError("web_search count must be an integer within range");
        }
        return { query: value.query, count };
      },
    },
    concurrency: "parallel-safe",
    sideEffect: "read",
    backend: { kind: "web-search", revision: "deepseek-web:v1" },
    outputLimits: options.outputLimits ?? defaultOutputLimits,
    async execute(input, { signal }) {
      if (!allowWebSearch) return { error: { code: "web_search_network_not_allowed" } };
      if (!options.budget.trySearch()) return { error: { code: "web_search_limit_exceeded" } };
      try {
        const response = await options.backend.search(input.query, { count: input.count }, signal);
        return { results: response.results };
      } catch (error) {
        if (error instanceof WebSearchBackendError) return { error: { code: error.code } };
        throw error;
      }
    },
  };
}
