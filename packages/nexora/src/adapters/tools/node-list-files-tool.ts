import type { JsonObject, JsonValueLimits } from "../../domain/json-value.js";
import { type ToolDefinition } from "../../application/tools/tool-registry.js";
import { WorkspacePathResolutionError, WorkspacePathResolver, type ResolvedWorkspaceDirectory } from "./workspace-path-resolver.js";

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

const defaultOutputLimits: JsonValueLimits = Object.freeze({
  maxDepth: 8, maxArrayItems: 1_024, maxObjectEntries: 8, maxStringBytes: 4_096, maxNodes: 8_192, maxTotalBytes: 256 * 1024,
});

export function createNodeListFilesTool(options: NodeListFilesToolOptions): ToolDefinition<{ readonly path: string; readonly maxDepth?: string }> {
  const resolver = new WorkspacePathResolver({ workspaceRoot: options.workspaceRoot, ...(options.cwd ? { cwd: options.cwd } : {}), maxFileBytes: options.maxFileBytes ?? 256 * 1024 });
  const list = async (snapshot: ResolvedWorkspaceDirectory, maxDepth: number, signal: AbortSignal) => {
    resolver.revalidateResolvedDirectory(snapshot, signal);
    // A large tree (node_modules, build output) is a normal workspace, not an
    // error: return what fits and let the caller narrow `path` or `maxDepth`.
    const listing = await resolver.listDirectory(snapshot.inputPath, {
      maxDepth, maxEntries: options.maxEntries ?? 512, maxScanBytes: options.maxScanBytes ?? 8 * 1024 * 1024,
      onLimit: "truncate",
    }, signal);
    return {
      entries: listing.entries.map((entry): JsonObject => ({
        path: entry.path, type: entry.type, sizeBytes: entry.sizeBytes, nlink: entry.nlink,
      })),
      truncated: listing.truncated,
    };
  };
  return {
    name: "list_files", description: "List files in a workspace directory; `truncated` means narrow the path or maxDepth", revision: "node-list-files:v1",
    input: {
      schema: { type: "object", properties: { path: { type: "string" }, maxDepth: { type: "string" } }, required: ["path"], additionalProperties: false },
      parse(input) {
        if (typeof input !== "object" || input === null || Array.isArray(input)) throw new TypeError("list_files input must be an object");
        for (const key of Object.keys(input)) {
          if (key !== "path" && key !== "maxDepth") throw new TypeError(`unknown list_files field: ${key}`);
        }
        const value = input as { readonly path?: unknown; readonly maxDepth?: unknown };
        if (typeof value.path !== "string") throw new TypeError("list_files path must be a string");
        if (value.maxDepth !== undefined && typeof value.maxDepth !== "string") throw new TypeError("list_files maxDepth must be a string");
        return value.maxDepth === undefined ? { path: value.path } : { path: value.path, maxDepth: value.maxDepth };
      },
    },
    concurrency: "parallel-safe", sideEffect: "read", backend: { kind: "file", revision: "node-file:v1" },
    outputLimits: options.outputLimits ?? defaultOutputLimits,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    prepareIntentBinding(input, context) {
      const snapshot = resolver.snapshotResolvedDirectory(input.path, context.signal);
      const maxDepth = input.maxDepth === undefined ? options.maxDepth ?? 4 : parseDepth(input.maxDepth);
      return {
        preconditions: { kind: "workspace_directory", relativePath: snapshot.relativePath, realPath: snapshot.realPath, device: snapshot.device, inode: snapshot.inode, mode: snapshot.mode, uid: snapshot.uid, gid: snapshot.gid, maxDepth },
        revalidate(signal) { resolver.revalidateResolvedDirectory(snapshot, signal); },
        execute({ signal }) { return list(snapshot, maxDepth, signal); },
      };
    },
    async execute(input, { signal }) {
      try {
        const snapshot = resolver.snapshotResolvedDirectory(input.path, signal);
        const maxDepth = input.maxDepth === undefined ? options.maxDepth ?? 4 : parseDepth(input.maxDepth);
        return await list(snapshot, maxDepth, signal);
      } catch (error) {
        if (error instanceof WorkspacePathResolutionError) return { error: { code: error.code, path: input.path } };
        throw error;
      }
    },
  };
}

function parseDepth(value: string): number {
  const depth = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(depth)) throw new WorkspacePathResolutionError("invalid_depth", "maxDepth must be a non-negative safe integer");
  return depth;
}
