import { homedir } from "node:os";

import { createFileCommandRuntime } from "../../adapters/commands/file-command-runtime.js";
import type { CommandCandidate, CommandDiagnostic } from "../../application/commands/catalog.js";
import { escapeInvisibleText } from "../../application/commands/text.js";
import { builtinSlashNames } from "../../tui/slash-commands.js";
import { configFailureMessage, readCliConfiguration } from "../configuration.js";
import type { CliRunOptions } from "../types.js";
import { writeReport, type CommandIo } from "./shared.js";

/**
 * Read-only views of the custom commands (ADR-0049).
 *
 * `list` reports what exists and why anything was skipped or hidden, never a
 * file's text. `show <name>` prints one command's template, with hidden and
 * direction-changing characters written as visible `\u{...}` escapes so the
 * reader sees what the model would receive. Neither runs a command, neither
 * writes anything, and neither prints a path.
 */
export async function runCommandsCommand(args: readonly string[], io: CommandIo, options: CliRunOptions): Promise<number> {
  const sub = args[0];
  if (sub !== "list" && sub !== "show") {
    io.stderr.write("commands_unknown_command\n");
    return 2;
  }
  // `--workspace` only chooses which project configuration is checked for policy
  // violations; no command is ever read from a workspace.
  const rest: string[] = [];
  let workspace: string | undefined;
  const tail = args.slice(1);
  for (let index = 0; index < tail.length; index += 1) {
    const arg = tail[index]!;
    if (arg === "--workspace") {
      const value = tail[++index];
      if (value === undefined || value.length === 0 || value.includes("\0") || workspace !== undefined) {
        io.stderr.write(`commands_${sub}_invalid_arguments\n`);
        return 2;
      }
      workspace = value;
    } else {
      rest.push(arg);
    }
  }
  if (sub === "list" && rest.length !== 0) {
    io.stderr.write("commands_list_invalid_arguments\n");
    return 2;
  }
  if (sub === "show") {
    if (rest.length === 0) {
      io.stderr.write("commands_show_requires_name\n");
      return 2;
    }
    if (rest.length !== 1 || rest[0]!.includes("\0") || rest[0]!.startsWith("--")) {
      io.stderr.write("commands_show_invalid_arguments\n");
      return 2;
    }
  }

  let codexPrompts: boolean;
  try {
    // Only the user layer can set this; a project that tries is refused here as everywhere.
    const configuration = readCliConfiguration(workspace === undefined ? [] : ["--workspace", workspace], "config", options.configuration);
    codexPrompts = configuration.config.commands?.codexPrompts !== false;
  } catch (error) {
    io.stderr.write(`${configFailureMessage(error)}\n`);
    return 2;
  }

  const runtime = createFileCommandRuntime({
    homeDirectory: options.configuration?.homeDirectory ?? homedir(),
    codexPrompts,
    builtinNames: builtinSlashNames.map((name) => name.slice(1)),
  });
  const catalog = runtime.catalog();

  if (sub === "list") {
    writeReport(io, {
      type: "commands_list",
      codexPrompts,
      truncated: catalog.truncated,
      commands: catalog.commands.map(summarize),
      shadowed: catalog.shadowed.map((entry) => ({ name: entry.name, source: entry.layer, shadowedBy: entry.shadowedBy })),
      diagnostics: catalog.diagnostics.map(describeDiagnostic),
    });
    return 0;
  }

  const name = rest[0]!;
  const read = runtime.read(name);
  if (read === null) {
    io.stderr.write("command_not_found\n");
    return 1;
  }
  writeReport(io, {
    type: "command",
    name,
    source: read.layer,
    description: read.parsed.description,
    ...(read.parsed.argumentHint === undefined ? {} : { argumentHint: read.parsed.argumentHint }),
    sizeBytes: read.sourceBytes,
    usesPlaceholders: read.parsed.usesPlaceholders,
    ignoredKeys: read.parsed.ignoredKeys,
    warnings: read.parsed.warnings,
    text: escapeInvisibleText(read.parsed.body),
  });
  return 0;
}

function summarize(command: CommandCandidate): Record<string, unknown> {
  return {
    name: command.name,
    source: command.layer,
    description: command.description,
    ...(command.argumentHint === undefined ? {} : { argumentHint: command.argumentHint }),
    sizeBytes: command.sourceBytes,
    usesPlaceholders: command.usesPlaceholders,
    ignoredKeys: command.ignoredKeys,
  };
}

function describeDiagnostic(entry: CommandDiagnostic): Record<string, unknown> {
  return {
    code: entry.code,
    source: entry.layer,
    ...(entry.name === undefined ? {} : { name: entry.name }),
    ...(entry.shadowedBy === undefined ? {} : { shadowedBy: entry.shadowedBy }),
  };
}
