import type { ResolvedConfig } from "../application/config/resolver.js";
import type { Logger } from "../ports/logger.js";
import type { Telemetry } from "../ports/telemetry.js";
import type { McpLoginOverrides } from "./commands/mcp-login.js";
import type { UpdateCommandOverrides } from "./commands/update.js";
import type { CliConfigurationOptions } from "./configuration.js";
import type { CliSignalSource } from "./interrupt-coordinator.js";
import type { ProviderRuntimeOverrides } from "./provider-runtime.js";

export interface CliIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  /** Used by interactive surfaces; defaults to the process stdin. */
  stdin?: NodeJS.ReadStream;
}

export interface CliRunOptions {
  readonly signals?: CliSignalSource;
  readonly shutdownTimeoutMs?: number;
  readonly configuration?: CliConfigurationOptions;
  /** Resolved once per invocation, never re-read during a Turn. */
  readonly resolvedConfig?: ResolvedConfig;
  readonly allowModelNetwork?: boolean;
  /** Internal composition seam for offline loopback tests, not a CLI endpoint option. */
  readonly providerRuntime?: ProviderRuntimeOverrides;
  /** Set by the invocation wrapper; a caller may inject one for in-process tests. */
  readonly logger?: Logger;
  /** Opt-in OTLP telemetry; absent unless the endpoint environment variable is set. */
  readonly telemetry?: Telemetry;
  /** Per-invocation acknowledgement of the process-crash durability tier. */
  readonly durabilityAcceptance?: boolean;
  /** Per-invocation acknowledgement that file metadata may change. */
  readonly metadataLossAcceptance?: boolean;
  /** Per-invocation consent to auto-approve every tool call without confirmation. */
  readonly dangerouslyBypassApprovals?: boolean;
  /** Explicit MCP server configuration; never read from project configuration. */
  readonly mcpConfigPath?: string;
  /** Per-invocation consent for MCP servers reached over the network. */
  readonly allowMcpNetwork?: boolean;
  /** Consent for outbound web search/fetch (CLI flag or user config allowWebSearch; project config cannot grant it). */
  readonly allowWebSearch?: boolean;
  /** Internal composition seam for offline tests of `mcp login` (timeout, browser launcher). */
  readonly mcpLogin?: McpLoginOverrides;
  /** Internal composition seam for offline tests of `update` (registry fetch, npm runner). */
  readonly update?: UpdateCommandOverrides;
  /** Set by the invocation wrapper for MCP client identity. */
  readonly version?: string;
  /** SQLite projection is rebuildable; disabling it keeps the journal-only path. */
  readonly projection?: {
    readonly enabled?: boolean;
    readonly workerUrl?: URL;
  };
}
