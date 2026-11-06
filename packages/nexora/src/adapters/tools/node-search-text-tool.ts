import { setImmediate as yieldBatch } from "node:timers/promises";
import type { JsonValueLimits } from "../../domain/json-value.js";
import { type ToolDefinition } from "../../application/tools/tool-registry.js";
import { WorkspacePathResolutionError, WorkspacePathResolver, type ResolvedWorkspaceDirectory } from "./workspace-path-resolver.js";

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

const defaultOutputLimits: JsonValueLimits = Object.freeze({
  maxDepth: 8, maxArrayItems: 256, maxObjectEntries: 8, maxStringBytes: 8_192, maxNodes: 4_096, maxTotalBytes: 256 * 1024,
});

interface SearchInput { readonly path: string; readonly query: string }

export function createNodeSearchTextTool(options: NodeSearchTextToolOptions): ToolDefinition<SearchInput> {
  const resolver = new WorkspacePathResolver({ workspaceRoot: options.workspaceRoot, ...(options.cwd ? { cwd: options.cwd } : {}), maxFileBytes: options.maxFileBytes ?? 256 * 1024 });
  const workspaceResolver = new WorkspacePathResolver({ workspaceRoot: options.workspaceRoot, maxFileBytes: options.maxFileBytes ?? 256 * 1024 });
  const maxMatches = options.maxMatches ?? 128;
  if (!Number.isSafeInteger(maxMatches) || maxMatches < 1) throw new RangeError("maxMatches must be a positive safe integer");
  const search = async (snapshot: ResolvedWorkspaceDirectory, query: string, signal: AbortSignal) => {
    if (query.length === 0) throw new TypeError("search_text query must not be empty");
    resolver.revalidateResolvedDirectory(snapshot, signal);
    const { entries } = await resolver.listDirectory(snapshot.inputPath, {
      maxDepth: options.maxDepth ?? 8, maxEntries: options.maxEntries ?? 1_024, maxScanBytes: options.maxScanBytes ?? 8 * 1024 * 1024,
    }, signal);
    const matches: { path: string; line: number; preview: string }[] = [];
    let scanBytes = 0;
    for (const entry of entries) {
      await yieldBatch();
      signal.throwIfAborted();
      if (entry.type !== "file") continue;
      const resolved = workspaceResolver.resolve(entry.path, signal);
      const remaining = (options.maxScanBytes ?? 8 * 1024 * 1024) - scanBytes;
      if (resolved.sizeBytes > remaining || remaining < 1) throw new WorkspacePathResolutionError("scan_limit_exceeded", "workspace scan byte limit exceeded");
      const bytes = workspaceResolver.readResolvedFile(resolved, signal, remaining);
      scanBytes += bytes.byteLength;
      if (scanBytes > (options.maxScanBytes ?? 8 * 1024 * 1024)) throw new WorkspacePathResolutionError("scan_limit_exceeded", "workspace scan byte limit exceeded");
      const lines = Buffer.from(bytes).toString("utf8").split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        if (index % 32 === 0) {
          await yieldBatch();
          signal.throwIfAborted();
        }
        if (line.includes(query)) {
          matches.push({ path: entry.path, line: index + 1, preview: line });
          if (matches.length >= maxMatches) return { matches, truncated: true };
        }
      }
    }
    return { matches, truncated: false };
  };
  return {
    name: "search_text", description: "Search literal text in workspace files", revision: "node-search-text:v1",
    input: {
      schema: { type: "object", properties: { path: { type: "string" }, query: { type: "string", minLength: 1 } }, required: ["path", "query"], additionalProperties: false },
      parse(input) {
        if (typeof input !== "object" || input === null || Array.isArray(input)) throw new TypeError("search_text input must be an object");
        for (const key of Object.keys(input)) {
          if (key !== "path" && key !== "query") throw new TypeError(`unknown search_text field: ${key}`);
        }
        const value = input as { readonly path?: unknown; readonly query?: unknown };
        if (typeof value.path !== "string" || typeof value.query !== "string") throw new TypeError("search_text path and query must be strings");
        if (value.query.length === 0) throw new TypeError("search_text query must not be empty");
        return { path: value.path, query: value.query };
      },
    },
    concurrency: "parallel-safe", sideEffect: "read", backend: { kind: "file", revision: "node-file:v1" },
    outputLimits: options.outputLimits ?? defaultOutputLimits,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    prepareIntentBinding(input, context) {
      const snapshot = resolver.snapshotResolvedDirectory(input.path, context.signal);
      const query = input.query;
      return {
        preconditions: { kind: "workspace_directory", relativePath: snapshot.relativePath, realPath: snapshot.realPath, device: snapshot.device, inode: snapshot.inode, mode: snapshot.mode, uid: snapshot.uid, gid: snapshot.gid },
        revalidate(signal) { resolver.revalidateResolvedDirectory(snapshot, signal); },
        execute({ signal }) { return search(snapshot, query, signal); },
      };
    },
    async execute(input, { signal }) {
      try { return await search(resolver.snapshotResolvedDirectory(input.path, signal), input.query, signal); } catch (error) {
        if (error instanceof WorkspacePathResolutionError) return { error: { code: error.code, path: input.path } };
        throw error;
      }
    },
  };
}
