/**
 * Slash-command candidates for the composer.
 *
 * Everything here is pure so the TUI only has to wire keys to it. The command
 * table is the single place that names the commands; adding one here makes it
 * show up in the candidate list and complete like the others.
 */
import { truncateToColumns } from "./status.js";

export interface SlashCommand {
  /** What the user types, including the leading slash. */
  readonly name: string;
  /** One-line help shown next to the candidate. */
  readonly description: string;
  /** True when the command takes an argument, so completion leaves a trailing space. */
  readonly takesArgument: boolean;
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
export const builtinSlashNames: readonly string[] = Object.freeze(["/model", "/provider", "/attach", "/detach"]);

export const slashCommands: readonly SlashCommand[] = Object.freeze([
  { name: "/model", description: "switch the model for the next Turn", takesArgument: true },
  { name: "/attach", description: "attach an image: /attach <path>", takesArgument: true },
  { name: "/detach", description: "clear attached images", takesArgument: false },
]);

/**
 * Candidates for the current composer text. Only a bare command word qualifies:
 * once the user has typed a space they are writing an argument, so the list
 * closes. Matching is a case-insensitive prefix match on the command name.
 */
export function slashSuggestions(
  composer: string,
  commands: readonly SlashCommand[] = slashCommands,
): readonly SlashCommand[] {
  if (!composer.startsWith("/") || /\s/u.test(composer)) return [];
  const prefix = composer.toLowerCase();
  return commands.filter((command) => command.name.startsWith(prefix));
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

/**
 * One display row per candidate. The highlighted row starts with `>` so it is
 * recognisable without colour; truncation is by display width, so CJK text and
 * narrow terminals never push a row past `columns`.
 */
export function formatSlashRows(
  suggestions: readonly SlashCommand[],
  selected: number,
  columns: number,
): readonly string[] {
  const nameWidth = Math.max(0, ...suggestions.map((command) => command.name.length));
  return suggestions.map((command, index) =>
    truncateToColumns(
      `${index === selected ? ">" : " "} ${command.name.padEnd(nameWidth)}  ${command.description}`,
      columns,
    ),
  );
}
