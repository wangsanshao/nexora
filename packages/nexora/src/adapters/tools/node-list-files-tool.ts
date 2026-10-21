import type { JsonObject, JsonValueLimits } from "../../domain/json-value.js";
import { type ToolDefinition } from "../../application/tools/tool-registry.js";
import { WorkspacePathResolutionError, WorkspacePathResolver } from "./workspace-path-resolver.js";

export interface NodeListFilesToolOptions {
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly maxFileBytes?: number;
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly maxScanBytes?: number;
  readonly timeoutMs?: number;
  readonly outputLimits?: JsonValueLimits;
}

const defaultMaxFileBytes = 256 * 1024;
const defaultMaxDepth = 4;
const defaultMaxEntries = 512;
const defaultMaxScanBytes = 8 * 1024 * 1024;
const defaultOutputLimits: JsonValueLimits = Object.freeze({
  maxDepth: 8,
  maxArrayItems: 1_024,
  maxObjectEntries: 8,
  maxStringBytes: 4_096,
  maxNodes: 8_192,
  maxTotalBytes: 256 * 1024,
});

export function createNodeListFilesTool(options: NodeListFilesToolOptions): ToolDefinition<{ readonly path: string; readonly maxDepth?: string }> {
  const resolver = new WorkspacePathResolver({
    workspaceRoot: options.workspaceRoot,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    maxFileBytes: options.maxFileBytes ?? defaultMaxFileBytes,
  });
  return {
    name: "list_files",
    description: "List files in a workspace directory",
    revision: "node-list-files:v1",
    input: {
      schema: {
        type: "object",
        properties: { path: { type: "string" }, maxDepth: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
      parse(input) {
        if (typeof input !== "object" || input === null || Array.isArray(input)) {
          throw new TypeError("list_files input must be an object");
        }
        const value = input as { readonly path?: unknown; readonly maxDepth?: unknown };
        if (typeof value.path !== "string") {
          throw new TypeError("list_files path must be a string");
        }
        if (value.maxDepth !== undefined && typeof value.maxDepth !== "string") {
          throw new TypeError("list_files maxDepth must be a string");
        }
        return value.maxDepth === undefined ? { path: value.path } : { path: value.path, maxDepth: value.maxDepth };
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
        const maxDepth = input.maxDepth === undefined ? options.maxDepth ?? defaultMaxDepth : parseDepth(input.maxDepth);
        const entries = resolver.listDirectory(input.path, {
          maxDepth,
          maxEntries: options.maxEntries ?? defaultMaxEntries,
          maxScanBytes: options.maxScanBytes ?? defaultMaxScanBytes,
        }, signal).map((entry): JsonObject => ({
          path: entry.path,
          type: entry.type,
          sizeBytes: entry.sizeBytes,
          nlink: entry.nlink,
        }));
        return { entries };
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

function parseDepth(value: string): number {
  const depth = Number(value);
  if (!Number.isSafeInteger(depth) || depth < 0) {
    throw new WorkspacePathResolutionError("invalid_depth", "maxDepth must be a non-negative safe integer");
  }
  return depth;
}
