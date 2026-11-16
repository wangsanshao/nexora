import { trustProjectConfig, revokeProjectConfig } from "../../adapters/config/trust-store.js";
import { configSchema } from "../../application/config/schema.js";
import { currentConfigSchemaVersion } from "../../application/config/migrations.js";
import { summarizeMcpServers } from "../../application/tools/mcp-config.js";
import { summarizeProviderRegistry } from "../../application/model/provider-registry.js";
import { readCliConfiguration, configFailureMessage, type CliConfigurationOptions } from "../configuration.js";
import { writeReport, type CommandIo } from "./shared.js";

/** Reads never persist trust; only a hash-confirmed trust command changes it. */
export async function runConfigCommand(args: readonly string[], io: CommandIo, cwd: string, options: CliConfigurationOptions = {}): Promise<number> {
  const command = args[0] && !args[0].startsWith("--") ? args[0] : "read";
  const arguments_ = command === args[0] ? args.slice(1) : args;
  if (command === "schema") {
    if (arguments_.length !== 0) { io.stderr.write("config_schema_invalid_arguments\n"); return 2; }
    io.stdout.write(`${JSON.stringify(configSchema)}\n`);
    return 0;
  }
  if (!["read", "trust", "revoke"].includes(command)) { io.stderr.write("config_unknown_command\n"); return 2; }
  try {
    let workspaceRoot = cwd;
    let expectedHash: string | undefined;
    const readArgs: string[] = [];
    for (let index = 0; index < arguments_.length; index += 1) {
      const arg = arguments_[index]!;
      if (arg === "--hash") {
        if (command !== "trust" || expectedHash !== undefined) throw new Error();
        expectedHash = arguments_[++index];
        if (!expectedHash || !/^[0-9a-f]{64}$/.test(expectedHash)) throw new Error();
      } else if (arg === "--workspace") {
        const value = arguments_[++index];
        if (!value || value.includes("\0")) throw new Error();
        workspaceRoot = value;
        readArgs.push(arg, value);
      } else if (command === "read") {
        readArgs.push(arg);
        if (["--state-dir", "--provider", "--model", "--temperature", "--max-output-tokens", "--retry-attempts", "--context-window-tokens"].includes(arg)) {
          const value = arguments_[++index];
          if (!value) throw new Error();
          readArgs.push(value);
        } else throw new Error();
      } else throw new Error();
    }
    if (!readArgs.includes("--workspace")) readArgs.push("--workspace", workspaceRoot);
    if (command === "revoke") {
      revokeProjectConfig({ workspaceRoot, ...(options.homeDirectory ? { homeDirectory: options.homeDirectory } : {}) });
      writeReport(io, { type: "config_trust", trust: "revoked" });
      return 0;
    }
    const configuration = readCliConfiguration(readArgs, "config", options);
    if (command === "trust") {
      if (!expectedHash) { io.stderr.write("config_trust_requires_hash\n"); return 2; }
      const identity = trustProjectConfig({ workspaceRoot, expectedHash, ...(options.homeDirectory ? { homeDirectory: options.homeDirectory } : {}) });
      writeReport(io, { type: "config_trust", trust: "trusted", project: identity });
    } else {
      const { mcp, providers, ...effective } = configuration.config;
      writeReport(io, {
        type: "config", source: "layered", schemaVersion: currentConfigSchemaVersion, ...effective,
        // Server env values, header values and command lines are credentials or
        // paths often enough that only their shape is reported.
        ...(mcp === undefined ? {} : { mcp: { servers: summarizeMcpServers(mcp.servers) } }),
        ...(providers === undefined ? {} : { providers: summarizeProviderRegistry(providers) }),
        // Consent is reported as the effective boolean, never in the config hash.
        allowModelNetwork: configuration.allowModelNetwork,
        allowMcpNetwork: configuration.allowMcpNetwork,
        workspaceRoot: configuration.workspaceRoot, configRevision: configuration.revision,
        origins: configuration.origins, project: configuration.files.projectIdentity,
        // The selected profile and who chose it; absent when none was selected.
        ...(configuration.profile === undefined ? {} : { profile: configuration.profile }),
        // Which syntax each present layer was read from ("jsonc" or "toml"); the
        // project identity's configPath already names the exact file that is trusted.
        configFormats: configuration.files.formats ?? {},
        trust: configuration.files.trust, configFileLayering: "available",
      });
    }
    return 0;
  } catch (error) {
    io.stderr.write(`${configFailureMessage(error)}\n`);
    return 2;
  }
}
