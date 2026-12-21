# Codex `config.toml` 键与 nexora 配置 schema 对齐清单

## 范围与依据

目标：nexora 配置（JSON 形态；TOML 加载后走同一入口）能够**写下** Codex `config.toml` 的全部顶层键，并且每个键要么被正确映射，要么得到一个明确、不泄露内容的 `CONFIG_UNSUPPORTED_KEY` 错误，绝不静默忽略。

- Codex 基线：`openai/codex` `main` @ `e5839cbc591df02408d5009e287887c7d57a9167`（2026-11-16），用 `gh api` 读取原始源码核对，下文 `file:line` 均指该提交。
- 顶层键清单：`codex-rs/config/src/config_toml.rs:167-574`（`pub struct ConfigToml`，共 108 个字段）。子结构：`config/src/types.rs`（`Tui` 起于 :908、`TuiNotificationSettings` :829）、`config/src/mcp_types.rs`（`McpServerConfig` :232、`McpServerTransportConfig` :658）、`config/src/shell_environment_policy.rs`、`config/src/profile_toml.rs`、`protocol/src/protocol.rs`（`AskForApproval` :1191-1213、`SandboxPolicy` :1278）、`protocol/src/config_types.rs`。
- 官方文档：`developers.openai.com/codex/config-reference`、`config-advanced`、`agent-approvals-security`（与源码一致处不再重复）。
- **待核**：`features.*` 是 217 项的快速变化注册表（`codex-rs/features/src/lib.rs`），只记录“整体 = 需新增能力”，不逐项维护；`permissions.<name>.*`、`otel.*`、`hooks.*`、`apps.*`、`agents.*` 等子结构只核对到顶层键，子键未逐一核对（它们整体归入“需新增能力/不适用”，不影响映射结论）。`tui.status_line` 的条目词表（Codex 标识符）未抓取，见 §3。

状态只使用：`已支持` / `别名映射` / `需新增能力` / `语义冲突` / `不适用`。

## 1. `approval_policy` 真实语义与映射结论

Codex 源码（`protocol.rs:1191-1213`，`AskForApproval`，kebab-case）：

| Codex 值 | 源码语义 | 备注 |
|---|---|---|
| `untrusted` | `UnlessTrusted`：“除非 exec policy 规则放行，所有命令都要审批” | 官方文档称已退役，写入会导致客户端无法启动；内部仍由 `projects.<path>.trust_level = "untrusted"` 派生 |
| `on-failure` | **不是独立取值**：`#[serde(alias = "on-failure")]` 挂在 `OnRequest` 上（:1199） | 与 `on-request` 完全同义 |
| `on-request`（默认，:1200 `#[default]`） | “由模型决定何时询问”。受限沙箱内的非提权、非危险命令**不提示直接运行**，请求提权才提示（`core/src/exec_policy.rs:918-935`） | |
| `granular { sandbox_approval, rules, skill_approval, request_permissions, mcp_elicitations }` | 按类别开关：`true` 允许该类提示，`false` 自动拒绝（:1202-1209） | |
| `never` | “永不询问审批；失败直接返回给模型，从不升级给用户”（:1211-1213） | 见下 |

`never` 的真实行为（回应 spec 中的争议）：

- 普通命令：**直接运行，依赖沙箱保护**（`exec_policy.rs:908-911`：`AskForApproval::Never => { // We allow the command to run, relying on the sandbox for protection. Decision::Allow }`）。
- 被判危险的命令：**Forbidden**（`exec_policy.rs:899-901`）。
- 需要提权出沙箱的请求：自动拒绝而非提示（`core/src/safety.rs:90-94` `rejects_sandbox_approval`；apply_patch 若落在可写根内则 `AutoApprove`，否则 `Reject`，`safety.rs:111-119`）。
- 因此两种说法都只对了一半：`never` **不是**“全部自动批准”（提权被拒、危险命令被禁），也**不是**“拒绝一切副作用”（沙箱内的读写与命令照常执行）。真正的“无沙箱无审批”是 `sandbox_mode = "danger-full-access"` 配 `never`（或 `--dangerously-bypass-approvals-and-sandbox`）。

nexora 侧：`approvalMode: "never"` = 对任何 `sideEffect !== "none"` 的工具一律 `deny`（`domain/policy.ts:88-91, 156-163`，reason `approval_required_but_disabled`），连只读也拒绝；nexora 没有“在 permissionProfile 允许范围内自动放行”的审批模式。

映射结论（全部为**收紧**方向，不放宽）：

| Codex `approval_policy` | nexora `approvalMode` | 状态 | 依据 |
|---|---|---|---|
| `on-request` | `always` | 别名映射（收紧：Codex 沙箱内免提示，nexora 无沙箱，故全部提示） | 既有映射，不变 |
| `on-failure` | `on-risk` | 别名映射（收紧） | 既有映射，不变。**注意**：Codex 中 `on-failure ≡ on-request`，而 nexora 把二者映射到不同取值（`on-risk` 比 `always` 少提示 `sideEffect = none` 的工具）；是否统一见汇报中的待决项 |
| `untrusted` | `always` | 别名映射（新增，收紧；最严格取值） | `UnlessTrusted` 语义 |
| `never` | — | **语义冲突**：写入报 `CONFIG_UNSUPPORTED_KEY`（键 `approval_policy`） | 映射到 nexora `never` 会把“沙箱内可执行”变成“全部拒绝”（会让依赖沙箱的配置整体失效且结果不可预期）；映射到任何放行型模式需要新增审批模式，属权限模型变更，须 leader 决策 |
| `granular{}` | — | 需新增能力：写入报 `CONFIG_UNSUPPORTED_KEY`（键 `approval_policy`） | 无按类别审批开关 |

`sandbox_mode`：`read-only`→`untrusted`、`workspace-write`→`workspace-write`、`danger-full-access`→`dangerous-host-access`（既有；`SandboxMode` 取值见 `protocol/src/config_types.rs`，默认 `ReadOnly`）。三者对应 nexora 的工具副作用上限，不是 OS 沙箱。

`network_access`（顶层）**不是 Codex 键**（ConfigToml 无此字段）；它是 nexora 既有的 MCP 联网同意别名（仅用户层）。Codex 的网络开关是 `sandbox_workspace_write.network_access`（沙箱内命令联网，`SandboxPolicy::WorkspaceWrite` `protocol.rs:1278` 起），语义不同，**不得**映射到 nexora 的 `allowMcpNetwork`，所以 `sandbox_workspace_write` 整体报 `CONFIG_UNSUPPORTED_KEY`。

## 2. 项目层规则

Codex 项目层（`.codex/config.toml`，仅项目被信任时加载）会静默剔除这些键并告警（`config/src/loader/mod.rs:88-103`，`PROJECT_LOCAL_CONFIG_DENYLIST`）：`openai_base_url`、`chatgpt_base_url`、`apps_mcp_product_sku`、`responses_api_metadata`、`model_provider`、`model_providers`、`notify`、`profile`、`profiles`、`experimental_realtime_webrtc_call_base_url`、`experimental_realtime_ws_base_url`、`otel`。

nexora 更严，且**不静默剔除**（见 ADR-0016）：项目层禁止 `provider`、`stateDir`、`mcp`、`model`（对象写法）、`providers`、`model_provider`、`mcp_servers`、各类网络同意；权限只能收紧；Codex 允许项目层使用的 `mcp_servers` 在 nexora 项目层一律 `CONFIG_POLICY_VIOLATION`（ADR-0016/0044：仓库不得启动命令）。`model = "<id>"` 字符串写法等价于 `modelName`，项目层允许（不改变 provider）。

## 3. 键清单（`ConfigToml` 全部 108 个顶层键）

“项目层”列：Codex 是否允许在项目配置中生效（✗ = 在 denylist 中）。

### 3.1 已映射 / 部分支持

| Codex 键 | 类型 / 默认 | 项目层 | 状态 | nexora 表达与说明 |
|---|---|---|---|---|
| `model` | string / 由客户端决定 | ✓ | 别名映射 | 字符串 → `modelName`（与 `model_provider` 同时出现时 → `model: {provider, id}`）。nexora 原生 `model` 为 `{provider,id}` 对象，二者在同一键上都接受 |
| `model_provider` | string（`model_providers` 的键） | ✗ | 别名映射 | → `model.provider`；仅用户层；单独出现时保留当前 model id |
| `model_context_window` | i64 tokens | ✓ | 别名映射 | → `contextBudget.contextWindowTokens`；与同层 `contextBudget.contextWindowTokens` 冲突须相等 |
| `sandbox_mode` | `read-only`(默认)/`workspace-write`/`danger-full-access` | ✓ | 别名映射 | 见 §1（既有） |
| `approval_policy` | 见 §1 | ✓ | 别名映射 / 语义冲突 / 需新增能力 | 见 §1 |
| `mcp_servers` | `map<id, McpServerConfig>` | ✓ | 别名映射（子集） | → `mcp.servers`，见 §4；仅用户层 |
| `tui` | `Tui` | ✓ | 别名映射（子集） | 仅 `status_line` ↔ `statusLine`；其余子键 `需新增能力`，见 §5 |
| `approvals_reviewer` | `user`(默认)/`auto_review` | ✓ | 已支持（仅 `user`） | `user` 即 nexora 唯一行为，接受且不产生状态；`auto_review` 报 `CONFIG_UNSUPPORTED_KEY` |
| `web_search` | `disabled`/`cached`(默认)/`indexed`/`live` | ✓ | 已支持（仅 `disabled`） | nexora 的联网搜索由 `--allow-web-search` 或用户配置 `allowWebSearch: true` 控制；Codex 该键只接受 `disabled`，其余值报 `CONFIG_UNSUPPORTED_KEY` |
| `profile` | string | ✗ | 已支持（ADR-0046） | 选择 `profiles` 里的一项；user/environment/cli 可选，**项目层写入报 `CONFIG_POLICY_VIOLATION`**；不进有效配置。见 §3.5 |
| `profiles` | `map<name, ConfigProfile>` | ✗ | 已支持（ADR-0046） | 仅 user 与项目层可定义；每项是“部分配置”，在定义它的层内作为一次预合并。见 §3.5 |
| `model_reasoning_effort` | `none/minimal/low/medium(默认)/high/xhigh/max/ultra/persistent` + 自定义字符串（`openai_models.rs:74`） | ✓ | 别名映射（封闭枚举） | → `modelParameters.reasoning.effort`，Responses 请求体 `reasoning.effort`。自定义字符串（Codex `Custom`）**待核/不接受**（`CONFIG_INVALID`）。仅 Responses 传输，见 §7 |
| `model_reasoning_summary` | `auto(默认)/concise/detailed/none`（`config_types.rs:65`） | ✓ | 别名映射 | → `modelParameters.reasoning.summary`；`none` = 不发送 summary（与 Codex 一致，也压制“有 effort 时默认 auto”）。非 `none` 需要模型 `reasoningSummaries` 能力 |
| `model_verbosity` | `low/medium(默认)/high`（`config_types.rs:92`） | ✓ | 别名映射 | → `modelParameters.text.verbosity`，请求体 `text.verbosity` |
| `service_tier` | string（`default`/`priority`/`flex`，旧 `fast`；`config_toml.rs:416`） | ✗（nexora 更严） | 别名映射 | → `modelParameters.service_tier`，请求体 `service_tier`。接受 `default/flex/priority`；`fast` 的线上取值**待核**，不接受。Codex 项目层允许，nexora 仅用户层（服务层级改变计费与处理条款，属账户决策），见 ADR-0047 |
| `model_auto_compact_token_limit` | i64 tokens（`config_toml.rs:182`） | ✓ | 别名映射 | → `contextBudget.compactAtTokens`（绝对 token 阈值，与 `compactAtRatio` 互斥），不依赖窗口，见 §7 |
| `model_auto_compact_token_limit_scope` | `total`(默认)/`body_after_prefix` | ✓ | 已支持（仅 `total`） | `total` 即 nexora 唯一行为，接受并丢弃；`body_after_prefix` 需要“前缀基线”记账，报 `CONFIG_UNSUPPORTED_KEY` |
| `model_post_turn_compact_threshold_percent` | u8 0–100；0/缺省 = 关闭回合结束压缩（`config_toml.rs:192`） | ✓ | 别名映射（1–100） | → `contextBudget.compactAtRatio = percent / 100`（精确）；`0` 报 `CONFIG_UNSUPPORTED_KEY`（nexora 无“关闭压缩”状态），见 §7 |
| `model_max_output_tokens`（**不是当前 Codex 键**） | — | — | 不适用 | 全仓库源码检索 0 命中（`gh search code`），ConfigToml 中不存在；leader 调研中的该键来自旧文档。nexora 对应的是 `modelParameters.max_output_tokens`（已有），不新增别名 |

### 3.2 语义冲突

| Codex 键 | 说明 |
|---|---|
| `projects.<path>.trust_level`（`ProjectConfig` `config_toml.rs:~615-625`，`trusted`/`untrusted`） | Codex 按**路径**记录信任并据此默认 `workspace-write`、启用项目层；nexora 的信任绑定 realpath + **内容 hash**（ADR-0016），把 `trusted` 写进配置等于绕过 hash 绑定，必须拒绝。`untrusted` 理论上可映射为“忽略项目层 + `always`”，列为后续可选项。整个 `projects` 报 `CONFIG_UNSUPPORTED_KEY` |
| `approval_policy = "never"` | 见 §1 |
| `sandbox_workspace_write.*`（`writable_roots`/`network_access`/`exclude_tmpdir_env_var`/`exclude_slash_tmp`） | nexora 无 OS 沙箱与可写根配置；`network_access` 语义与 nexora `network_access` 别名不同，见 §1。整个键 `需新增能力`/冲突 |

### 3.3 需新增能力（识别并报 `CONFIG_UNSUPPORTED_KEY`，共 57 个顶层键 + 子键）

分组按依赖/工作量排序，供 leader 派发：

**A. 模型参数 —— 已完成 4/7（见 §3.1、§7）；剩余 3 个保持 `需新增能力`**
`model_reasoning_effort`、`model_reasoning_summary`、`model_verbosity`、`service_tier` 已支持。仍报 `CONFIG_UNSUPPORTED_KEY`：
- `plan_mode_reasoning_effort`：nexora 没有 plan mode，无对应运行时概念。
- `review_model`：Codex `/review` 专用模型；nexora 没有 review 功能，不存在“第二个模型”的选择点。
- `tool_output_token_limit`（`usize`，“存入上下文管理器的工具输出 token 预算”）：需要在上下文装配管线里按 token 截断工具输出并保持可审计（现有工具输出走各自的字节上限与 artifact），工作量中等且牵涉 ADR-0013 的投影一致性，本批不做。

**B. 上下文压缩 —— 已完成（见 §3.1、§7）**
`model_auto_compact_token_limit`、`model_auto_compact_token_limit_scope`（仅 `total`）、`model_post_turn_compact_threshold_percent`（1–100）。

**C. Provider（中；依赖 B 之外，需要 registry 支持“无 models 清单的 provider / 自定义 header / 重试 / query_params”，nexora 原生已有 `providers`）**
`model_providers`（`ModelProviderInfo` 25 字段：`name/base_url/env_key/wire_api/http_headers/env_http_headers/query_params/request_max_retries/stream_*/auth/aws/...`，`wire_api` 仅 `responses`）、`openai_base_url`、`oss_provider`、`model_catalog_json`。均用户层专属。

**D. 指令与项目文档（中；需提示词装配管线）**
`instructions`、`developer_instructions`、`model_instructions_file`、`compact_prompt`、`experimental_compact_prompt_file`、`include_permissions_instructions`、`include_apps_instructions`、`include_collaboration_mode_instructions`、`include_environment_context`、`include_environment_context_time`、`project_doc_max_bytes`、`project_doc_fallback_filenames`、`project_root_markers`。

**E. 权限与进程环境（大；涉及权限模型，须单独评审，禁止项目层放宽）**
`approval_policy = never/granular`、`approvals_reviewer = auto_review`、`auto_review`、`default_permissions`、`permissions`（命名权限 profile）、`sandbox_workspace_write`、`allow_login_shell`、`allow_symlinked_codex_home`、`shell_environment_policy`（`inherit`(默认 `all`)、`ignore_default_excludes`(默认 `true`)、`exclude`、`set`、`include_only`、`filters`、`experimental_use_profile`；nexora MCP 子进程环境为固定白名单，shell 工具被 durability 门禁拒绝）。

**F. 持久化与可观测（中）**
`history`（`persistence = save-all/none`、`max_bytes`）、`log_dir`、`sqlite_home`、`otel`、`analytics`、`feedback`、`notify`（外部命令，**须仅用户层**）、`file_opener`、`hide_agent_reasoning`、`show_raw_agent_reasoning`、`background_terminal_max_timeout`、`thread_unload_delay_secs`。

**G. 配置结构与功能开关（大）**
（`profile` / `profiles` 已由 ADR-0046 实现，见 §3.5）`features`（217 项注册表，待核）、`tools`、`tool_suggest`、`code_mode`、`agents`、`goals`、`memories`、`skills`、`hooks`、`plugins`、`marketplaces`、`apps`、`windows`。

**H. MCP 增强（大；OAuth 见 ADR-0048（Proposed：已在 loopback 假服务器上实现并通过测试，真实环境未验证））**
`mcp_enterprise_managed_auth`、`mcp_oauth_credentials_store`、`mcp_oauth_callback_port`、`mcp_oauth_callback_url`、`mcp_optional_startup_grace_ms`；`mcp_servers.<id>.*` 的增强子键见 §4。注意：ADR-0048 实现的是 Nexora 自己的 `mcp.servers[].auth: { type: "oauth", clientId?, scope?, callbackPort? }`（只允许用户层与 `--mcp-config`），**不是**对上面这些 Codex 键的兼容：它们仍属“需新增能力”，不被识别（`packages/nexora/src/application/config/codex-compat.ts:60-61`）。

**I. TUI**：`disable_paste_burst`（旧回退键）及 `tui.*`，见 §5。

### 3.4 不适用（OpenAI / ChatGPT 产品面，nexora 没有对应概念；识别后拒绝，不静默忽略）

`daybreak`、`browser_use`、`computer_use`、`forced_chatgpt_workspace_id`、`forced_login_method`、`cli_auth_credentials_store`、`js_repl_node_path`、`js_repl_node_module_dirs`、`personality`、`chatgpt_base_url`、`apps_mcp_product_sku`、`responses`、`responses_api_metadata`、`orchestrator`、`cloud`、`audio`、`experimental_realtime_ws_base_url`、`experimental_realtime_webrtc_call_base_url`、`experimental_realtime_ws_model`、`realtime`、`experimental_realtime_ws_backend_prompt`、`experimental_realtime_ws_startup_context`、`experimental_realtime_start_instructions`、`experimental_thread_store_endpoint`、`experimental_thread_store`、`suppress_unstable_features_warning`、`ghost_snapshot`、`check_for_update_on_startup`、`desktop`、`notice`、`experimental_use_unified_exec_tool`。

> 开放问题（leader 决策）：对“不适用”键，当前选择“识别并报 `CONFIG_UNSUPPORTED_KEY`”（把 Codex 配置整份拷过来会失败但原因明确）。若希望“拷贝即用”，可改为对这一组 accept-and-drop，但那是对 spec“不得静默忽略”的有意例外。

### 3.5 `profile` / `profiles`（ADR-0046）

Codex 依据：`config/src/profile_toml.rs`（`ConfigProfile`，`deny_unknown_fields`，是 `ConfigToml` 的子集，无 `mcp_servers`/`model_providers`/`projects`/`profile(s)`）；项目层 denylist 静默剔除 `profile`/`profiles`（`loader/mod.rs:88-103`）；该提交里配置文件内的 `profile = "x"` 已被标为遗留并拒绝（`core/src/config/mod.rs:3612`），现行做法是 `--profile x` 叠加 `x.config.toml`（user 层叠加）。

| 方面 | nexora 行为 |
|---|---|
| 位置 | 层内预合并，不是新层：user 基础 → user profile → project 基础 → project profile → environment → cli → turn |
| 选择 | `resolveConfig({ profileOverride })`（CLI `--profile` / `-c profile=`，由 cli-align 接入）＞ cli/environment patch 的 `profile` ＞ user 层 `profile`；名字在 user/project 的 `profiles` 里各自查找，都没有 → `CONFIG_INVALID` |
| 项目层 | 可定义 `profiles`，**不可选择**（`profile` → `CONFIG_POLICY_VIOLATION`）；profile 内的项目层禁止字段（`provider`、对象 `model`、`model_provider` 等）无论是否选中都 `CONFIG_POLICY_VIOLATION`；选中的项目 profile 与项目基础值各自受“权限只能收紧”约束。比 Codex 的静默剔除更严 |
| 可用键 | 当前顶层字段表（含 Codex 别名，`profile`/`profiles` 除外）；`stateDir`、`providers`、`mcp`、`mcp_servers`、`allowModelNetwork`、`allowMcpNetwork`、`allowWebSearch`、`network_access` 在 profile 内一律 `CONFIG_POLICY_VIOLATION`；Codex 的其余不支持键 → `CONFIG_UNSUPPORTED_KEY`；嵌套 `profile(s)`、未知键 → `CONFIG_INVALID` |
| 上限 | 名字 `^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`；至多 16 个 profile；其余沿用 128 KiB / 32 层 / 4096 节点 |
| 有效配置 | `profile`/`profiles` 不进 `EffectiveConfig`；revision 是展开后有效值的 hash；`origins[key]` 为 `{layer, profile?}`；`ResolvedConfig.profile = {name, source, layers}`，`nexora config` 输出 `profile` |
| 与 `projects` | 无交互：profile 不参与信任，信任仍绑定内容 hash（ADR-0016） |
| schemaVersion | 不升版（发布前只有 v1，格式直接在 v1 上演进） |

## 4. `mcp_servers` → `mcp.servers`

Codex 字段来源：`mcp_types.rs:232`（`McpServerConfig`）、`:658`（transport，`flatten`）。

| Codex 字段 | 状态 | nexora |
|---|---|---|
| `command`、`args`、`env` | 别名映射 | 同名；`kind` 由 `command`/`url` 推断（二选一） |
| `url` | 别名映射 | `url`（`http`；仍需 `--allow-mcp-network`，仅 https 或 loopback http） |
| `http_headers` | 别名映射 | `headers` |
| `tool_timeout_sec` | 别名映射 | `timeoutMs = round(sec × 1000)`，须落在 1000–120000，否则 `CONFIG_INVALID` |
| `enabled_tools` | 别名映射 | `tools` 白名单 |
| `disabled_tools` | 别名映射 | `disabledTools` 禁用列表（注册期跳过） |
| `enabled = false` | 别名映射 | 校验后从 `servers` 中剔除；全部被禁用则不产生 `mcp` |
| `required = true` | 已支持 | nexora 握手失败本就让整个 invocation 失败（ADR-0044），接受且无状态 |
| `read_only`（**nexora 扩展，非 Codex 键**） | 已支持 | → `readOnly`；沿用 ADR-0044 的“操作者断言”，默认 `false` |
| `required = false`、`cwd`、`env_vars`、`bearer_token_env_var`、`env_http_headers`、`http_headers_helper`、`startup_timeout_sec`、`default_tools_approval_mode`、`tools.<name>.*`、`supports_parallel_tool_calls`、`tool_input_schema_max_bytes`、`omit_tools_from`、`startup_readiness`、`environment_id`、`scopes`、`oauth`、`oauth_resource`、`auth` | 需新增能力 | 报 `CONFIG_UNSUPPORTED_KEY`，键名为 `mcp_servers.<id>.<field>` 模板（不含用户的服务器名） |

限制：服务器名须满足 nexora 的 `^[a-z][a-z0-9_-]{0,31}$`（Codex 允许大写，含大写的名字报 `CONFIG_INVALID`）；最多 8 个服务器；servers 按名称排序以保证有效配置 hash 与 TOML 键顺序无关。`mcp` 与 `mcp_servers` 同时出现时折叠结果必须一致，否则 `CONFIG_INVALID`。

## 5. `tui.*`

nexora 原生仅有 `tui.statusLine`（底栏条目，封闭枚举）。

- `tui.status_line` → 别名映射到 `statusLine`；条目词表仍是 nexora 的封闭枚举，Codex 的条目标识符未核对（待核），不在词表内的条目报 `CONFIG_INVALID`。
- 其余 Codex `Tui` 子键（`types.rs:908`；含 `TuiNotificationSettings` 展开的 `notifications`/`notification_method`/`notification_condition`）均 `需新增能力`，报 `CONFIG_UNSUPPORTED_KEY`（键名 `tui.<key>`）：`default_hosts`、`notifications`、`notification_method`、`notification_condition`、`animations`、`screen_reader_detection_done`、`effects`、`rendering`、`show_tooltips`、`show_server_version_notice`、`auto_recap`、`disable_paste_burst`、`vim_mode_default`、`question_esc_back`、`raw_output_mode`、`fullscreen_transcript`、`collapse_turn_details`、`sidebar_width_percent`、`mouse_scroll_speed`、`copy_on_select`、`copy_on_select_clear_selection`、`right_click_paste`、`alternate_screen`、`status_line_provider`、`status_line_use_colors`、`terminal_title`、`theme`、`pet`、`pet_anchor`、`session_picker_view`、`agents_overview_grouping`、`resume_cwd`、`keymap`、`presets`、`model_availability_nux`、`terminal_resize_reflow_max_rows`。
- 安全备注：Codex 项目层会剔除 `tui.keymap.chat.{previous,next}_permission_mode`（`loader/mod.rs:~1437-1445`），因为快捷键可以切换权限模式；nexora 暂不支持 `keymap`，若日后支持须保持同一限制。

## 6. nexora 侧约定

- 未识别的键仍是 `CONFIG_INVALID`；识别但不可用的键是 `CONFIG_UNSUPPORTED_KEY`，错误只带键名（来自本文的封闭词表，不含值、路径、用户命名的服务器名）。
- 别名与规范字段同时出现必须一致，否则 `CONFIG_INVALID`（沿用既有规则）。
- `schemaVersion` 固定为 1：项目尚未发布，不保留迁移链；Codex 键集合、`profile`/`profiles`、模型参数等新增内容都直接并入 v1（有效配置与 hash 的计算方式不变）。
- 已知不一致（仅标注，未改）：Codex 中 `on-failure` 只是 `on-request` 的 serde alias（二者同义），nexora 分别映射为 `on-risk` / `always`；两者都比 Codex 更严，后续是否统一由 leader 决定。
- 安全不变量不变：项目层禁止字段、权限只能收紧、consent 字段剥离、provider/凭据/MCP 仅用户层。
- 对账方式：`test/application/config/codex-compat.test.ts` 内置本文 108 键清单，断言每个键要么被 schema 接受（经别名/映射），要么落入 `CONFIG_UNSUPPORTED_KEY` 词表；上游新增键会在复核时暴露为差集。当前 18 个已处理 + 90 个识别但不支持 = 108（profile/profiles 与模型参数落地后；初始为 9 + 99）。

## 7. 模型参数与压缩阈值（ADR-0047）

**规范字段**（均为既有对象下的新增叶子，别名在解析时折叠，规则与 §6 相同：别名与规范字段不一致 → `CONFIG_INVALID`）：

| 规范字段 | Codex 别名 | 备注 |
|---|---|---|
| `modelParameters.reasoning.effort` | `model_reasoning_effort` | 9 个封闭取值；Codex 的自定义字符串不接受 |
| `modelParameters.reasoning.summary` | `model_reasoning_summary` | `none` 不上线；其余需要 `reasoningSummaries` 能力 |
| `modelParameters.text.verbosity` | `model_verbosity` | `low/medium/high` |
| `modelParameters.service_tier` | `service_tier` | `default/flex/priority`；**仅用户层** |
| `contextBudget.compactAtTokens` | `model_auto_compact_token_limit` | 1–1048576；与 `compactAtRatio` 互斥 |
| `contextBudget.compactAtRatio`（既有） | `model_post_turn_compact_threshold_percent` | `percent / 100`，1–100 |

**阈值不做换算，只做互斥与取代**：token 数与比例是同一阈值的两种写法，各自保持原单位，从不互相转换，所以不需要知道窗口，也没有“窗口未知”的歧义（有效配置里 `contextWindowTokens` 总是存在，默认 128000）。

- 同一层同时出现两种写法（含别名与规范混用，如 `model_auto_compact_token_limit` + `contextBudget.compactAtRatio`，或 token 限额 + `model_post_turn_compact_threshold_percent`）→ `CONFIG_INVALID`，不择一。
- 跨层：设置其中一种的层取代下层的另一种（并清除过期的 origin）；未触碰阈值的层保持当前写法。有效配置里至多出现一种。
- 判定时（`decideContextBudget`）：`compactAtTokens` 与 `availableTokens = window - reserveOutputTokens` 取较小值；阈值 ≥ 可用窗口时没有压缩区间，先触发 `exceeded`（窗口为 1、`compactAtTokens` 极大、`compactAtRatio = 1` 均有测试）。比较是 `estimated > threshold`（Codex 为 `>=`，差 1 token，且 nexora 用启发式估算）。
- 与 Codex 的语义差：Codex 的 post-turn 百分比针对“窗口 × effective_context_window_percent”，在回合结束后触发；nexora 针对可用窗口（扣除输出预留），在下一个回合开始前触发（既有的预压缩点）。`model_post_turn_compact_threshold_percent = 0`（Codex：关闭回合结束压缩）在 nexora 无对应状态，报 `CONFIG_UNSUPPORTED_KEY`，不映射为默认 0.8。`model_auto_compact_token_limit_scope = body_after_prefix` 需要前缀基线记账，同样报错。

**传输能力校验**：reasoning / verbosity / service tier 只有 Responses 传输有线上映射。Chat Completions 与 Messages 传输上，用户显式配置任一项 → 解析有效配置时 `CONFIG_INVALID`（`resolveConfig`，覆盖 Turn 切换模型的情况）；请求构造层再兜底抛不可重试的 `protocol/unsupported_model_parameter`。`reasoning.summary`（非 `none`）还要求所选模型的 `reasoningSummaries` 能力（描述符可收窄）。未知 provider、scripted provider 不在这里报错，交给运行时既有的错误。Chat Completions 实际有 `reasoning_effort`/`verbosity`/`service_tier`，但各厂商支持不一，本批不实现映射。

**项目层**：`reasoning.*`、`text.verbosity`、两个压缩阈值与既有的 `temperature`/`max_output_tokens` 同类（模型行为参数，无凭据/权限含义），沿用 `modelParameters`/`contextBudget` 允许项目层的规则；`service_tier` 例外，项目层出现（任一写法）→ `CONFIG_POLICY_VIOLATION`。`reasoning`/`text` 逐叶跨层合并（项目只写 `summary` 不会抹掉用户的 `effort`）。

**待核**：Codex `fast` 服务层级的线上取值；`ReasoningEffort::Custom` 是否值得放开（需要有格式约束的自由字符串）；`max/ultra/persistent` 在 OpenAI Responses 之外的 provider 上是否被接受（目前原样透传）。

## 8. 命令行覆盖（`-c`、`--sandbox`、`--ask-for-approval`）

- `-c key=value` / `--config key=value`（可重复，仅 `exec`/`tui`/`app-server`）与 Codex 一致：按第一个 `=` 分割，key 为点路径，value 先按 TOML 值解析（`parseTomlValue`），失败则取去掉首尾引号的字符串。同键后者覆盖。结果是 CLI 层补丁，经 `parseConfigPatch`（与文件同一套 schema、别名折叠与 `CONFIG_UNSUPPORTED_KEY` 词表），逐叶 origin 为 `cli`，优先级高于环境变量。
- `-c` 视为用户显式调用，可设置 `provider`、`model`、`mcp_servers` 等用户层字段；不能设置 consent（`allowModelNetwork`/`allowMcpNetwork`/`allowWebSearch`/`network_access` → `CONFIG_POLICY_VIOLATION`，仍只走 `--allow-model-network`/`--allow-mcp-network`/`--allow-web-search`/用户配置）。项目层文件的禁止字段与“权限只能收紧”检查先于 CLI 层执行，不会被 `-c` 掩盖。
- `--sandbox <read-only|workspace-write|danger-full-access>`、`--ask-for-approval <untrusted|on-request|on-failure>` 等价于 `sandbox_mode`/`approval_policy`；`never` 与 `granular` 报 `CONFIG_UNSUPPORTED_KEY key=approval_policy`，其它取值 `CONFIG_INVALID`。重复 flag、缺值、含 `\0` 报 `CONFIG_INVALID`；`-c` 可重复。
- 同一设置同时由 `-c` 与专用 flag（含 alias/canonical 互换，如 `--sandbox` 与 `-c permissionProfile=`）给出且取值不同 → `cli_override_conflict`，不静默择一。`--allow-apply-patch` 隐含 workspace-write；与显式的非 workspace-write 的 CLI 层沙箱（`--sandbox`、`-c sandbox_mode/permissionProfile`）冲突 → `allow_apply_patch_sandbox_conflict`。用户/项目层配置里的沙箱不算“显式 CLI 选择”（保持原有行为）。
- `--profile <name>` 与 `-c profile=<name>` 等价，选择 `profiles.<name>`（ADR-0046）；两者取值不同 → `cli_override_conflict`。`profiles.*` 在命令行层不能定义（resolve 阶段报 `CONFIG_POLICY_VIOLATION`）：profile 表只能写在 user / project 配置文件里。
- 其它命令（`thread`、`gc`、`doctor`、`config`、`protocol`、`auth`、`mcp`）收到这些 flag 时报用法错误，退出码 2；`mcp status --config <path>` 的 `--config` 仍是 MCP 文档路径。参数闸门（256 个/64 KiB）同样适用。
