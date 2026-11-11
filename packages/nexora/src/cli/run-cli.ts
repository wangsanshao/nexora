import { homedir } from "node:os";

import { createFileLogger, defaultLogDirectory, parseLogLevel } from "../adapters/logging/ndjson-file-logger.js";
import { createOtlpExporter } from "../adapters/telemetry/otlp-http-exporter.js";
import type { ResolvedConfig } from "../application/config/resolver.js";
import { createTelemetryRuntime } from "../application/observability/telemetry-runtime.js";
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
import { HELP_TEXT } from "./help.js";
import type { CliIo, CliRunOptions } from "./types.js";

export type { CliIo, CliRunOptions } from "./types.js";

/**
 * One invocation, one bounded log sink. Logging is opt-in through
 * `NEXORA_LOG_LEVEL`; project configuration cannot enable or redirect it, and a
 * sink failure only disables logging.
 */
export async function runCli(args: readonly string[], io: CliIo, version: string, options: CliRunOptions = {}): Promise<number> {
  const startedAt = Date.now();
  const environment = options.configuration?.environment ?? process.env;
  const sink = createFileLogger({
    directory: defaultLogDirectory(options.configuration?.homeDirectory ?? homedir()),
    invocationId: `inv-${process.pid}-${Date.now().toString(36)}`,
    level: parseLogLevel(environment.NEXORA_LOG_LEVEL),
  });
  const logger = sink.logger;
  const mode = args[0] ?? "help";
  logger.debug("invocation.started", { mode });
  const telemetry = createInvocationTelemetry(environment, version);
  try {
    const code = await runCliInner(args, io, version, { ...options, logger, version, ...(telemetry ? { telemetry } : {}) });
    logger.debug("invocation.completed", { mode, code, durationMs: Date.now() - startedAt });
    const diagnostics = sink.diagnostics();
    if (diagnostics.droppedForCap > 0) {
      logger.warn("log.cap_reached", { mode, droppedCount: diagnostics.droppedForCap });
    }
    return code;
  } catch (error) {
    logger.error("invocation.failed", { mode, durationMs: Date.now() - startedAt }, error);
    throw error;
  } finally {
    if (telemetry !== null) {
      // Bounded: a slow or dead collector must not hold the CLI open.
      await Promise.race([telemetry.flush().catch(() => undefined), delay(1_500)]);
    }
    sink.close();
  }
}

/** OTLP export is opt-in and never inferred from project configuration. */
function createInvocationTelemetry(environment: Readonly<Record<string, string | undefined>>, version: string): ReturnType<typeof createTelemetryRuntime> | null {
  const endpoint = environment.NEXORA_OTEL_EXPORTER_OTLP_ENDPOINT;
  if (endpoint === undefined || endpoint.length === 0) return null;
  const serviceName = environment.NEXORA_OTEL_SERVICE_NAME;
  return createTelemetryRuntime({
    exporter: createOtlpExporter({ endpoint, version, ...(serviceName === undefined || serviceName.length === 0 ? {} : { serviceName }) }),
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function runCliInner(args: readonly string[], io: CliIo, version: string, options: CliRunOptions = {}): Promise<number> {
  if (args.length > 256 || args.reduce((bytes, arg) => bytes + Buffer.byteLength(arg, "utf8"), 0) > 64 * 1024) {
    io.stderr.write("CLI arguments exceed the configured limit\n");
    return 2;
  }
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    io.stdout.write(HELP_TEXT);
    return 0;
  }
  if (args.includes("--version") || args.includes("-v")) {
    io.stdout.write(`${version}\n`);
    return 0;
  }
  if (args[0] === "tui" || args[0] === "app-server" || args[0] === "exec") {
    try {
      const mode = args[0];
      const configuration = readCliConfiguration(args.slice(1), mode, options.configuration);
      requireRunnableConfiguration(configuration, mode);
      args = [mode, ...configuration.args];
      options = {
        ...options,
        resolvedConfig: configuration,
        // A caller-provided override (an embedding host or a test) wins; the
        // layered configuration (CLI flag or user config consent) fills the gap.
        allowModelNetwork: options.allowModelNetwork === true || configuration.allowModelNetwork,
        durabilityAcceptance: configuration.durabilityAcceptance,
        metadataLossAcceptance: configuration.metadataLossAcceptance,
        ...(configuration.mcpConfigPath ? { mcpConfigPath: configuration.mcpConfigPath } : {}),
        allowMcpNetwork: options.allowMcpNetwork === true || configuration.allowMcpNetwork,
      };
    } catch (error) {
      io.stderr.write(`${configFailureMessage(error)}\n`);
      return 2;
    }
  }
  if (args[0] === "thread" || args[0] === "gc") {
    try {
      const configuration = readCliConfiguration(args.slice(1), "config", options.configuration);
      if (!args.includes("--state-dir")) args = [...args, "--state-dir", configuration.config.stateDir];
      options = { ...options, resolvedConfig: configuration };
    } catch (error) {
      io.stderr.write(`${configFailureMessage(error)}\n`);
      return 2;
    }
  }
  if (args[0] === "thread") {
    return runThreadCommand(args.slice(1), io, options);
  }
  if (args[0] === "gc") {
    return runGcCommand(args.slice(1), io, options);
  }
  if (args[0] === "tui") {
    return runTuiCommand(args.slice(1), io, options);
  }
  if (args[0] === "app-server") {
    return runAppServerCommand(args.slice(1), io, options);
  }
  if (args[0] === "doctor") {
    return runDoctorCommand(args.slice(1), io, {
      ...(options.configuration?.homeDirectory ? { homeDirectory: options.configuration.homeDirectory } : {}),
      ...(options.configuration?.environment ? { environment: options.configuration.environment } : {}),
      version,
    });
  }
  if (args[0] === "config") {
    return runConfigCommand(args.slice(1), io, process.cwd(), options.configuration);
  }
  if (args[0] === "protocol") {
    return runProtocolCommand(args.slice(1), io);
  }
  if (args[0] === "mcp") {
    return runMcpCommand(args.slice(1), io);
  }
  if (args[0] === "auth") {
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
    return runAuthCommand(
      args.slice(1),
      io,
      options.configuration?.environment,
      authProviders(resolved),
    );
  }
  if (args[0] !== "exec") {
    io.stderr.write("Unknown argument. Run 'nexora --help' for usage.\n");
    return 2;
  }
  return runExecCommand(args, io, options);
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
