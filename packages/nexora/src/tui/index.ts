import type { AgentClient } from "../application/client/agent-client.js";
import type { CommandRuntime } from "../application/commands/invoke.js";
import type { BypassApprovalSwitch } from "../application/tools/bypass-approval-switch.js";
import type { ThreadId } from "../domain/model.js";
import type { Logger } from "../ports/logger.js";
import type { TuiApprovalController } from "./approval-controller.js";
import type { ThreadCatalog } from "./catalog.js";
import { TuiSession, type TuiMcpLoginOutcome, type TuiModelOption, type TuiRuleSummary, type TuiSkillSummary } from "./session.js";
import type { TuiMcpServerSummary } from "./mcp-panel.js";
import type { TuiStatusItem } from "../application/config/schema.js";

export interface RunTuiOptions {
  readonly client: AgentClient;
  readonly projection: boolean;
  readonly approval?: TuiApprovalController;
  /** Resume picker data source. */
  readonly catalog?: ThreadCatalog;
  /** Opens another Thread when the picker confirms a different one. */
  readonly openThread?: (threadId: ThreadId) => Promise<AgentClient>;
  /** Ordered footer items from configuration. */
  readonly statusLine?: readonly TuiStatusItem[];
  /** Enter the terminal's alternate screen buffer; absent means on (Codex `alternate_screen`). */
  readonly alternateScreen?: boolean;
  /** Models reachable through `/model`, with the one the client opened with. */
  readonly models?: {
    readonly current: { readonly provider: string; readonly id: string };
    readonly options: readonly TuiModelOption[];
  };
  /** Persists a confirmed `/model` switch to the user configuration. */
  readonly persistModel?: (selection: { provider: string; id: string }) => { ok: true } | { ok: false; code: string };
  /** Startup image paths (`--image`, repeatable) attached before the first turn. */
  readonly initialImagePaths?: readonly string[];
  /** Custom commands (ADR-0049); absent means only the built-in commands. */
  readonly commands?: CommandRuntime;
  /** Whether `~/.codex/prompts` is read, reported by `/help`. */
  readonly codexPrompts?: boolean;
  /** Snapshot of the MCP servers opened for this invocation, for `/mcp`. */
  readonly mcpServers?: readonly TuiMcpServerSummary[];
  /** Runs the OAuth login for one server, for `/mcp login <name>`. */
  readonly loginMcp?: (server: string, onUrl: (url: string) => void) => Promise<TuiMcpLoginOutcome>;
  /** User skills snapshot for `/skill`; absent means none were discovered. */
  readonly skills?: readonly TuiSkillSummary[];
  /** User rules snapshot for `/rule`; absent means none were discovered. */
  readonly rules?: readonly TuiRuleSummary[];
  /** Wheel scroll rows per notch; seeds the session value `/scroll-speed` adjusts. */
  readonly scrollSpeed?: number;
  /** Receives that a command ran, its source and size; never its name, arguments or text. */
  readonly logger?: Logger;
  /** Startup card content; absent keeps the one-line header. */
  readonly welcome?: import("./app.js").TuiWelcome;
  readonly stdin?: NodeJS.ReadStream;
  readonly stdout?: NodeJS.WriteStream;
  readonly stderr?: NodeJS.WriteStream;
  /** Startup ownership remains active until Ink has installed input handling. */
  readonly startupSignal?: AbortSignal;
  readonly onReady?: () => void;
  /** Runtime approval bypass switch; absent means Shift+Tab is unavailable. */
  readonly bypass?: BypassApprovalSwitch;
  /** JSON file backing input history; absent keeps history in memory only. */
  readonly inputHistoryPath?: string;
  /** Running CLI version used by the startup update check and `/update`. */
  readonly currentVersion?: string;
  /** State directory for the update check cache; absent skips caching. */
  readonly stateDir?: string;
  /** Whether startup checks for a newer version; defaults to true. */
  readonly updateCheck?: boolean;
  /** Environment checked for update-disable flags; defaults to process.env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Test seam: replaces the npm registry update check. */
  readonly updateChecker?: (options: import("../application/update/update-service.js").UpdateCheckOptions) => Promise<import("../application/update/update-service.js").UpdateCheckResult>;
  /** Test seam: replaces the update install run. */
  readonly updateRunner?: (options: import("../application/update/update-service.js").RunUpdateOptions) => Promise<import("../application/update/update-service.js").RunUpdateResult>;
}

/**
 * Renders the TUI over an already-open AgentClient.
 *
 * Ink and React are loaded dynamically so the published CLI keeps an empty
 * dependency set; when the optional runtime is missing the command fails
 * closed with an actionable message instead of a module-resolution stack.
 */
export async function runTui(options: RunTuiOptions): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  if (!stdin.isTTY || !stdout.isTTY) {
    stderr.write("tui_requires_tty: run 'nexora exec --jsonl' for non-interactive use\n");
    return 2;
  }

  if (options.startupSignal?.aborted) return 130;
  let app: typeof import("./app.js");
  try {
    app = await import("./app.js");
  } catch (error) {
    if (!isModuleResolutionFailure(error)) throw error;
    stderr.write("tui_runtime_missing: the interactive surface requires the optional 'ink' and 'react' packages\n");
    return 1;
  }

  if (options.startupSignal?.aborted) return 130;
  const session = new TuiSession(options.client, {
    projection: options.projection,
    ...(options.approval ? { approval: options.approval } : {}),
    ...(options.catalog ? { catalog: options.catalog } : {}),
    ...(options.openThread ? { openThread: options.openThread } : {}),
    ...(options.models ? { models: options.models } : {}),
    ...(options.persistModel ? { persistModel: options.persistModel } : {}),
    ...(options.initialImagePaths ? { initialImagePaths: options.initialImagePaths } : {}),
    ...(options.commands ? { commands: options.commands } : {}),
    ...(options.codexPrompts === undefined ? {} : { codexPrompts: options.codexPrompts }),
    ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
    ...(options.loginMcp ? { loginMcp: options.loginMcp } : {}),
    ...(options.skills === undefined ? {} : { skills: options.skills }),
    ...(options.rules === undefined ? {} : { rules: options.rules }),
    ...(options.scrollSpeed === undefined ? {} : { scrollSpeed: options.scrollSpeed }),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.bypass ? { bypass: options.bypass } : {}),
    ...(options.inputHistoryPath === undefined ? {} : { inputHistoryPath: options.inputHistoryPath }),
    ...(options.currentVersion === undefined ? {} : { currentVersion: options.currentVersion }),
    ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
    ...(options.updateCheck === undefined ? {} : { updateCheck: options.updateCheck }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.updateChecker ? { updateChecker: options.updateChecker } : {}),
    ...(options.updateRunner ? { updateRunner: options.updateRunner } : {}),
  });
  // Start the version check without awaiting it: the first frame renders now
  // and the notice appears when the background result arrives.
  void session.checkForUpdate();
  try {
    return await app.renderTui({ session, stdin, stdout, stderr,
      ...(options.startupSignal ? { startupSignal: options.startupSignal } : {}),
      ...(options.onReady ? { onReady: options.onReady } : {}),
      ...(options.statusLine ? { statusLine: options.statusLine } : {}),
      ...(options.alternateScreen === undefined ? {} : { alternateScreen: options.alternateScreen }),
      ...(options.welcome ? { welcome: options.welcome } : {}),
    });
  } finally {
    await session.close();
  }
}

function isModuleResolutionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}
