import type { JsonValueLimits } from "../../domain/json-value.js";
import { type ToolDefinition } from "../../application/tools/tool-registry.js";
import { WebSearchBackendError, type WebSearchBackend } from "../../ports/web-search.js";
import { isSafeFetchUrl, WebSearchBudget } from "./web-search-common.js";

export interface WebFetchToolOptions {
  readonly backend: WebSearchBackend;
  readonly budget: WebSearchBudget;
  /** Invocation acknowledgement; when false the tool fails closed (see createWebSearchTool). */
  readonly allowWebSearch?: boolean;
  readonly maxUrlLength?: number;
  readonly outputLimits?: JsonValueLimits;
}

interface WebFetchInput { readonly url: string }

const defaultMaxUrlLength = 2_048;

const defaultOutputLimits: JsonValueLimits = Object.freeze({
  maxDepth: 8, maxArrayItems: 16, maxObjectEntries: 16, maxStringBytes: 200_000, maxNodes: 512, maxTotalBytes: 256 * 1024,
});

export function createWebFetchTool(options: WebFetchToolOptions): ToolDefinition<WebFetchInput> {
  const allowWebSearch = options.allowWebSearch !== false;
  const maxUrlLength = options.maxUrlLength ?? defaultMaxUrlLength;

  return {
    name: "web_fetch",
    description: "Fetch a web page over http/https and return its content as Markdown with source attribution. Read-only.",
    revision: "deepseek-web:v1",
    input: {
      schema: {
        type: "object",
        properties: {
          url: { type: "string", minLength: 1, maxLength: maxUrlLength },
        },
        required: ["url"],
        additionalProperties: false,
      },
      parse(input) {
        if (typeof input !== "object" || input === null || Array.isArray(input)) throw new TypeError("web_fetch input must be an object");
        for (const key of Object.keys(input)) {
          if (key !== "url") throw new TypeError(`unknown web_fetch field: ${key}`);
        }
        const value = input as { readonly url?: unknown };
        if (typeof value.url !== "string") throw new TypeError("web_fetch url must be a string");
        if (value.url.length === 0 || value.url.length > maxUrlLength) throw new TypeError("web_fetch url length out of range");
        if (!isSafeFetchUrl(value.url)) throw new TypeError("web_fetch url must be http/https without embedded credentials");
        return { url: value.url };
      },
    },
    concurrency: "parallel-safe",
    sideEffect: "read",
    backend: { kind: "web-search", revision: "deepseek-web:v1" },
    outputLimits: options.outputLimits ?? defaultOutputLimits,
    async execute(input, { signal }) {
      if (!allowWebSearch) return { error: { code: "web_search_network_not_allowed" } };
      if (options.backend.capabilities.fetch !== true || typeof options.backend.fetch !== "function") {
        return { error: { code: "web_fetch_failed" } };
      }
      if (!options.budget.tryFetch()) return { error: { code: "web_fetch_limit_exceeded" } };
      try {
        const result = await options.backend.fetch(input.url, signal);
        // The URL is echoed back as the explicit source attribution for the content.
        return { url: input.url, title: result.title, content: result.content };
      } catch (error) {
        if (error instanceof WebSearchBackendError) return { error: { code: error.code } };
        throw error;
      }
    },
  };
}
