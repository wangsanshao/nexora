import type { ResolvedConfig } from "../application/config/resolver.js";
import { runAppServerCommand } from "./commands/app-server.js";
import { runAuthCommand } from "./commands/auth.js";
import { runConfigCommand } from "./commands/config.js";
import { runDoctorCommand } from "./commands/doctor.js";
import { runExecCommand } from "./commands/exec.js";
import { runGcCommand } from "./commands/gc.js";
import { runMcpCommand } from "./commands/mcp.js";
import { runProtocolCommand } from "./commands/protocol.js";
import { runThreadCommand } from "./commands/thread.js";
import { runTuiCommand } from "./commands/tui.js";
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

export interface CliCommand {
  readonly name: string;
  readonly config: CommandConfig;
  run(invocation: CommandInvocation): Promise<number>;
}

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
 * The registered commands. Adding one means adding a row here and a line to the
 * `Commands:` section of `help.ts`; `command-table.test.ts` fails if the two
 * disagree.
 */
export const commands: readonly CliCommand[] = Object.freeze([
  { name: "exec", config: { phase: "surface", mode: "exec" }, run: ({ args, io, options }) => runExecCommand(args, io, options) },
  { name: "tui", config: { phase: "surface", mode: "tui" }, run: ({ args, io, options }) => runTuiCommand(args, io, options) },
  { name: "app-server", config: { phase: "surface", mode: "app-server" }, run: ({ args, io, options }) => runAppServerCommand(args, io, options) },
  { name: "thread", config: { phase: "stateful" }, run: ({ args, io, options }) => runThreadCommand(args, io, options) },
  { name: "gc", config: { phase: "stateful" }, run: ({ args, io, options }) => runGcCommand(args, io, options) },
  {
    name: "doctor",
    config: { phase: "none" },
    run: ({ args, io, options, version }) => runDoctorCommand(args, io, {
      ...(options.configuration?.homeDirectory ? { homeDirectory: options.configuration.homeDirectory } : {}),
      ...(options.configuration?.environment ? { environment: options.configuration.environment } : {}),
      version,
    }),
  },
  { name: "config", config: { phase: "none" }, run: ({ args, io, options }) => runConfigCommand(args, io, process.cwd(), options.configuration) },
  { name: "protocol", config: { phase: "none" }, run: ({ args, io }) => runProtocolCommand(args, io) },
  { name: "mcp", config: { phase: "none" }, run: ({ args, io }) => runMcpCommand(args, io) },
  {
    name: "auth",
    config: { phase: "none" },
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
          ...(configuration.mcpConfigPath ? { mcpConfigPath: configuration.mcpConfigPath } : {}),
          allowMcpNetwork: options.allowMcpNetwork === true || configuration.allowMcpNetwork,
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
