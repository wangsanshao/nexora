import type { CommandCandidate, CommandLayer } from "../commands/catalog.js";

/**
 * Custom commands (ADR-0049): the standing catalog fragment that lists each
 * discovered command by name, author-written description and `~`-abbreviated
 * file path, so the model knows which commands exist and where to read their
 * bodies on demand. Command bodies are deliberately not inlined here (reading
 * a body is a separate concern); only name, description and path are resident.
 *
 * Discovery lives in `adapters/commands/discover.ts` (`discoverCommandCatalog`),
 * which reads only the user and compat layers; this module has no I/O.
 */

/** Catalog fragment: after the skill catalog (200), before explicit skill bodies (300). */
export const COMMAND_CATALOG_FRAGMENT_KEY = "command:catalog";
export const COMMAND_CATALOG_FRAGMENT_PRIORITY = 250;

/**
 * `~`-abbreviated path to a command file, by layer (ADR-0049). The user layer
 * stores a command name as `<segments>/<leaf>.md` below `~/.nexora/commands`;
 * the compat layer is first-level only (`~/.codex/prompts/<name>.md`). The
 * tilde stands for the home directory and keeps the machine-specific absolute
 * path out of the prompt.
 */
export function commandCatalogPath(layer: CommandLayer, name: string): string {
  if (layer === "compat") return `~/.codex/prompts/${name}.md`;
  // user (and the not-yet-discovered project layer) files live under `~/.nexora/commands`.
  return `~/.nexora/commands/${name.split(":").join("/")}.md`;
}

const commandCatalogHeader = "## Commands\n";

/**
 * Composes the command catalog fragment content: one line per command in the
 * catalog's name-sorted order. A command without a frontmatter description is
 * listed with just its name and path (the derived description is omitted so the
 * catalog stays truthful to author-written text). Returns "" when there are no
 * commands, so the caller injects nothing.
 */
export function buildCommandCatalogFragment(commands: readonly CommandCandidate[]): string {
  if (commands.length === 0) return "";
  let content = commandCatalogHeader;
  for (const command of commands) {
    const path = commandCatalogPath(command.layer, command.name);
    content += command.descriptionFromFrontmatter
      ? `- ${command.name}: ${command.description} (file: ${path})\n`
      : `- ${command.name} (file: ${path})\n`;
  }
  return content;
}
