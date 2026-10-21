import { readFileSync } from "node:fs";

import type { JsonValueLimits } from "../../domain/json-value.js";
import { type ToolDefinition } from "../../application/tools/tool-registry.js";
import { WorkspacePathResolutionError, WorkspacePathResolver } from "./workspace-path-resolver.js";

export interface NodeSearchTextToolOptions {
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly maxFileBytes?: number;
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly maxScanBytes?: number;
  readonly maxMatches?: number;
  readonly timeoutMs?: number;
  readonly outputLimits?: JsonValueLimits;
}

const defaultMaxFileBytes = 256 * 1024;
const defaultMaxDepth = 8;
const defaultMaxEntries = 1_024;
const defaultMaxScanBytes = 8 * 1024 * 1024;
const defaultMaxMatches = 128;
const defaultOutputLimits: JsonValueLimits = Object.freeze({
  maxDepth: 8,
  maxArrayItems: 256,
  maxObjectEntries: 8,
  maxStringBytes: 8_192,
  maxNodes: 4_096,
  maxTotalBytes: 256 * 1024,
});

interface SearchInput {
  readonly path: string;
  readonly query: string;
}

export function createNodeSearchTextTool(options: NodeSearchTextToolOptions): ToolDefinition<SearchInput> {
  const resolver = new WorkspacePathResolver({
    workspaceRoot: options.workspaceRoot,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    maxFileBytes: options.maxFileBytes ?? defaultMaxFileBytes,
  });
  const workspaceResolver = new WorkspacePathResolver({
    workspaceRoot: options.workspaceRoot,
    maxFileBytes: options.maxFileBytes ?? defaultMaxFileBytes,
  });
  return {
    name: "search_text",
    description: "Search literal text in workspace files",
    revision: "node-search-text:v1",
    input: {
      schema: {
        type: "object",
        properties: { path: { type: "string" }, query: { type: "string" } },
        required: ["path", "query"],
        additionalProperties: false,
      },
      parse(input) {
        if (typeof input !== "object" || input === null || Array.isArray(input)) {
          throw new TypeError("search_text input must be an object");
        }
        const value = input as { readonly path?: unknown; readonly query?: unknown };
        if (typeof value.path !== "string" || typeof value.query !== "string") {
          throw new TypeError("search_text path and query must be strings");
        }
        if (value.query.length === 0) {
          throw new TypeError("search_text query must not be empty");
        }
        return { path: value.path, query: value.query };
      },
    },
    concurrency: "parallel-safe",
    sideEffect: "read",
    backend: { kind: "file", revision: "node-file:v1" },
    outputLimits: options.outputLimits ?? defaultOutputLimits,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    prepareIntentBinding(input, context) {
      const snapshot = resolver.snapshotResolvedDirectory(input.path, context.signal);
      return {
        preconditions: directoryPreconditions(snapshot),
        revalidate(signal) {
          resolver.revalidateResolvedDirectory(snapshot, signal);
        },
      };
    },
    async execute(input, { signal }) {
      try {
        const entries = resolver.listDirectory(input.path, {
          maxDepth: options.maxDepth ?? defaultMaxDepth,
          maxEntries: options.maxEntries ?? defaultMaxEntries,
          maxScanBytes: options.maxScanBytes ?? defaultMaxScanBytes,
        }, signal);
        const matches: { path: string; line: number; preview: string }[] = [];
        const maxMatches = options.maxMatches ?? defaultMaxMatches;
        for (const entry of entries) {
          signal.throwIfAborted();
          if (entry.type !== "file") {
            continue;
          }
          const resolved = workspaceResolver.resolve(entry.path, signal);
          const content = readFileSync(resolved.absolutePath, "utf8");
          const lines = content.split(/\r?\n/);
          for (const [index, line] of lines.entries()) {
            if (line.includes(input.query)) {
              matches.push({ path: entry.path, line: index + 1, preview: line });
              if (matches.length >= maxMatches) {
                return { matches, truncated: true };
              }
            }
          }
        }
        return { matches, truncated: false };
      } catch (error) {
        if (error instanceof WorkspacePathResolutionError) {
          return { error: { code: error.code, path: input.path } };
        }
        throw error;
      }
    },
  };
}

function directoryPreconditions(snapshot: { readonly relativePath: string; readonly realPath: string }) {
  return {
    kind: "workspace_directory",
    relativePath: snapshot.relativePath,
    realPath: snapshot.realPath,
  };
}
