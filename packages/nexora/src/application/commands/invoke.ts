import { findCommand, type CommandCatalog, type CommandLayer } from "./catalog.js";
import { expandCommand, type ExpandErrorCode, type ExpandedCommand } from "./expand.js";
import { validateCommandName } from "./name.js";
import type { ParsedCommandFile } from "./parse.js";

/**
 * Turning composer text into a message.
 *
 * This is the whole path from `/name args` to the text a Turn receives, and it
 * has no outputs besides that text: no configuration, no policy input, no file
 * or process access (the body is supplied by the caller). The result is an
 * ordinary user message (docs/adr/ADR-0049-custom-commands.md, invariant 4).
 */

export interface CommandInvocation {
  /** Name without the slash, as typed. */
  readonly name: string;
  /** Everything after the name, untouched. */
  readonly argumentText: string;
}

/** `/name rest...` -> name and rest; null when the text is not a slash command. */
export function parseCommandInvocation(text: string): CommandInvocation | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = /^\/(\S*)(?:\s+([\s\S]*))?$/u.exec(trimmed);
  if (match === null) return null;
  return { name: match[1] ?? "", argumentText: match[2] ?? "" };
}

export type InvokeFailureCode = ExpandErrorCode | "command_not_found" | "command_unavailable";

export type InvokeResult =
  | {
      readonly ok: true;
      readonly name: string;
      readonly layer: CommandLayer;
      readonly expanded: ExpandedCommand;
    }
  | { readonly ok: false; readonly code: InvokeFailureCode };

/**
 * Supplies the template at the moment of use. Returning null means the file can
 * no longer be read as it was scanned (removed, replaced, unsafe now), which is
 * reported as `command_unavailable` rather than expanding stale text.
 */
export type CommandBodyLoader = (command: { readonly layer: CommandLayer; readonly name: string }) => ParsedCommandFile | null;

export function invokeCommand(catalog: CommandCatalog, text: string, load: CommandBodyLoader): InvokeResult {
  const invocation = parseCommandInvocation(text);
  if (invocation === null || !validateCommandName(invocation.name).ok) return { ok: false, code: "command_not_found" };
  const command = findCommand(catalog, invocation.name);
  if (command === undefined) return { ok: false, code: "command_not_found" };
  const parsed = load({ layer: command.layer, name: command.name });
  if (parsed === null) return { ok: false, code: "command_unavailable" };
  const expanded = expandCommand(parsed.body, invocation.argumentText);
  if (!expanded.ok) return { ok: false, code: expanded.code };
  const { ok: _ok, ...result } = expanded;
  return { ok: true, name: command.name, layer: command.layer, expanded: result };
}

/** What a surface needs from the command system; the file system lives behind it. */
export interface CommandRuntime {
  /** The catalog as of the last scan. */
  catalog(): CommandCatalog;
  /** Rescans (rate-limited by the implementation) and returns the catalog. */
  refresh(): CommandCatalog;
  invoke(text: string): InvokeResult;
  /** Re-reads one command for read-only display; null when it can not be read. */
  read(name: string): { readonly layer: CommandLayer; readonly parsed: ParsedCommandFile; readonly sourceBytes: number } | null;
}
