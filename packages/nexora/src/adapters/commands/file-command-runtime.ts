import {
  buildCommandCatalog,
  emptyCommandCatalog,
  type CommandCandidate,
  type CommandCatalog,
  type CommandDiagnostic,
  type CommandLayer,
} from "../../application/commands/catalog.js";
import { invokeCommand, parseCommandInvocation, type CommandRuntime, type InvokeResult } from "../../application/commands/invoke.js";
import { validateCommandName } from "../../application/commands/name.js";
import { loadCommandFile, resolveCommandRoots, scanCommandRoot, type CommandRoot } from "./discover.js";

export interface FileCommandRuntimeOptions {
  /** Defaults to the process home directory. */
  readonly homeDirectory?: string;
  /** `commands.codexPrompts`; on unless the user turned it off. */
  readonly codexPrompts: boolean;
  /** Names the surface owns, without the slash. */
  readonly builtinNames: readonly string[];
  /** Test seam. */
  readonly now?: () => number;
  /** Rescans closer together than this reuse the last catalog; default 1 s. */
  readonly minRefreshIntervalMs?: number;
}

export interface FileCommandRuntime extends CommandRuntime {
  readonly codexPrompts: boolean;
}

interface Source {
  readonly root: CommandRoot;
  readonly relativePath: string;
}

/**
 * Command runtime over the real file system.
 *
 * The catalog is a cache for listing and completion only. A command's text is
 * read again, under the same checks, at the moment it runs, so a file that was
 * replaced, linked elsewhere or made unsafe after the scan is refused instead
 * of being expanded from a stale copy.
 */
export function createFileCommandRuntime(options: FileCommandRuntimeOptions): FileCommandRuntime {
  const now = options.now ?? Date.now;
  const minInterval = options.minRefreshIntervalMs ?? 1_000;
  let catalog: CommandCatalog = emptyCommandCatalog;
  let sources = new Map<string, Source>();
  let scannedAt = Number.NEGATIVE_INFINITY;

  const key = (layer: CommandLayer, name: string): string => `${layer}\0${name}`;

  function scan(): CommandCatalog {
    const resolved = resolveCommandRoots({
      ...(options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory }),
      codexPrompts: options.codexPrompts,
    });
    const candidates: CommandCandidate[] = [];
    const diagnostics: CommandDiagnostic[] = [...resolved.diagnostics];
    const next = new Map<string, Source>();
    for (const root of resolved.roots) {
      const result = scanCommandRoot(root);
      diagnostics.push(...result.diagnostics);
      for (const { relativePath, ...candidate } of result.candidates) {
        candidates.push(candidate);
        next.set(key(candidate.layer, candidate.name), { root, relativePath });
      }
    }
    sources = next;
    scannedAt = now();
    catalog = buildCommandCatalog({ builtinNames: options.builtinNames, candidates, discoveryDiagnostics: diagnostics });
    return catalog;
  }

  function refresh(force = false): CommandCatalog {
    if (!force && now() - scannedAt < minInterval) return catalog;
    return scan();
  }

  function load(layer: CommandLayer, name: string) {
    const source = sources.get(key(layer, name));
    return source === undefined ? null : loadCommandFile(source.root, source.relativePath);
  }

  function invoke(text: string): InvokeResult {
    const attempt = (): InvokeResult => invokeCommand(catalog, text, ({ layer, name }) => {
      const loaded = load(layer, name);
      return loaded !== null && loaded.ok ? loaded.parsed : null;
    });
    const first = attempt();
    if (first.ok || first.code !== "command_not_found") return first;
    // `/usr/bin/env` and other text that can not be a command name never justify a scan.
    const invocation = parseCommandInvocation(text);
    if (invocation === null || !validateCommandName(invocation.name).ok) return first;
    // A file added a moment ago is not in the cache yet; look once, then give up.
    refresh(true);
    return attempt();
  }

  scan();
  return {
    codexPrompts: options.codexPrompts,
    catalog: () => catalog,
    refresh: () => refresh(false),
    invoke,
    read(name) {
      const command = catalog.commands.find((entry) => entry.name === name);
      if (command === undefined) return null;
      const loaded = load(command.layer, command.name);
      if (loaded === null || !loaded.ok) return null;
      return { layer: command.layer, parsed: loaded.parsed, sourceBytes: loaded.sourceBytes };
    },
  };
}
