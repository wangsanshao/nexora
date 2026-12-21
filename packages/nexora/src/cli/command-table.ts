import type { ResolvedConfig } from "../application/config/resolver.js";
import { runAppServerCommand } from "./commands/app-server.js";
import { runAuthCommand } from "./commands/auth.js";
import { runCommandsCommand } from "./commands/commands.js";
import { runConfigCommand } from "./commands/config.js";
import { runDoctorCommand } from "./commands/doctor.js";
import { runExecCommand } from "./commands/exec.js";
import { runGcCommand } from "./commands/gc.js";
import { runMcpCommand } from "./commands/mcp.js";
import { runProtocolCommand } from "./commands/protocol.js";
import { runThreadCommand } from "./commands/thread.js";
import { runTuiCommand } from "./commands/tui.js";
import { runUpdateCommand } from "./commands/update.js";
import { configFailureMessage, readCliConfiguration, requireRunnableConfiguration } from "./configuration.js";
import type { CliIo, CliRunOptions } from "./types.js";

/**
 * How a command's configuration is prepared before it runs.
 *
 * - `surface`: a runnable surface (tui, app-server, exec). The layered
 *   configuration is resolved and must be runnable, the command receives only
 *   the arguments the configuration layer did not consume, and the per
 *   invocation consents (network, durability, MCP) are folded into the options.
 * - `stateful`: a storage command (thread, gc). Configuration only supplies the
 *   default `--state-dir`; the arguments are passed through untouched.
 * - `none`: the command reads whatever configuration it needs itself.
 */
export type CommandConfig =
  | { readonly phase: "surface"; readonly mode: "tui" | "app-server" | "exec" }
  | { readonly phase: "stateful" }
  | { readonly phase: "none" };

export interface CommandInvocation {
  /** Arguments after the command name, after configuration preparation. */
  readonly args: readonly string[];
  readonly io: CliIo;
  readonly options: CliRunOptions;
  readonly version: string;
}

/** One row of the `Commands:` section: a label, then what it does. */
export interface CommandHelpEntry {
  readonly label: string;
  readonly text: string;
}

export interface CommandHelp {
  /** Invocation forms for the `Usage:` section, without the leading `nexora `. */
  readonly usage: readonly string[];
  /** Rows for the `Commands:` section; every label starts with the command name. */
  readonly entries: readonly CommandHelpEntry[];
}

export interface CliCommand {
  readonly name: string;
  readonly config: CommandConfig;
  readonly help: CommandHelp;
  /**
   * Configuration override flags (see `configOverrideFlags`) this command parses
   * with its own meaning, so the table must not reject them for it.
   */
  readonly ownFlags?: readonly string[];
  run(invocation: CommandInvocation): Promise<number>;
}

/**
 * Flags that override configuration for one invocation. Only `surface` commands
 * resolve a configuration, so only they accept them; any other command rejects
 * them with a usage error instead of passing them on to its own parser.
 */
const configOverrideFlags: readonly string[] = Object.freeze(["-c", "--config", "--sandbox", "--ask-for-approval", "--profile"]);

/** Providers an `auth status` report covers: configured ones, else the default. */
function authProviders(config: ResolvedConfig | undefined): Array<{ provider: string; env?: string }> {
  const registry = config?.config.providers;
  if (registry === undefined) return [];
  return Object.entries(registry).map(([provider, entry]) => ({
    provider,
    ...(entry.credential?.env === undefined ? {} : { env: entry.credential.env }),
  }));
}

/**
 * The registered commands, in the order `--help` lists them. A command is one
 * row: how its configuration is prepared, how it runs, and how it is described.
 * `--help` is rendered from these rows (see help.ts), so there is no second
 * list to keep in step.
 */
export const commands: readonly CliCommand[] = Object.freeze([
  {
    name: "exec",
    config: { phase: "surface", mode: "exec" },
    help: {
      usage: [
        "exec [-c <key=value>] [--sandbox <mode>] [--ask-for-approval <policy>] [--profile <name>] [--dangerously-bypass-approvals] ...",
        "exec --fake <prompt>",
        "exec --provider openai --model <id> --allow-model-network [--workspace <path>] <task>",
        "exec --provider openai --model <id> --allow-model-network --image <path> [--image <path>] [<task>]",
        "exec [--workspace <path>] [--cwd <path>] [--state-dir <path>] <path>",
        "exec --allow-apply-patch --scripted-tool-call <json> [--workspace <path>] [--cwd <path>] [--state-dir <path>]",
        "exec --allow-node-exec <task>",
      ],
      entries: [
        { label: "exec --jsonl", text: "Stream stable-candidate jsonl/v1 lines before the final result line" },
        { label: "exec --fake", text: "Run the side-effect-free fake exec preview" },
        { label: "exec", text: "Run scripted read-only workspace exec preview (not a live model)" },
      ],
    },
    run: ({ args, io, options }) => runExecCommand(args, io, options),
  },
  {
    name: "tui",
    config: { phase: "surface", mode: "tui" },
    help: {
      usage: [
        "tui [-c <key=value>] [--sandbox <mode>] [--ask-for-approval <policy>] [--profile <name>] [--dangerously-bypass-approvals] ...",
        "tui --provider openai --model <id> --allow-model-network [--workspace <path>]",
        "tui --provider openai --model <id> --allow-model-network --image <path> [--image <path>] [--workspace <path>]",
        "tui [--workspace <path>] [--cwd <path>] [--state-dir <path>] [--thread <id>] [--image <path>]",
      ],
      entries: [
        { label: "tui", text: "Start the interactive surface (requires a TTY; scripted echo model)" },
        { label: "tui --image <path>", text: "Attach bounded PNG/JPEG/WebP images at startup (repeatable; image-capable model)" },
      ],
    },
    run: ({ args, io, options }) => runTuiCommand(args, io, options),
  },
  {
    name: "app-server",
    config: { phase: "surface", mode: "app-server" },
    help: {
      usage: [
        "app-server [-c <key=value>] [--sandbox <mode>] [--ask-for-approval <policy>] [--profile <name>] [--dangerously-bypass-approvals] ...",
        "app-server --provider openai --model <id> --allow-model-network [--workspace <path>]",
        "app-server [--workspace <path>] [--cwd <path>] [--state-dir <path>] [--thread <id>]",
      ],
      entries: [{ label: "app-server", text: "Serve the experimental JSON-RPC/NDJSON app-server over stdio" }],
    },
    run: ({ args, io, options }) => runAppServerCommand(args, io, options),
  },
  {
    name: "doctor",
    config: { phase: "none" },
    help: {
      usage: [],
      entries: [{ label: "doctor", text: "Check node, state directory, projection and TUI runtime [--state-dir <path>]" }],
    },
    run: ({ args, io, options, version }) => runDoctorCommand(args, io, {
      ...(options.configuration?.homeDirectory ? { homeDirectory: options.configuration.homeDirectory } : {}),
      ...(options.configuration?.environment ? { environment: options.configuration.environment } : {}),
      ...(options.mcpConfigPath ? { mcpConfigPath: options.mcpConfigPath } : {}),
      version,
    }),
  },
  {
    name: "config",
    config: { phase: "none" },
    help: {
      usage: [],
      entries: [
        { label: "config [read]", text: "Print layered configuration, origins and project trust [--workspace <path>] [--state-dir <path>]" },
        { label: "config schema", text: "Print the strict JSONC configuration schema" },
        { label: "config trust", text: "Trust the inspected project config --workspace <path> --hash <sha256>" },
        { label: "config revoke", text: "Revoke project config trust --workspace <path>" },
      ],
    },
    run: ({ args, io, options }) => runConfigCommand(args, io, process.cwd(), options.configuration),
  },
  {
    name: "protocol",
    config: { phase: "none" },
    help: {
      usage: [],
      entries: [{ label: "protocol schema [jsonl|all]", text: "Print the frozen public protocol schema" }],
    },
    run: ({ args, io }) => runProtocolCommand(args, io),
  },
  {
    name: "mcp",
    config: { phase: "none" },
    // `mcp status|login|logout --config <path>` names an MCP document, not a configuration override.
    ownFlags: ["--config"],
    help: {
      usage: [],
      entries: [
        { label: "mcp status --config <path>", text: "Inspect configured MCP servers without starting them" },
        { label: "mcp add", text: "Record a server in ~/.nexora/config.jsonc: <name> <url> or <name> --command <cmd> [args...] (auto-detects OAuth)" },
        { label: "mcp login", text: "Authorize an OAuth MCP server <server> --allow-mcp-network [--config <path>] [--no-open] [--callback-port <n>]" },
        { label: "mcp logout", text: "Clear the saved OAuth credentials of <server> [--config <path>] (local only; nothing is revoked)" },
      ],
    },
    run: ({ args, io, options, version }) => runMcpCommand(args, io, {
      version,
      ...(options.configuration === undefined ? {} : { configuration: options.configuration }),
      ...(options.signals === undefined ? {} : { signals: options.signals }),
      ...(options.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: options.shutdownTimeoutMs }),
      ...(options.mcpLogin === undefined ? {} : { overrides: options.mcpLogin }),
    }),
  },
  {
    name: "commands",
    config: { phase: "none" },
    help: {
      usage: [],
      entries: [
        { label: "commands list", text: "List custom commands (~/.nexora/commands, ~/.codex/prompts) with source and skipped files" },
        { label: "commands show <name>", text: "Print one custom command's template, hidden characters escaped; runs nothing" },
      ],
    },
    run: ({ args, io, options }) => runCommandsCommand(args, io, options),
  },
  {
    name: "auth",
    config: { phase: "none" },
    help: {
      usage: [],
      entries: [{ label: "auth status", text: "Report local credential status, never the value or remote validity" }],
    },
    run: ({ args, io, options }) => {
      // `auth` is a read-only probe, so a broken configuration must not hide the
      // credential status: fall back to the default provider list instead.
      let resolved = options.resolvedConfig;
      if (resolved === undefined) {
        try {
          resolved = readCliConfiguration([], "config", options.configuration);
        } catch {
          resolved = undefined;
        }
      }
      return runAuthCommand(args, io, options.configuration?.environment, authProviders(resolved));
    },
  },
  {
    name: "thread",
    config: { phase: "stateful" },
    help: {
      usage: [],
      entries: [
        { label: "thread list", text: "List projected Threads [--state-dir <path>] [--limit <n>]" },
        { label: "thread search", text: "Search projected Thread text and tool names <query> [--state-dir <path>] [--limit <n>]" },
        { label: "thread show", text: "Show one projected Thread summary <threadId> [--state-dir <path>]" },
        { label: "thread resume", text: "Reopen a persisted Thread, recover uncertain work and report its state <threadId> [--state-dir <path>]" },
        { label: "thread archive", text: "Mark a persisted Thread archived so it only accepts reads <threadId> [--state-dir <path>]" },
        { label: "thread delete", text: "Permanently remove a Thread, its artifacts and projection <threadId> [--state-dir <path>] --yes" },
        { label: "thread export", text: "Export one Thread snapshot <threadId> --out <path> [--include-artifacts] [--state-dir <path>]" },
        { label: "thread repair", text: "List residual lock candidates, or break one dead owner's lock <threadId> [--list] [--state-dir <path>]" },
      ],
    },
    run: ({ args, io, options }) => runThreadCommand(args, io, options),
  },
  {
    name: "gc",
    config: { phase: "stateful" },
    help: {
      usage: [],
      entries: [{ label: "gc", text: "Run the bounded retention sweep [--dry-run] [--state-dir <path>]" }],
    },
    run: ({ args, io, options }) => runGcCommand(args, io, options),
  },
  {
    name: "update",
    config: { phase: "stateful" },
    help: {
      usage: ["update [--check] [--state-dir <path>]"],
      entries: [
        { label: "update", text: "Check npm for a newer version and install it globally; restart nexora afterwards [--state-dir <path>]" },
        { label: "update --check", text: "Only report whether an update is available, with current/latest version, tag and install command" },
      ],
    },
    run: ({ args, io, options, version }) => runUpdateCommand(args, io, options, version),
  },
]);

// A Map, not an object: `nexora constructor` must be an unknown command rather
// than resolve to a member of Object.prototype.
const byName: ReadonlyMap<string, CliCommand> = (() => {
  const map = new Map<string, CliCommand>();
  for (const command of commands) {
    if (map.has(command.name)) throw new Error(`duplicate CLI command: ${command.name}`);
    map.set(command.name, command);
  }
  return map;
})();

export function findCommand(name: string | undefined): CliCommand | undefined {
  return name === undefined ? undefined : byName.get(name);
}

export type PreparedCommand =
  | { readonly ok: true; readonly args: readonly string[]; readonly options: CliRunOptions }
  | { readonly ok: false; readonly exitCode: number };

/** Resolves the configuration a command declared it needs; failures exit 2. */
export function prepareCommand(
  command: CliCommand,
  args: readonly string[],
  io: CliIo,
  options: CliRunOptions,
): PreparedCommand {
  const config = command.config;
  if (config.phase !== "surface") {
    const flag = args.find((arg) => configOverrideFlags.includes(arg) && !command.ownFlags?.includes(arg));
    if (flag !== undefined) {
      const surfaces = commands.filter((entry) => entry.config.phase === "surface").map((entry) => entry.name);
      io.stderr.write(`${flag} is not supported by 'nexora ${command.name}'; it applies to ${surfaces.join(", ")}\n`);
      return { ok: false, exitCode: 2 };
    }
  }
  if (config.phase === "none") return { ok: true, args, options };
  try {
    if (config.phase === "surface") {
      const configuration = readCliConfiguration(args, config.mode, options.configuration);
      requireRunnableConfiguration(configuration, config.mode);
      return {
        ok: true,
        args: configuration.args,
        options: {
          ...options,
          resolvedConfig: configuration,
          // A caller-provided override (an embedding host or a test) wins; the
          // layered configuration (CLI flag or user config consent) fills the gap.
          allowModelNetwork: options.allowModelNetwork === true || configuration.allowModelNetwork,
          durabilityAcceptance: configuration.durabilityAcceptance,
          metadataLossAcceptance: configuration.metadataLossAcceptance,
          // Strictly CLI-flag driven: never inheritable from a caller or config,
          // and never persisted. A caller override is intentionally ignored.
          dangerouslyBypassApprovals: configuration.dangerouslyBypassApprovals,
          ...(configuration.mcpConfigPath ? { mcpConfigPath: configuration.mcpConfigPath } : {}),
          allowMcpNetwork: options.allowMcpNetwork === true || configuration.allowMcpNetwork,
          // Layered consent: CLI flag or user config (allowWebSearch), never
          // inherited from a caller override; a project config cannot grant it.
          allowWebSearch: configuration.allowWebSearch,
        },
      };
    }
    const configuration = readCliConfiguration(args, "config", options.configuration);
    return {
      ok: true,
      args: args.includes("--state-dir") ? args : [...args, "--state-dir", configuration.config.stateDir],
      options: { ...options, resolvedConfig: configuration },
    };
  } catch (error) {
    io.stderr.write(`${configFailureMessage(error)}\n`);
    return { ok: false, exitCode: 2 };
  }
}
