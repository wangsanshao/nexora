import { commands, type CliCommand, type CommandHelpEntry } from "./command-table.js";

/** Label column of the `Commands:` section; a longer label is followed by two spaces. */
const labelWidth = 14;

const optionsSection = `Options:
  -h, --help      Show help
  -v, --version   Show version
  --provider <scripted|openai>  Select the provider (default scripted)
  --model <name>  Select an explicit model ID for the chosen provider
  --allow-model-network  Permit model data transfer and billing (or persist allowModelNetwork: true in the user config)
  -c, --config <key=value>  Override one config.toml key (exec, tui, app-server; repeatable; dotted keys; TOML value, else string)
  --sandbox <read-only|workspace-write|danger-full-access>  Same as sandbox_mode in the config (exec, tui, app-server)
  --ask-for-approval <untrusted|on-request|on-failure>  Same as approval_policy in the config (exec, tui, app-server)
  --profile <name>                                      Select a [profiles.<name>] entry (same as -c profile=<name>; exec, tui, app-server)
  --temperature <n>  Override sampling temperature
  --max-output-tokens <n>  Override the model output token limit
  --retry-attempts <n>  Override the bounded model request attempt budget
  --context-window-tokens <n>  Override the context window budget
  --image <path>  Attach a bounded PNG/JPEG/WebP file to this Turn or TUI startup (repeatable; exec: OpenAI provider; TUI: image-capable model)
  --allow-apply-patch  Register the apply_patch tool (requires --accept-process-crash-durability)
  --dangerously-bypass-approvals  DANGEROUS: auto-approve every tool call with no confirmation, no sandbox isolation, possibly irreversible side effects. Codex equivalent: --dangerously-bypass-approvals-and-sandbox (also accepted as an alias). Never persisted; does not register apply_patch by itself
  --allow-node-exec  Register the structured node_exec tool (shell:false argv, bounded output/timeout; requires dangerous-host-access and per-call approval)
  --accept-process-crash-durability  Acknowledge the durability tier detected for the state directory (process-crash, or os-crash covering power loss) before write tools run
  --accept-metadata-loss  Acknowledge that file ACL/xattr/timestamps may change when applying a patch
  --allow-mcp-network  Permit MCP servers reached over HTTP(S) (or persist network_access: true in the user config)
  --allow-web-search  Permit outbound web search: active APIs (deepseek legacy, or provider config webSearch: { mode: "active", backend: "kimi" | "glm" | "stepfun" }; exposes web_search, plus web_fetch when backend supports it); hosted server-side web_search (tokenlink/minimax via webSearch: { mode: "hosted" }; exposes no local tools, no web_fetch); or persist allowWebSearch: true in the user config`;

const configSection = `Config:
  The user config (~/.nexora/config.jsonc or config.toml) may persist invocation consent
  (allowModelNetwork, allowMcpNetwork / network_access, allowWebSearch) and the Codex-named
  policy aliases (sandbox_mode for permissionProfile, approval_policy for
  approvalMode). A project config never grants network or web search consent.
  Command line overrides (-c key=value with the config.toml keys and value
  syntax, and flags such as --model or --sandbox) rank above the environment.
  Two of them that disagree about one setting are an error. -c cannot set consent (use the dedicated
  flags). --allow-apply-patch implies workspace-write and conflicts with a
  different --sandbox. --allow-node-exec implies dangerous-host-access and
  conflicts with a --sandbox below that tier; combining both flags keeps the
  higher dangerous-host-access tier. Codex values nexora lacks
  (--ask-for-approval never) fail with CONFIG_UNSUPPORTED_KEY.
  --dangerously-bypass-approvals is an invocation-only consent, never persisted and never settable by a project
  config; it forces the policy to dangerous-host-access and auto-approves every
  tool call but does not register apply_patch (that still needs --allow-apply-patch
  and --accept-process-crash-durability). It is not an OS sandbox.`;



/** A note about flag combinations, not a command, so it follows the generated rows. */
const commandsNote = "  --allow-apply-patch with --scripted-tool-call previews apply_patch and fails closed without verified durability\n  --allow-node-exec gates registration only; execution still needs dangerous-host-access plus on-risk approval (see --ask-for-approval)";

const closingSections = `Exit codes (candidate until 1.0):
  0    success
  1    runtime failure (tool, projection or storage)
  2    usage or validation error
  130  interrupted by Ctrl+C

File policy is not an OS sandbox. Host process execution is opt-in
(--allow-node-exec) and never exposed by default; it runs a structured
shell:false argv with bounded output/timeout and process-tree teardown, but
there is no OS isolation, so every call still requires human approval.
Persistent state requires private permissions; Windows requires verified ACL enforcement.
Ctrl+C interrupts the current Turn; a second Ctrl+C requests resource shutdown.
`;

export function formatCommandEntry(entry: CommandHelpEntry): string {
  return `  ${entry.label.padEnd(labelWidth)}  ${entry.text}`;
}

/**
 * Renders `--help` from the command rows. `Usage:` and `Commands:` come from
 * `commands`; the other sections are not about one command and stay as text.
 */
export function renderHelp(source: readonly CliCommand[]): string {
  const usage = [
    "  nexora [options]",
    "  nexora                Start the interactive TUI (no arguments = 'nexora tui')",
    ...source.flatMap((command) => command.help.usage.map((form) => `  nexora ${form}`)),
  ];
  const rows = source.flatMap((command) => command.help.entries.map(formatCommandEntry));
  return [
    "Nexora Code",
    `Usage:\n${usage.join("\n")}`,
    optionsSection,
    configSection,
    `Commands:\n${[...rows, commandsNote].join("\n")}`,
    closingSections,
  ].join("\n\n");
}

export const HELP_TEXT = renderHelp(commands);
