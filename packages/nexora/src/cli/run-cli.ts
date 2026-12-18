import { homedir } from "node:os";

import { createFileLogger, defaultLogDirectory, parseLogLevel } from "../adapters/logging/ndjson-file-logger.js";
import { createOtlpExporter } from "../adapters/telemetry/otlp-http-exporter.js";
import { createTelemetryRuntime } from "../application/observability/telemetry-runtime.js";
import { findCommand, prepareCommand } from "./command-table.js";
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
  const mode = args[0] ?? "tui";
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
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(HELP_TEXT);
    return 0;
  }
  if (args.includes("--version") || args.includes("-v")) {
    io.stdout.write(`${version}\n`);
    return 0;
  }
  // Running `nexora` with no arguments starts the interactive TUI (Codex /
  // Claude Code convention). Routing through the command table keeps the TUI's
  // own non-TTY fallback (`tui_requires_tty`) for CI/pipes and reuses config
  // resolution, so `nexora` and `nexora tui` behave identically.
  const command = findCommand(args.length === 0 ? "tui" : args[0]);
  if (command === undefined) {
    io.stderr.write("Unknown argument. Run 'nexora --help' for usage.\n");
    return 2;
  }
  const prepared = prepareCommand(command, args.slice(1), io, options);
  if (!prepared.ok) return prepared.exitCode;
  return command.run({ args: prepared.args, io, options: prepared.options, version });
}
