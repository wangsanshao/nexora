import { commandLimits } from "./limits.js";
import type { ParsedCommandFile } from "./parse.js";

/**
 * Merging command candidates from every layer into one catalog.
 *
 * Precedence is `built-in > user > compat > project`: a repository can not take
 * over a name the user already relies on, and a file can never replace a
 * built-in. Losers are kept (as `shadowed`) so `/help` and `nexora commands
 * list` can explain why a file does nothing. The `project` layer exists in the
 * type so precedence is fixed now; nothing discovers it yet.
 */

export const commandLayers = Object.freeze(["user", "compat", "project"] as const);
export type CommandLayer = (typeof commandLayers)[number];

/** Rank of each source when the same name appears twice; lower wins. */
const layerRank: Readonly<Record<CommandLayer, number>> = Object.freeze({ user: 0, compat: 1, project: 2 });

export interface CommandCandidate extends ParsedCommandFile {
  readonly layer: CommandLayer;
  /** Name without the leading slash; already validated. */
  readonly name: string;
  /** Size of the source file in bytes. */
  readonly sourceBytes: number;
}

/** Closed vocabulary of diagnostics. None of them carries file content. */
export type CommandDiagnosticCode =
  | "shadowed_by_builtin"
  | "shadowed_by_layer"
  | "invalid_name"
  | "not_markdown"
  | "hidden_or_backup"
  | "not_regular_file"
  | "symlink_directory"
  | "unsafe_file"
  | "file_too_large"
  | "not_utf8"
  | "unreadable"
  | "contains_nul"
  | "frontmatter_too_large"
  | "empty_body"
  | "too_deep"
  | "layer_unavailable"
  | "layer_limit_reached"
  | "total_limit_reached"
  | "scan_limit_reached"
  | "diagnostics_truncated";

export interface CommandDiagnostic {
  readonly code: CommandDiagnosticCode;
  readonly layer: CommandLayer | "built-in";
  /** Command name when the entry had a valid one. */
  readonly name?: string;
  /** For shadowing: the source that won. */
  readonly shadowedBy?: CommandLayer | "built-in";
}

export interface CommandCatalog {
  /** Usable commands, sorted by name. */
  readonly commands: readonly CommandCandidate[];
  /** Candidates that lost to a built-in or a higher layer. */
  readonly shadowed: readonly (CommandCandidate & { readonly shadowedBy: CommandLayer | "built-in" })[];
  /** Everything worth telling the user, shadowing included; bounded. */
  readonly diagnostics: readonly CommandDiagnostic[];
  /** True when a limit stopped the scan, so the catalog may be incomplete. */
  readonly truncated: boolean;
}

export const emptyCommandCatalog: CommandCatalog = Object.freeze({
  commands: Object.freeze([]),
  shadowed: Object.freeze([]),
  diagnostics: Object.freeze([]),
  truncated: false,
});

export interface BuildCatalogInput {
  /** Names the surface owns, without the slash. They always win. */
  readonly builtinNames: readonly string[];
  readonly candidates: readonly CommandCandidate[];
  /** Diagnostics produced while discovering (skipped files, limits). */
  readonly discoveryDiagnostics?: readonly CommandDiagnostic[];
}

function byName(left: { readonly name: string }, right: { readonly name: string }): number {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

export function buildCommandCatalog(input: BuildCatalogInput): CommandCatalog {
  const builtin = new Set(input.builtinNames);
  const diagnostics: CommandDiagnostic[] = [...(input.discoveryDiagnostics ?? [])];
  let truncated = diagnostics.some((entry) =>
    entry.code === "layer_limit_reached" || entry.code === "scan_limit_reached" || entry.code === "total_limit_reached");
  const winners = new Map<string, CommandCandidate>();
  const shadowed: (CommandCandidate & { readonly shadowedBy: CommandLayer | "built-in" })[] = [];

  // Ordering by (rank, name) makes the winner independent of discovery order.
  const ordered = [...input.candidates].sort((left, right) =>
    layerRank[left.layer] - layerRank[right.layer] || byName(left, right));
  for (const candidate of ordered) {
    if (builtin.has(candidate.name)) {
      shadowed.push({ ...candidate, shadowedBy: "built-in" });
      diagnostics.push({ code: "shadowed_by_builtin", layer: candidate.layer, name: candidate.name, shadowedBy: "built-in" });
      continue;
    }
    const existing = winners.get(candidate.name);
    if (existing !== undefined) {
      shadowed.push({ ...candidate, shadowedBy: existing.layer });
      diagnostics.push({ code: "shadowed_by_layer", layer: candidate.layer, name: candidate.name, shadowedBy: existing.layer });
      continue;
    }
    if (winners.size >= commandLimits.maxCommandsTotal) {
      truncated = true;
      diagnostics.push({ code: "total_limit_reached", layer: candidate.layer });
      break;
    }
    winners.set(candidate.name, candidate);
  }

  const bounded = diagnostics.length > commandLimits.maxDiagnostics
    ? [
        ...diagnostics.slice(0, commandLimits.maxDiagnostics - 1),
        { code: "diagnostics_truncated" as const, layer: "built-in" as const },
      ]
    : diagnostics;
  return Object.freeze({
    commands: Object.freeze([...winners.values()].sort(byName)),
    shadowed: Object.freeze(shadowed),
    diagnostics: Object.freeze(bounded),
    truncated,
  });
}

export function findCommand(catalog: CommandCatalog, name: string): CommandCandidate | undefined {
  return catalog.commands.find((command) => command.name === name);
}
