import type { CommandCatalog, CommandDiagnostic, CommandDiagnosticCode, CommandLayer } from "../application/commands/catalog.js";
import { slashCommands, slashSourceTag } from "./slash-commands.js";

/**
 * Text of the `/help` panel: the built-in commands, the custom commands with
 * where each came from, and what was skipped or hidden and why.
 *
 * Lines carry names and counts only: never a path, file content or argument.
 */

export const maxHelpLines = 40;

const diagnosticText: Readonly<Record<CommandDiagnosticCode, string>> = Object.freeze({
  // Shadowing is worded from `shadowedBy` below; these are only the fallback.
  shadowed_by_builtin: "hidden by a built-in command",
  shadowed_by_layer: "hidden by a higher-priority command",
  invalid_name: "skipped: name is not lower-case letters, digits, - and _ (at most 3 segments)",
  not_markdown: "skipped: not a .md file",
  not_regular_file: "skipped: not a regular file",
  symlink_directory: "skipped: a link to a directory is not followed",
  unsafe_file: "skipped: not owned by you or writable by everyone",
  file_too_large: "skipped: larger than 32 KiB",
  not_utf8: "skipped: not valid UTF-8",
  unreadable: "skipped: could not be read",
  contains_nul: "skipped: contains a NUL byte",
  frontmatter_too_large: "skipped: frontmatter larger than 4 KiB",
  empty_body: "skipped: no text after the frontmatter",
  too_deep: "skipped: nested more than 3 levels",
  layer_unavailable: "directory not read: it is missing the expected owner or permissions",
  layer_limit_reached: "stopped: too many files in this layer",
  total_limit_reached: "stopped: too many commands in total",
  scan_limit_reached: "stopped: too many directory entries",
  diagnostics_truncated: "more diagnostics were left out",
});

const layerLabel: Readonly<Record<CommandLayer | "built-in", string>> = Object.freeze({
  user: "user",
  compat: "codex",
  project: "project",
  "built-in": "built-in",
});

function describeDiagnostics(diagnostics: readonly CommandDiagnostic[]): string[] {
  const named: string[] = [];
  const counted = new Map<string, number>();
  for (const entry of diagnostics) {
    if (entry.name !== undefined) {
      const reason = entry.shadowedBy === undefined ? diagnosticText[entry.code] : `hidden by ${layerLabel[entry.shadowedBy]}`;
      named.push(`  /${entry.name} [${layerLabel[entry.layer]}] ${reason}`);
    } else {
      const text = `${layerLabel[entry.layer]}: ${diagnosticText[entry.code]}`;
      counted.set(text, (counted.get(text) ?? 0) + 1);
    }
  }
  const lines = [...counted].map(([text, count]) => `  ${count > 1 ? `${count} files ` : ""}${text}`);
  return [...named, ...lines];
}

export interface HelpInput {
  readonly catalog: CommandCatalog;
  /** `commands.codexPrompts`; reported so a missing Codex layer is not a mystery. */
  readonly codexPrompts: boolean;
}

export function buildHelpLines(input: HelpInput): readonly string[] {
  const width = Math.max(...slashCommands.map((command) => command.name.length), ...input.catalog.commands.map((command) => command.name.length + 1));
  const lines: string[] = ["Commands"];
  for (const command of slashCommands) lines.push(`  ${command.name.padEnd(width)}  ${command.description}`);

  lines.push("", "Custom commands");
  if (input.catalog.commands.length === 0) {
    lines.push("  none found in ~/.nexora/commands" + (input.codexPrompts ? " or ~/.codex/prompts" : ""));
  }
  for (const command of input.catalog.commands) {
    const hint = command.argumentHint === undefined ? "" : ` ${command.argumentHint}`;
    lines.push(`  ${`/${command.name}${hint}`.padEnd(width)}  ${slashSourceTag(command.layer)} ${command.description}`.trimEnd());
  }

  const notes = describeDiagnostics(input.catalog.diagnostics);
  const ignored = input.catalog.commands.filter((command) => command.ignoredKeys.length > 0).length;
  const codexLine = input.codexPrompts
    ? "~/.codex/prompts is read (set commands.codexPrompts to false in ~/.nexora/config.jsonc to stop)"
    : "~/.codex/prompts is not read (commands.codexPrompts is false)";
  if (notes.length > 0 || ignored > 0) {
    lines.push("", "Notes");
    lines.push(...notes);
    if (ignored > 0) lines.push(`  ${ignored} command${ignored === 1 ? "" : "s"} carry frontmatter keys that are ignored (they cannot change permissions or tools)`);
  }
  lines.push("", codexLine, "Run 'nexora commands list' for the full list.");
  if (lines.length > maxHelpLines) {
    const hidden = lines.length - (maxHelpLines - 1);
    return [...lines.slice(0, maxHelpLines - 1), `  … ${hidden} more line${hidden === 1 ? "" : "s"}; run 'nexora commands list'`];
  }
  return lines;
}
