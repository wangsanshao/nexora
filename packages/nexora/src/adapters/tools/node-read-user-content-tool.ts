import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

import type { JsonValueLimits } from "../../domain/json-value.js";
import {
  ObjectStringFieldContract,
  type ToolDefinition,
  type ToolExecutionContext,
} from "../../application/tools/tool-registry.js";
import { configurationHome } from "../config/config-files.js";
import { decodeStrictUtf8, isMissing, readCheckedFile } from "../fs/bounded-file.js";

/**
 * Read-only access to user-layer skills and custom commands, bounded and
 * revalidated like read_file and the skill/rule/command readers.
 *
 * Only two directories below `<home>/.nexora` are readable:
 * - `skills/**`   — one `SKILL.md` per skill directory
 * - `commands/**` — custom command markdown
 *
 * The whitelist is the safety boundary: config.jsonc, state, logs and
 * credential files live outside these two directories and are never reachable.
 * A path is resolved with realpath and must land inside one of the two roots,
 * so `..` and symlink escapes are rejected; only regular files (no directories,
 * no symlinks) up to 32 KiB are read, and only strict UTF-8 is decoded.
 */

const defaultMaxBytes = 32 * 1024;

const defaultOutputLimits: JsonValueLimits = Object.freeze({
  maxDepth: 8,
  maxArrayItems: 8,
  maxObjectEntries: 8,
  maxStringBytes: 64 * 1024,
  maxNodes: 32,
  maxTotalBytes: 80 * 1024,
});

export type UserContentErrorCode =
  | "file_not_found"
  | "path_not_allowed"
  | "not_regular_file"
  | "too_large"
  | "not_utf8"
  | "unreadable";

export class UserContentReadError extends Error {
  readonly code: UserContentErrorCode;

  constructor(code: UserContentErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "UserContentReadError";
    this.code = code;
  }
}

export interface NodeReadUserContentToolOptions {
  readonly homeDirectory: string;
  readonly maxBytes?: number;
  readonly outputLimits?: JsonValueLimits;
}

interface ResolvedUserContentFile {
  readonly inputPath: string;
  readonly absolutePath: string;
  readonly realPath: string;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly inode: number;
  readonly nexora: string;
}

class UserContentResolver {
  readonly #homeDirectory: string;
  readonly #maxBytes: number;

  constructor(options: { readonly homeDirectory: string; readonly maxBytes: number }) {
    assertPositiveSafeInteger(options.maxBytes, "maxBytes");
    this.#homeDirectory = options.homeDirectory;
    this.#maxBytes = options.maxBytes;
  }

  resolve(inputPath: string, signal?: AbortSignal): ResolvedUserContentFile {
    signal?.throwIfAborted();
    if (inputPath.length === 0 || inputPath.includes("\0")) {
      throw new UserContentReadError("path_not_allowed", "path must be non-empty and contain no NUL");
    }
    if (path.isAbsolute(inputPath)) {
      throw new UserContentReadError("path_not_allowed", "absolute paths are not allowed");
    }
    const nexora = this.#nexoraRoot();
    signal?.throwIfAborted();
    const absolutePath = path.resolve(nexora, inputPath);
    if (!isInsideOrEqual(absolutePath, nexora)) {
      throw new UserContentReadError("path_not_allowed", "path escapes the user content directory");
    }
    assertNoSymlinkComponents(nexora, absolutePath, signal);
    signal?.throwIfAborted();
    const stat = lstatSync(absolutePath);
    if (stat.isSymbolicLink()) throw new UserContentReadError("not_regular_file", "symlinks are not allowed");
    if (!stat.isFile()) throw new UserContentReadError("not_regular_file", "path must point to a regular file");
    if (stat.size > this.#maxBytes) throw new UserContentReadError("too_large", "file exceeds the configured byte limit");
    const realPath = realpathSync.native(absolutePath);
    if (!this.#isWhitelisted(realPath, nexora)) {
      throw new UserContentReadError("path_not_allowed", "path resolves outside the skills or commands directory");
    }
    return {
      inputPath,
      absolutePath,
      realPath,
      relativePath: path.relative(nexora, realPath).split(path.sep).join(path.posix.sep),
      sizeBytes: stat.size,
      inode: stat.ino,
      nexora,
    };
  }

  readResolved(resolved: ResolvedUserContentFile, signal?: AbortSignal): string {
    const current = this.resolve(resolved.inputPath, signal);
    assertSameResolved(current, resolved);
    const before = lstatSync(current.absolutePath);
    let bytes: Buffer;
    try {
      bytes = readCheckedFile(current.absolutePath, before, (stat) => {
        if (stat.isSymbolicLink() || !stat.isFile()) throw new UserContentReadError("not_regular_file", "path must point to a regular file");
        if (stat.size > this.#maxBytes) throw new UserContentReadError("too_large", "file exceeds the configured byte limit");
      });
    } catch (error) {
      if (error instanceof UserContentReadError) throw error;
      // Changed while being read, vanished, permission denied, or O_NOFOLLOW tripped on a swapped link.
      throw new UserContentReadError("unreadable", "file could not be read", { cause: error });
    }
    if (!this.#isWhitelisted(realpathSync.native(current.absolutePath), current.nexora)) {
      throw new UserContentReadError("path_not_allowed", "path resolves outside the skills or commands directory");
    }
    try {
      return decodeStrictUtf8(bytes);
    } catch {
      throw new UserContentReadError("not_utf8", "file is not valid UTF-8");
    }
  }

  #nexoraRoot(): string {
    let home: string;
    try {
      home = configurationHome(this.#homeDirectory);
    } catch {
      throw new UserContentReadError("path_not_allowed", "user content home is unavailable");
    }
    const nexora = path.join(home, ".nexora");
    let stat;
    try {
      stat = lstatSync(nexora);
    } catch (error) {
      if (isMissing(error)) throw new UserContentReadError("file_not_found", "user content directory does not exist");
      throw new UserContentReadError("unreadable", "user content directory is unavailable", { cause: error });
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new UserContentReadError("path_not_allowed", "user content root must be a real directory");
    }
    // Normalise through the same native realpath used for the resolved file,
    // otherwise `path.relative` sees a differently-cased root on Windows and
    // returns a `..`-ridden path instead of `skills/...`.
    return realpathSync.native(nexora);
  }

  #isWhitelisted(realPath: string, nexora: string): boolean {
    for (const name of ["skills", "commands"]) {
      const root = tryRealpath(path.join(nexora, name));
      if (root !== null && isInsideOrEqual(realPath, root)) return true;
    }
    return false;
  }
}

export function createNodeReadUserContentTool(options: NodeReadUserContentToolOptions): ToolDefinition<{ readonly path: string }> {
  const resolver = new UserContentResolver({ homeDirectory: options.homeDirectory, maxBytes: options.maxBytes ?? defaultMaxBytes });
  const read = (resolved: ResolvedUserContentFile, signal: AbortSignal) => ({
    content: resolver.readResolved(resolved, signal),
    path: resolved.relativePath,
  });
  return {
    name: "read_user_content",
    description: "Read a user-layer skill or custom command file from ~/.nexora. `path` is relative to ~/.nexora: skills/<name>/SKILL.md or commands/<relative-path>.md. Only these two directories are readable.",
    revision: "node-read-user-content:v1",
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
    prepareIntentBinding(input, context) {
      const resolved = resolver.resolve(input.path, context.signal);
      return {
        preconditions: { kind: "user_content_file", relativePath: resolved.relativePath, sizeBytes: resolved.sizeBytes },
        revalidate(signal) {
          assertSameResolved(resolver.resolve(resolved.inputPath, signal), resolved);
        },
        async execute({ signal }) {
          return read(resolved, signal);
        },
      };
    },
    async execute(input, context: ToolExecutionContext) {
      context.signal.throwIfAborted();
      try {
        return read(resolver.resolve(input.path, context.signal), context.signal);
      } catch (error) {
        if (error instanceof UserContentReadError) {
          return { error: { code: error.code, path: input.path } };
        }
        throw error;
      }
    },
  };
}

function assertSameResolved(current: ResolvedUserContentFile, previous: ResolvedUserContentFile): void {
  if (current.realPath !== previous.realPath || current.inode !== previous.inode || current.sizeBytes !== previous.sizeBytes) {
    throw new UserContentReadError("path_not_allowed", "file changed since it was resolved");
  }
}

function assertNoSymlinkComponents(root: string, targetPath: string, signal?: AbortSignal): void {
  let current = root;
  for (const segment of path.relative(root, targetPath).split(path.sep)) {
    signal?.throwIfAborted();
    if (segment === "" || segment === ".") continue;
    current = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (isMissing(error)) throw new UserContentReadError("file_not_found", "path does not exist", { cause: error });
      throw new UserContentReadError("unreadable", "path is unavailable", { cause: error });
    }
    if (stat.isSymbolicLink()) throw new UserContentReadError("path_not_allowed", "symlinks are not allowed in user content paths");
  }
}

function tryRealpath(directory: string): string | null {
  try {
    return realpathSync.native(directory);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function isInsideOrEqual(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value >= Number.MAX_SAFE_INTEGER) throw new RangeError(`${label} must be a positive safe integer`);
}
