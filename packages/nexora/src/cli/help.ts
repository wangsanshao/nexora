export const HELP_TEXT = `Nexora Code

Usage:
  nexora [options]
  nexora exec --fake <prompt>
  nexora exec --provider openai --model <id> --allow-model-network [--workspace <path>] <task>
  nexora exec --provider openai --model <id> --allow-model-network --image <path> [--image <path>] [<task>]
  nexora tui --provider openai --model <id> --allow-model-network [--workspace <path>]
  nexora app-server --provider openai --model <id> --allow-model-network [--workspace <path>]
  nexora exec [--workspace <path>] [--cwd <path>] [--state-dir <path>] <path>
  nexora exec --allow-apply-patch --scripted-tool-call <json> [--workspace <path>] [--cwd <path>] [--state-dir <path>]
  nexora tui [--workspace <path>] [--cwd <path>] [--state-dir <path>] [--thread <id>]
  nexora app-server [--workspace <path>] [--cwd <path>] [--state-dir <path>] [--thread <id>]

Options:
  -h, --help      Show help
  -v, --version   Show version
  --provider <scripted|openai>  Select the provider (default scripted)
  --model <name>  Select an explicit model ID for the chosen provider
  --allow-model-network  Permit model data transfer and billing (or persist allowModelNetwork: true in the user config)
  --temperature <n>  Override sampling temperature
  --max-output-tokens <n>  Override the model output token limit
  --retry-attempts <n>  Override the bounded model request attempt budget
  --context-window-tokens <n>  Override the context window budget
  --image <path>  Attach a bounded PNG/JPEG/WebP file to this Turn (repeatable, OpenAI only)
  --allow-apply-patch  Register the apply_patch tool (requires --accept-process-crash-durability)
  --accept-process-crash-durability  Acknowledge that only process crashes are covered, not OS crashes or power loss
  --accept-metadata-loss  Acknowledge that file ACL/xattr/timestamps may change when applying a patch
  --allow-mcp-network  Permit MCP servers reached over HTTP(S) (or persist network_access: true in the user config)

Config:
  The user config (~/.nexora/config.jsonc) may persist invocation consent
  (allowModelNetwork, allowMcpNetwork / network_access) and the Codex-named
  policy aliases (sandbox_mode for permissionProfile, approval_policy for
  approvalMode). A project config never grants network consent.

Commands:
  exec --jsonl    Stream stable-candidate jsonl/v1 lines before the final result line
  exec --fake     Run the side-effect-free fake exec preview
  exec            Run scripted read-only workspace exec preview (not a live model)
  tui             Start the interactive surface (requires a TTY; scripted echo model)
  app-server      Serve the experimental JSON-RPC/NDJSON app-server over stdio
  doctor          Check node, state directory, projection and TUI runtime [--state-dir <path>]
  config [read]   Print layered configuration, origins and project trust [--workspace <path>] [--state-dir <path>]
  config schema   Print the strict JSONC configuration schema
  protocol schema [jsonl|all]  Print the frozen public protocol schema
  mcp status --config <path>  Inspect configured MCP servers without starting them
  config trust    Trust the inspected project config --workspace <path> --hash <sha256>
  config revoke   Revoke project config trust --workspace <path>
  auth status     Report local credential status, never the value or remote validity
  thread list     List projected Threads [--state-dir <path>] [--limit <n>]
  thread search   Search projected Thread text and tool names <query> [--state-dir <path>] [--limit <n>]
  thread show     Show one projected Thread summary <threadId> [--state-dir <path>]
  thread resume   Reopen a persisted Thread, recover uncertain work and report its state <threadId> [--state-dir <path>]
  thread archive  Mark a persisted Thread archived so it only accepts reads <threadId> [--state-dir <path>]
  thread delete   Permanently remove a Thread, its artifacts and projection <threadId> [--state-dir <path>] --yes
  thread export   Export one Thread snapshot <threadId> --out <path> [--include-artifacts] [--state-dir <path>]
  gc              Run the bounded retention sweep [--dry-run] [--state-dir <path>]
  --allow-apply-patch with --scripted-tool-call previews apply_patch and fails closed without verified durability

Exit codes (candidate until 1.0):
  0    success
  1    runtime failure (tool, projection or storage)
  2    usage or validation error
  130  interrupted by Ctrl+C

File policy is not an OS sandbox. Host process execution is not exposed.
Persistent state requires private permissions; Windows requires verified ACL enforcement.
Ctrl+C interrupts the current Turn; a second Ctrl+C requests resource shutdown.
`;
