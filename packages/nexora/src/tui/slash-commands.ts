/**
 * Slash-command candidates for the composer.
 *
 * Everything here is pure so the TUI only has to wire keys to it. The command
 * table is the single place that names the commands; adding one here makes it
 * show up in the candidate list and complete like the others.
 */
import type { CommandCatalog, CommandLayer } from "../application/commands/catalog.js";
import { displayWidth, truncateToColumns } from "./status.js";

export interface SlashCommand {
  /** What the user types, including the leading slash. */
  readonly name: string;
  /** One-line help shown next to the candidate. */
  readonly description: string;
  /** True when the command takes an argument, so completion leaves a trailing space. */
  readonly takesArgument: boolean;
  /** Where a custom command came from; absent for the commands the surface owns. */
  readonly source?: CommandLayer;
  /** Shown after the name; never set for a generator placeholder. */
  readonly argumentHint?: string;
}

/** Rows shown at once; the rest scroll. A long list must not push the composer off screen. */
export const maxSlashRows = 8;

const sourceTags: Readonly<Record<CommandLayer, string>> = Object.freeze({
  user: "[user]",
  // The directory belongs to Codex, so that is the name a person recognises.
  compat: "[codex]",
  project: "[project]",
});

export function slashSourceTag(source: CommandLayer): string {
  return sourceTags[source];
}

/**
 * The first word of slash-prefixed composer text, and what follows it.
 *
 * Dispatch is by this exact word, never by prefix: `/modelfoo` is not `/model`,
 * and `/attached` is not `/attach`. Null when the text does not start with `/`.
 */
export function parseSlashInput(text: string): { readonly name: string; readonly rest: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(trimmed);
  return match === null ? null : { name: match[1]!, rest: match[2] ?? "" };
}

/**
 * `/usr/bin/x` and `/tmp/a.log` are paths, not commands: a second slash in the
 * first word keeps the text an ordinary prompt instead of an unknown command.
 */
export function looksLikePath(name: string): boolean {
  return name.indexOf("/", 1) !== -1;
}

/** Commands the surface handles itself; custom commands can never take these names. */
export const builtinSlashNames: readonly string[] = Object.freeze(["/model", "/provider", "/attach", "/image", "/detach", "/paste-image", "/help", "/mcp", "/skill", "/commands", "/rule", "/scroll-speed", "/permissions", "/update"]);

export const slashCommands: readonly SlashCommand[] = Object.freeze([
  { name: "/model", description: "switch the model for the next Turn", takesArgument: true },
  { name: "/attach", description: "attach an image: /attach <path>", takesArgument: true },
  { name: "/image", description: "attach an image: /image <path>", takesArgument: true },
  { name: "/detach", description: "clear attached images", takesArgument: false },
  { name: "/paste-image", description: "attach an image from the clipboard", takesArgument: false },
  { name: "/help", description: "list commands and where they come from", takesArgument: false },
  { name: "/mcp", description: "list MCP servers, or /mcp login <name> to authorize", takesArgument: true },
  { name: "/skill", description: "insert a skill by name", takesArgument: false },
  { name: "/commands", description: "pick a custom command to insert", takesArgument: false },
  { name: "/rule", description: "list rules from ~/.nexora/rules", takesArgument: false },
  { name: "/scroll-speed", description: "set wheel scroll rows per notch: /scroll-speed <n>", takesArgument: true },
  { name: "/permissions", description: "switch the approval layer (ask / bypass)", takesArgument: false },
  { name: "/update", description: "check for and install the latest version", takesArgument: false },
]);

/** A custom command as a candidate; the catalog already left out names a built-in owns. */
export function customSlashCommands(catalog: CommandCatalog): readonly SlashCommand[] {
  return catalog.commands.map((command) => ({
    name: `/${command.name}`,
    description: command.description,
    takesArgument: command.argumentHint !== undefined || command.usesPlaceholders,
    source: command.layer,
    ...(command.argumentHint === undefined ? {} : { argumentHint: command.argumentHint }),
  }));
}

/** Built-ins first, then custom commands in catalog (name) order. */
export function buildSlashTable(catalog: CommandCatalog): readonly SlashCommand[] {
  return [...slashCommands, ...customSlashCommands(catalog)];
}

const sourceRank: Readonly<Record<CommandLayer, number>> = Object.freeze({ user: 0, compat: 1, project: 2 });

/**
 * Candidates for the current composer text. Only a bare command word qualifies:
 * once the user has typed a space they are writing an argument, so the list
 * closes. Matching is a case-insensitive prefix match on the command name.
 *
 * Order: an exact match first (so Enter on a fully typed name runs that command
 * even when a longer one shares its prefix), then built-ins in table order,
 * then custom commands by source and name.
 */
export function slashSuggestions(
  composer: string,
  commands: readonly SlashCommand[] = slashCommands,
): readonly SlashCommand[] {
  if (!composer.startsWith("/") || /\s/u.test(composer)) return [];
  const prefix = composer.toLowerCase();
  return commands
    .map((command, index) => ({ command, index }))
    .filter(({ command }) => command.name.startsWith(prefix))
    .sort((left, right) => {
      const exact = Number(right.command.name === prefix) - Number(left.command.name === prefix);
      if (exact !== 0) return exact;
      const leftRank = left.command.source === undefined ? -1 : sourceRank[left.command.source];
      const rightRank = right.command.source === undefined ? -1 : sourceRank[right.command.source];
      if (leftRank !== rightRank) return leftRank - rightRank;
      if (left.command.source === undefined) return left.index - right.index;
      return left.command.name < right.command.name ? -1 : left.command.name > right.command.name ? 1 : left.index - right.index;
    })
    .map(({ command }) => command);
}

/** The rows `[start, end)` that fit the viewport, keeping `selected` inside it. */
export function slashViewport(count: number, selected: number, max: number = maxSlashRows): { readonly start: number; readonly end: number } {
  if (count <= max) return { start: 0, end: count };
  const start = Math.min(Math.max(0, selected - Math.floor(max / 2)), count - max);
  return { start, end: start + max };
}

/** Composer text after accepting a candidate; commands with arguments await one. */
export function completeSlashCommand(command: SlashCommand): string {
  return command.takesArgument ? `${command.name} ` : command.name;
}

/** Moves the highlight by `delta`, wrapping at both ends. */
export function moveSlashIndex(index: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return (((index + delta) % count) + count) % count;
}

function padToWidth(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

/**
 * One display row per visible candidate. The highlighted row starts with `>` so
 * it is recognisable without colour. When any candidate has a source, a tag
 * column sits before the description, so truncation (from the right) cuts the
 * description and never the tag. Truncation is by display width, so CJK text
 * and narrow terminals never push a row past `columns`.
 */
export function formatSlashRows(
  suggestions: readonly SlashCommand[],
  selected: number,
  columns: number,
): readonly string[] {
  const { start, end } = slashViewport(suggestions.length, selected);
  const visible = suggestions.slice(start, end);
  const labels = visible.map((command) => (command.argumentHint === undefined ? command.name : `${command.name} ${command.argumentHint}`));
  const labelWidth = Math.max(0, ...labels.map(displayWidth));
  const tags = visible.map((command) => (command.source === undefined ? "" : slashSourceTag(command.source)));
  const tagWidth = Math.max(0, ...tags.map(displayWidth));
  return visible.map((command, offset) =>
    truncateToColumns(
      `${start + offset === selected ? ">" : " "} ${padToWidth(labels[offset]!, labelWidth)}  `
        + `${tagWidth === 0 ? "" : `${padToWidth(tags[offset]!, tagWidth)}  `}${command.description}`,
      columns,
    ),
  );
}

/** Position line under a scrolled list; null when everything fits. */
export function formatSlashFooter(count: number, selected: number, columns: number): string | null {
  if (count <= maxSlashRows) return null;
  const { start, end } = slashViewport(count, selected);
  return truncateToColumns(`  ${start + 1}-${end} of ${count} · ↑/↓ for more`, columns);
}
