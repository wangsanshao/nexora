import { homedir } from "node:os";
import path from "node:path";

import { ImageFileError, readImageFiles } from "../../adapters/images/node-image-file-reader.js";
import { persistUserModelSelection } from "../../adapters/config/model-persist.js";
import type { McpToolSource } from "../../adapters/mcp/stdio-mcp-tool-source.js";
import { createFileCommandRuntime } from "../../adapters/commands/file-command-runtime.js";
import { discoverSkills } from "../../adapters/context/skill-directory.js";
import { readUserRuleDirectory } from "../../adapters/context/user-rule-directory.js";
import { KeychainCredentialSource } from "../../adapters/credentials/keychain-credential-source.js";
import { SafeCredentialProvider } from "../../adapters/credentials/safe-credential-provider.js";
import { copyImageInputs } from "../../application/agent/image-input.js";
import { AgentClient } from "../../application/client/agent-client.js";
import type { ResolvedConfig } from "../../application/config/resolver.js";
import { builtinProviders, providerKindCapabilities } from "../../application/model/provider-registry.js";
import { threadId, type ThreadId } from "../../domain/model.js";
import { BypassApprovalSwitch } from "../../application/tools/bypass-approval-switch.js";
import { ModelProviderError } from "../../ports/model-provider.js";
import { InProcessApprovalController } from "../../tui/approval-controller.js";
import { shortenHome } from "../../tui/banner.js";
import { builtinSlashNames } from "../../tui/slash-commands.js";
import { runTui } from "../../tui/index.js";
import type { TuiMcpServerSummary } from "../../tui/mcp-panel.js";
import type { TuiModelOption, TuiMcpLoginOutcome } from "../../tui/session.js";
import { parseScrollSpeed } from "../../tui/session.js";
import { CliInterruptCoordinator } from "../interrupt-coordinator.js";
import { openInvocationMcp } from "../mcp-invocation.js";
import { formatCliError } from "../output.js";
import { runMcpLogin } from "./mcp-login.js";
import type { CommandIo } from "./shared.js";
import { createCliThreadCatalog, parseSurfaceArgs, surfaceOptions } from "../surface.js";
import type { CliIo, CliRunOptions } from "../types.js";

/**
 * Whether `/model` should let the operator pick a provider. Only definitely
 * missing credentials mark a row unavailable: the keychain is reported through
 * status() without reading the item, and an unprobed source is not a "no".
 */
function tuiCredentialStatus(options: CliRunOptions): (provider: string) => boolean {
  const environment = options.configuration?.environment ?? process.env;
  const envNames: Record<string, string> = {};
  for (const [provider, entry] of Object.entries(options.resolvedConfig?.config.providers ?? {})) {
    if (entry.credential?.env !== undefined) envNames[provider] = entry.credential.env;
  }
  const source = new SafeCredentialProvider({
    env: environment,
    envNames,
    fallback: new KeychainCredentialSource({ env: environment }),
  });
  return (provider) => {
    if (provider === "scripted") return true;
    const status = source.status(provider).status;
    return status !== "missing" && status !== "invalid";
  };
}

/**
 * Seeds the TUI wheel scroll speed from the environment. `NEXORA_SCROLL_SPEED`
 * wins over `CLAUDE_CODE_SCROLL_SPEED` (the Claude Code-compatible name) when
 * both are set; either must parse as an in-bounds integer, and an invalid value
 * is ignored so startup never fails over a bad env var. Returns undefined so
 * the session keeps its default.
 */
function readScrollSpeedEnv(environment: Readonly<Record<string, string | undefined>>): number | undefined {
  for (const name of ["NEXORA_SCROLL_SPEED", "CLAUDE_CODE_SCROLL_SPEED"]) {
    const value = environment[name];
    if (value === undefined || value.trim() === "") continue;
    const parsed = parseScrollSpeed(value);
    if (parsed !== null) return parsed;
  }
  return undefined;
}

/**
 * Flattens the configured providers into the rows `/model` shows. A provider
 * without a declared model list still contributes its selected model, so the
 * picker can always show what is running.
 */
function buildTuiModels(
  config: ResolvedConfig | undefined,
  isAvailable: (provider: string) => boolean,
): {
  readonly current: { readonly provider: string; readonly id: string };
  readonly options: readonly TuiModelOption[];
} | null {
  if (config === undefined) return null;
  const effective = config.config;
  const registry = effective.providers ?? builtinProviders;
  const current = effective.model ?? { provider: effective.provider, id: effective.modelName };
  const options: TuiModelOption[] = [];
  for (const [provider, entry] of Object.entries(registry)) {
    const capabilities = providerKindCapabilities[entry.kind];
    const notes = [
      ...(capabilities.imageInput ? [] : ["no images"]),
      ...(capabilities.structuredOutput ? [] : ["no schema"]),
    ];
    const ids = entry.models.length > 0
      ? entry.models.map((model) => model.id)
      : provider === current.provider ? [current.id] : [];
    for (const id of ids) {
      options.push({
        provider,
        id,
        kind: entry.kind,
        available: isAvailable(provider),
        note: notes.length === 0 ? null : notes.join(", "),
      });
    }
  }
  if (!options.some((option) => option.provider === current.provider && option.id === current.id)) {
    options.unshift({
      provider: current.provider,
      id: current.id,
      kind: registry[current.provider]?.kind ?? "openai-responses",
      available: isAvailable(current.provider),
      note: null,
    });
  }
  return { current, options };
}

/**
 * Validates caller-named startup images under the same bounds and structure
 * checks the TUI attachment path uses. Returns a fixed error code, or null.
 */
function validateStartupImages(paths: readonly string[], cwd: string): string | null {
  try {
    copyImageInputs(readImageFiles(paths, { cwd }));
    return null;
  } catch (error) {
    if (error instanceof ImageFileError) return error.code;
    if (error instanceof ModelProviderError) {
      const code = "code" in error.failure ? error.failure.code : null;
      if (typeof code === "string" && /^image_[a-z_]{1,64}$|^invalid_image_input$|^unsupported_image_format$/.test(code)) {
        return code;
      }
    }
    throw error;
  }
}

export async function runTuiCommand(args: readonly string[], io: CliIo, options: CliRunOptions): Promise<number> {
  const parsed = parseSurfaceArgs(args, "tui", options.resolvedConfig?.config.stateDir);
  if ("ok" in parsed) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const stdin = io.stdin ?? process.stdin;
  if (!stdin.isTTY) {
    io.stderr.write("tui_requires_tty: run 'nexora exec --jsonl' for non-interactive use\n");
    return 2;
  }
  const imageCwd = path.resolve(parsed.workspaceRoot, parsed.cwd);
  const initialImagePaths = parsed.imagePaths.map((image) => path.resolve(imageCwd, image));
  if (parsed.imagePaths.length > 0) {
    const failure = validateStartupImages(parsed.imagePaths, imageCwd);
    if (failure !== null) {
      io.stderr.write(`${failure}\n`);
      return 2;
    }
  }
  const thread = parsed.thread ?? threadId(`thread-tui-${process.pid}-${Date.now()}`);
  let projectionAvailable = options.projection?.enabled !== false;
  let client: AgentClient | null = null;
  let mcp: McpToolSource | null = null;
  const approvals = new InProcessApprovalController();
  const startup = new CliInterruptCoordinator(options.signals, io.stderr, options.shutdownTimeoutMs);
  try {
    const opened = await openInvocationMcp(options, io);
    if ("code" in opened) return opened.exitCode;
    mcp = opened.source;
    // Shift+Tab toggles the approval layer at runtime; it starts in the state
    // `--dangerously-bypass-approvals` requested (on) or interactive (off).
    const bypassSwitch = new BypassApprovalSwitch(approvals.resolver, {
      initial: options.dangerouslyBypassApprovals === true,
    });
    const sharedOptions = await surfaceOptions(parsed, approvals, options, "cli-tui", () => {
      projectionAvailable = false;
    }, startup.signal, mcp?.tools ?? [], bypassSwitch);
    startup.throwIfInterrupted();
    const openThread = (threadId: ThreadId): Promise<AgentClient> => AgentClient.open({ ...sharedOptions, threadId });
    client = await AgentClient.open({ ...sharedOptions, threadId: thread, signal: startup.signal });
    startup.throwIfInterrupted();
    if (initialImagePaths.length > 0 && !client.modelCapabilities.imageInput) {
      io.stderr.write("--image requires an image-capable provider (--provider openai)\n");
      return 2;
    }
    const credentialStatus = tuiCredentialStatus(options);
    const models = buildTuiModels(options.resolvedConfig, (provider) => credentialStatus(provider));
    const mcpServers: readonly TuiMcpServerSummary[] = (mcp?.servers ?? []).map((server) => ({
      name: server.name,
      status: server.status,
      ...(server.errorCode === undefined ? {} : { errorCode: server.errorCode }),
      toolCount: server.toolCount,
      readOnly: server.readOnly,
      authStatus: server.authStatus,
    }));
    // User and Codex-prompt commands only; a repository contributes none (ADR-0049).
    // The Codex directory is read unless the user layer turned it off.
    const codexPrompts = options.resolvedConfig?.config.commands?.codexPrompts !== false;
    const homeDirectory = options.configuration?.homeDirectory ?? homedir();
    const commands = createFileCommandRuntime({
      homeDirectory,
      codexPrompts,
      builtinNames: builtinSlashNames.map((name) => name.slice(1)),
    });
    // One snapshot each for `/skill` and `/rule`: names and descriptions only,
    // never rule or skill bodies (ADR-0051/0052 keep bodies behind an explicit mention).
    const skills = discoverSkills(homeDirectory).skills.map((skill) => ({ name: skill.name, description: skill.description }));
    const rules = readUserRuleDirectory(homeDirectory).entries.map((entry) => ({ name: entry.name }));
    // `/mcp login <name>` reuses the CLI login flow. Its output is captured so the
    // TUI frame is never garbled: the authorization URL is surfaced through `onUrl`
    // and the terminal failure code comes from the last stderr line. Consent is
    // inherited from the surface, not bypassed: without `--allow-mcp-network` the
    // login still fails with `mcp_network_not_allowed`.
    const loginMcp = async (server: string, onUrl: (url: string) => void): Promise<TuiMcpLoginOutcome> => {
      let stderr = "";
      const loginIo: CommandIo = {
        stdout: { write: () => undefined },
        stderr: {
          write(text: string) {
            stderr += text;
            const match = /(https?:\/\/\S+)/u.exec(text);
            if (match !== null) onUrl(match[1]!);
          },
        },
      };
      const args = [
        server,
        ...(options.mcpConfigPath === undefined ? [] : ["--config", options.mcpConfigPath]),
        ...(options.allowMcpNetwork === true ? ["--allow-mcp-network"] : []),
      ];
      const code = await runMcpLogin(args, loginIo, {
        version: options.version ?? "0.0.0",
        ...(options.configuration === undefined ? {} : { configuration: options.configuration }),
        ...(options.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: options.shutdownTimeoutMs }),
        ...(options.mcpLogin === undefined ? {} : { overrides: options.mcpLogin }),
      });
      if (code === 0) return { ok: true };
      const lines = stderr.trim().split("\n").filter((line) => line.length > 0);
      return { ok: false, code: lines.at(-1) ?? "mcp_login_failed" };
    };
    const environment = options.configuration?.environment ?? process.env;
    const scrollSpeed = readScrollSpeedEnv(environment);
    return await runTui({
      commands,
      codexPrompts,
      mcpServers,
      loginMcp,
      skills,
      rules,
      ...(scrollSpeed === undefined ? {} : { scrollSpeed }),
      inputHistoryPath: path.join(parsed.stateRoot, "tui-input-history.json"),
      currentVersion: options.version ?? "0.0.0",
      stateDir: parsed.stateRoot,
      ...(initialImagePaths.length === 0 ? {} : { initialImagePaths }),
      updateCheck: options.resolvedConfig?.config.tui?.updateCheck !== false,
      env: environment,
      ...(options.logger ? { logger: options.logger } : {}),
      startupSignal: startup.signal,
      onReady: () => startup.dispose(),
      client,
      projection: projectionAvailable,
      approval: approvals,
      bypass: bypassSwitch,
      catalog: createCliThreadCatalog(parsed.stateRoot, io, options),
      openThread,
      ...(models === null ? {} : { models }),
      persistModel: (selection) => persistUserModelSelection(selection, { homeDirectory }),
      welcome: {
        version: options.version ?? "0.0.0",
        directory: shortenHome(parsed.workspaceRoot, options.configuration?.homeDirectory ?? homedir()),
        provider: models?.current.provider ?? options.resolvedConfig?.config.provider ?? "scripted",
        networkModel: options.resolvedConfig?.config.provider === "openai",
      },
      ...(options.resolvedConfig?.config.tui?.statusLine === undefined
        ? {}
        : { statusLine: options.resolvedConfig.config.tui.statusLine }),
      ...(options.resolvedConfig?.config.tui?.alternateScreen === undefined
        ? {}
        : { alternateScreen: options.resolvedConfig.config.tui.alternateScreen }),
      stdin,
    });
  } catch (error) {
    if (startup.interrupted) return 130;
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  } finally {
    startup.dispose();
    approvals.close();
    await client?.close().catch(() => undefined);
    await mcp?.close().catch(() => undefined);
  }
}
