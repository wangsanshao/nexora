import type { JsonValueLimits } from "../../domain/json-value.js";
import {
  ObjectStringFieldContract,
  type ToolDefinition,
  type ToolExecutionContext,
} from "../../application/tools/tool-registry.js";
import { WorkspacePathResolutionError, WorkspacePathResolver } from "./workspace-path-resolver.js";

export interface NodeReadFileToolOptions {
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
  readonly outputLimits?: JsonValueLimits;
}

const defaultMaxBytes = 256 * 1024;
const defaultOutputLimits: JsonValueLimits = Object.freeze({
  maxDepth: 8,
  maxArrayItems: 32,
  maxObjectEntries: 32,
  maxStringBytes: 256 * 1024,
  maxNodes: 256,
  maxTotalBytes: 300 * 1024,
});

export function createNodeReadFileTool(options: NodeReadFileToolOptions): ToolDefinition<{ readonly path: string }> {
  const maxBytes = options.maxBytes ?? defaultMaxBytes;
  const resolver = new WorkspacePathResolver({
    workspaceRoot: options.workspaceRoot,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    maxFileBytes: maxBytes,
  });
  return {
    name: "read_file",
    description: "Read a file from the workspace filesystem",
    revision: "node-read-file:v1",
    input: {
      schema: new ObjectStringFieldContract(["path"]).schema,
      parse(input) {
        return new ObjectStringFieldContract(["path"]).parse(input) as { readonly path: string };
      },
    },
    concurrency: "parallel-safe",
    sideEffect: "read",
    backend: { kind: "file", revision: "node-file:v1" },
    outputLimits: options.outputLimits ?? defaultOutputLimits,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    prepareIntentBinding(input, context) {
      const snapshot = resolver.snapshotResolvedFile(input.path, context.signal);
      return {
        preconditions: filePreconditions(snapshot),
        revalidate(signal) {
          resolver.revalidateResolvedFile(snapshot, signal);
        },
        async execute({ signal }) {
          const bytes = resolver.readResolvedFile(snapshot, signal);
          return { content: Buffer.from(bytes).toString("utf8"), path: snapshot.relativePath };
        },
      };
    },
    async execute(input, context: ToolExecutionContext) {
      context.signal.throwIfAborted();
      try {
        const resolved = resolver.resolve(input.path, context.signal);
        context.signal.throwIfAborted();
        const content = Buffer.from(resolver.readResolvedFile(resolved, context.signal)).toString("utf8");
        return { content, path: resolved.relativePath };
      } catch (error) {
        if (error instanceof WorkspacePathResolutionError) {
          return { error: { code: error.code, path: input.path } };
        }
        throw error;
      }
    },
  };
}

function filePreconditions(snapshot: import("./workspace-path-resolver.js").ResolvedWorkspacePath) {
  return {
    kind: "workspace_file",
    relativePath: snapshot.relativePath,
    realPath: snapshot.realPath,
    sizeBytes: snapshot.sizeBytes,
    nlink: snapshot.nlink,
    device: snapshot.device,
    inode: snapshot.inode,
    mode: snapshot.mode,
    uid: snapshot.uid,
    gid: snapshot.gid,
  };
}
