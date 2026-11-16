/**
 * Closed vocabulary of Codex `config.toml` keys that nexora recognises but
 * cannot honour (docs/CODEX_CONFIG_ALIGNMENT.md, Codex main @ e5839cbc).
 *
 * A recognised key fails with `CONFIG_UNSUPPORTED_KEY` instead of the generic
 * `CONFIG_INVALID`, and instead of being silently ignored. The set is also the
 * only source of key names that may appear in an error: a name outside it is
 * never reported, so an error can not echo user-controlled text.
 *
 * Pure data; no imports, so `schema.ts` can depend on it without a cycle.
 */

/** Top-level keys nexora implements, fully or as a restricted subset. */
export const codexHandledTopLevelKeys: readonly string[] = Object.freeze([
  "model",
  "model_provider",
  "model_context_window",
  "sandbox_mode",
  "approval_policy",
  "mcp_servers",
  "tui",
  "approvals_reviewer",
  "web_search",
  "profile",
  "profiles",
  // A. model parameters and B. compaction thresholds (docs/CODEX_CONFIG_ALIGNMENT.md section 3.3)
  "model_reasoning_effort",
  "model_reasoning_summary",
  "model_verbosity",
  "service_tier",
  "model_auto_compact_token_limit",
  "model_auto_compact_token_limit_scope",
  "model_post_turn_compact_threshold_percent",
]);

/** Recognised, rejected: nexora lacks the capability, or the semantics conflict. */
const unsupportedTopLevel = [
  // A. model parameters
  // (no plan mode, no /review, no per-output token budget in nexora)
  "plan_mode_reasoning_effort", "review_model", "tool_output_token_limit",
  // C. providers
  "model_providers", "openai_base_url", "oss_provider", "model_catalog_json",
  // D. instructions and project docs
  "instructions", "developer_instructions", "model_instructions_file", "compact_prompt",
  "experimental_compact_prompt_file", "include_permissions_instructions", "include_apps_instructions",
  "include_collaboration_mode_instructions", "include_environment_context", "include_environment_context_time",
  "project_doc_max_bytes", "project_doc_fallback_filenames", "project_root_markers",
  // E. permissions and process environment (`sandbox_workspace_write` also conflicts on network semantics)
  "auto_review", "default_permissions", "permissions", "sandbox_workspace_write", "allow_login_shell",
  "allow_symlinked_codex_home", "shell_environment_policy",
  // semantic conflict: Codex trusts by path, nexora by content hash (ADR-0016)
  "projects",
  // F. persistence and observability
  "history", "log_dir", "sqlite_home", "otel", "analytics", "feedback", "notify", "file_opener",
  "hide_agent_reasoning", "show_raw_agent_reasoning", "background_terminal_max_timeout", "thread_unload_delay_secs",
  // G. configuration structure and feature switches
  "features", "tools", "tool_suggest", "code_mode", "agents", "goals", "memories",
  "skills", "hooks", "plugins", "marketplaces", "apps", "windows",
  // H. MCP enhancements
  "mcp_enterprise_managed_auth", "mcp_oauth_credentials_store", "mcp_oauth_callback_port",
  "mcp_oauth_callback_url", "mcp_optional_startup_grace_ms",
  // I. legacy TUI fallback
  "disable_paste_burst",
  // not applicable: OpenAI / ChatGPT product surfaces
  "daybreak", "browser_use", "computer_use", "forced_chatgpt_workspace_id", "forced_login_method",
  "cli_auth_credentials_store", "js_repl_node_path", "js_repl_node_module_dirs", "personality",
  "chatgpt_base_url", "apps_mcp_product_sku", "responses", "responses_api_metadata", "orchestrator", "cloud",
  "audio", "experimental_realtime_ws_base_url", "experimental_realtime_webrtc_call_base_url",
  "experimental_realtime_ws_model", "realtime", "experimental_realtime_ws_backend_prompt",
  "experimental_realtime_ws_startup_context", "experimental_realtime_start_instructions",
  "experimental_thread_store_endpoint", "experimental_thread_store", "suppress_unstable_features_warning",
  "ghost_snapshot", "check_for_update_on_startup", "desktop", "notice", "experimental_use_unified_exec_tool",
];

export const codexUnsupportedTopLevelKeys: ReadonlySet<string> = new Set(unsupportedTopLevel);

/** `[tui]` keys other than the one nexora implements (`status_line`). */
const unsupportedTuiKeys = [
  "default_hosts", "notifications", "notification_method", "notification_condition", "animations",
  "screen_reader_detection_done", "effects", "rendering", "show_tooltips", "show_server_version_notice",
  "auto_recap", "disable_paste_burst", "vim_mode_default", "question_esc_back", "raw_output_mode",
  "fullscreen_transcript", "collapse_turn_details", "sidebar_width_percent", "mouse_scroll_speed",
  "copy_on_select", "copy_on_select_clear_selection", "right_click_paste", "alternate_screen",
  "status_line_provider", "status_line_use_colors", "terminal_title", "theme", "pet", "pet_anchor",
  "session_picker_view", "agents_overview_grouping", "resume_cwd", "keymap", "presets",
  "model_availability_nux", "terminal_resize_reflow_max_rows",
];

export const codexUnsupportedTuiKeys: ReadonlySet<string> = new Set(unsupportedTuiKeys);

/** `[mcp_servers.<id>]` keys nexora has no equivalent for. `required = false` is handled separately. */
const unsupportedMcpServerKeys = [
  "cwd", "env_vars", "bearer_token_env_var", "env_http_headers", "http_headers_helper", "startup_timeout_sec",
  "disabled_tools", "default_tools_approval_mode", "tools", "supports_parallel_tool_calls",
  "tool_input_schema_max_bytes", "omit_tools_from", "startup_readiness", "environment_id", "scopes", "oauth",
  "oauth_resource", "auth",
];

export const codexUnsupportedMcpServerKeys: ReadonlySet<string> = new Set(unsupportedMcpServerKeys);

/** Value-level rejections on keys nexora otherwise accepts. */
const unsupportedValueKeys = [
  "approval_policy", "approvals_reviewer", "web_search", "mcp_servers.<id>.required",
  "model_auto_compact_token_limit_scope", "model_post_turn_compact_threshold_percent",
];

const reportableKeys: ReadonlySet<string> = new Set([
  ...unsupportedTopLevel,
  ...unsupportedValueKeys,
  ...unsupportedTuiKeys.map((key) => `tui.${key}`),
  ...unsupportedMcpServerKeys.map((key) => `mcp_servers.<id>.${key}`),
]);

/** True only for names in the closed vocabulary; the sole names an error may carry. */
export function isReportableUnsupportedKey(key: string): boolean {
  return reportableKeys.has(key);
}

/** Template used in errors so a user-chosen server name never appears in a message. */
export function mcpServerKeyName(field: string): string {
  return `mcp_servers.<id>.${field}`;
}
