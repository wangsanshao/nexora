# 阶段 7 退出条件验收证据（MCP）

> 维护：随阶段 7 收尾刷新。本文把 [ROADMAP.md](./ROADMAP.md)「阶段 7：MCP 扩展」的 4 条退出条件逐条映射到代码事实与测试用例；每条同时列出已覆盖证据与如实记录的缺口。路径相对 `packages/nexora/`。

## 退出条件与证据总览

| # | 退出条件 | 结论 | 主要证据 |
| --- | --- | --- | --- |
| 1 | MCP 不绕过 ToolRouter、policy、approval、journal 和 redaction | 已覆盖（结构 + 单元测试），journal/redaction 端到端为结构保证 | `cli/provider-runtime.ts`、`test/cli/provider-runtime.test.ts`、`test/adapters/mcp/stdio-mcp-tool-source.test.ts`、ADR-0048 |
| 2 | MCP server 故障不破坏 Thread actor | 已覆盖（单元测试 + 结构保证），无注入式崩溃的端到端测试 | `test/adapters/mcp/stdio-mcp-tool-source.test.ts`、`adapters/mcp/stdio-mcp-tool-source.ts` |
| 3 | catalog/schema/output 有硬上限 | 已覆盖（常量 + 配置/输出截断测试） | `application/tools/mcp-config.ts`、`adapters/mcp/stdio-mcp-tool-source.ts`、`test/application/tools/mcp-config.test.ts`、`test/adapters/mcp/stdio-mcp-tool-source.test.ts` |
| 4 | required/optional server 行为可预测 | 已覆盖（`required: false` 显式拒绝 + 固定降级语义） | `test/application/config/codex-compat.test.ts`、`test/adapters/mcp/stdio-mcp-tool-source.test.ts` |

---

## 1. MCP 不绕过 ToolRouter、policy、approval、journal 和 redaction

### 架构事实

- MCP server 目录由 `openMcpTools`（`adapters/mcp/stdio-mcp-tool-source.ts`）快照成**标准 `ToolDefinition[]`**，没有 MCP 专属的执行旁路。
- 这些工具经 `openInvocationMcp` → `surfaceOptions(... , mcpTools)` → `createProviderRuntime({ extraTools })` → `tools.register(extraTool)`（`cli/provider-runtime.ts:241`），注册进与内置工具**同一个 `ToolRegistry`**。后续 ToolRouter、policy、approval、journal、redaction 对 MCP 工具与内置工具一视同仁。
- 每个 MCP 工具的元数据：
  - `sideEffect` 由**操作者的 `readOnly` 断言**决定（`server.readOnly ? "read" : "process"`），不由 server 自己的注释决定——写工具无法把自己声明成只读（`stdio-mcp-tool-source.ts:288`）。
  - `backend: { kind: "mcp", revision }` 进入 canonical intent，使 approval/snapshot 记录该工具属于哪个 MCP server（`stdio-mcp-tool-source.ts:285`）。
  - `input.parse` 走 Ajv 2020 编译的 validator（`stdio-mcp-tool-source.ts:260-261`、`adapters/mcp/mcp-input-validator.ts`），无法编译的 schema 不产出工具。

### 已覆盖测试

- **ToolRouter + policy（本次补齐）**：`test/cli/provider-runtime.test.ts`「routes MCP extra tools through the shared router and policy engine without a bypass」——构造 MCP `ToolDefinition` 经 `extraTools` 注入，断言 `tools.snapshot().resolve()` 返回带正确 `sideEffect`/`backend` 的注册工具，且 `toolPolicy.evaluate` 对 `process` sideEffect 的 MCP 工具返回 `deny` / `permission_profile_insufficient` / `requiredProfile: dangerous-host-access`，证明其经过同一 `PolicyEngine`，不会被静默放行。
- **sideEffect 来源**：`test/adapters/mcp/stdio-mcp-tool-source.test.ts`「snapshots the catalog and namespaces every tool」（断言 `sideEffect: "read"`、`backend: { kind: "mcp" }`）与「keeps tools closed for a server the operator did not mark read-only」（非 `readOnly` → 全部 `sideEffect: "process"`）。
- **approval 绑定 catalog contract**：`test/adapters/mcp/catalog-revision.test.ts`——schema 变化产生新 revision，旧 approval 记录无法匹配新 contract。
- **redaction/输出有界**：`test/adapters/mcp/stdio-mcp-tool-source.test.ts`「calls a tool and bounds its text output」——输出经 `boundedToolContent` 截断；binary 只保留字节数，不携带原始 payload（`stdio-mcp-tool-source.ts:172`）。
- **泄露面 sentinel 检索**：ADR-0048「日志与泄露面」+ `test/cli/mcp-oauth-cli.test.ts`（sentinel 检索 stdout/stderr、日志、state 目录、`config read`、doctor bundle 均无 token/refresh token/client secret）。

### 缺口（如实记录）

- MCP 工具结果进入 journal/redaction 的**端到端**断言没有专门用例；journal 目前只经 state 目录扫描间接覆盖（ADR-0048 门槛 7 已注明）。
- 遥测导出（ADR-0043）不含 token 无专属断言（同 ADR-0048 未验证清单）。

---

## 2. MCP server 故障不破坏 Thread actor

### 架构事实

- MCP server 是独立 stdio 子进程或 HTTP 连接，故障只在对应工具调用内表现为固定码的 `ToolExecutionFailedError`，不进入 Thread actor 的 journal/状态机。
- `openMcpTools` 对每个 server 单独 try/catch（`stdio-mcp-tool-source.ts:437-453`）：单个 server 失败被记录为 `status: "failed"` 并继续下一个；只有**所有** server 都失败才向调用方抛错（`:461-464`）。
- 工具调用后 server 死亡，该 server 在本 invocation 内标记为不可用、不重连（`dead` map，`:304-307`），避免重复副作用。

### 已覆盖测试

- `test/adapters/mcp/stdio-mcp-tool-source.test.ts`：
  - 「degrades one failed server instead of failing the whole invocation」——good 成功 + missing 失败，工具来自 good，invocation 不失败。
  - 「rejects an unstartable server without leaking its command」——唯一 server 失败 → `McpStartError`（固定码），且 error 不含命令/路径。
  - 「refuses later calls to a server that died instead of reconnecting」——server 死后后续调用以固定码失败，`start`/`call` 各只发生一次。
  - 「retries only the handshake, then serves the catalog from the second spawn」——握手重试有界（2 次），不做副作用重发。
  - 「forwards an abort to the server and keeps the server usable afterwards」——取消语义不被 MCP 破坏。

### 缺口（如实记录）

- 没有**注入式崩溃**的端到端测试（真实杀掉 MCP 子进程后，Thread actor 仍能继续 turn 并持久化）。当前覆盖是"故障在工具调用边界被固定码吸收"的单元测试 + 结构保证，而非 Thread actor 级崩溃注入。

---

## 3. catalog/schema/output 有硬上限

### 常量（`adapters/mcp/stdio-mcp-tool-source.ts:128-134`）

- `maxToolsPerServer = 64`、`maxSchemaBytes = 16_384`、`maxDescriptionChars = 1_024`、`maxToolNameChars = 64`、`maxOutputBytes = 262_144`、`maxTextChars = 65_536`、`maxPages = 8`（catalog 分页上限）。

### 配置层（`application/tools/mcp-config.ts:58-77`，`mcpLimits`）

- `maxServers = 8`、`maxArgs = 32`、`maxArgChars = 512`、`maxEnvEntries = 32`、`maxEnvValueChars = 2_048`、`maxCommandChars = 1_024`、`maxUrlChars = 2_048`、`maxHeaders = 16`、`maxHeaderValueChars = 2_048`、`maxClientIdChars = 256`、`maxScopeChars = 512`、`maxToolAllowlist = 64`、`maxConfigBytes = 65_536`、timeout 范围 `1_000–120_000`（默认 `30_000`）。

### 已覆盖测试

- `test/application/tools/mcp-config.test.ts`：
  - 「rejects duplicate names and oversized collections before spawning」——9 个 server / 33 个 args → `mcp_config_limit_exceeded`。
  - 「validates the per-server tool allowlist」——allowlist 65 项 → `mcp_config_limit_exceeded`。
  - 「bounds the timeout」——timeout 越界被拒。
  - 「rejects unknown fields, bad versions and shell-shaped input」——闭合字段集、版本、shell 形状输入被拒。
- `test/adapters/mcp/stdio-mcp-tool-source.test.ts`「calls a tool and bounds its text output」——超大文本被截断到 `65_537` 字符并带 `…`。

---

## 4. required/optional server 行为可预测

### 现状语义

- nexora 目前**没有** `required: false`（Codex 的"可选 server"）概念：所有 server 默认按"required"尝试启动。
- `required: false` 在配置解析层被**显式拒绝为 unsupported key**，不存在"可选 server 悄悄跳过"的歧义（`application/config/codex-compat.ts`、`schema.ts` 的 `parseMcpServersField`）。
- 运行时的可预测规则（与 #2 一致）：
  - 每个 server 都尝试握手（最多 2 次）。
  - 单个 server 失败 → 降级（`status: "failed"`，工具来自其余 server），不失败整个 invocation。
  - 所有 server 都失败 → 向调用方抛 `McpStartError`（exit 1）。
  - 每次工具调用有 `timeoutMs` 硬预算（`1_000–120_000`），超时固定为 `mcp_server_unavailable`。

### 已覆盖测试

- `test/application/config/codex-compat.test.ts`「accepts required = true (already nexora's behaviour) and rejects required = false as unsupported」——`required: true` 被接受、`required: false` 抛 unsupported key。
- `test/adapters/mcp/stdio-mcp-tool-source.test.ts` 的故障语义用例（见 #2）共同固定了"降级/失败"边界。

### 缺口（如实记录）

- Codex 的 `required = false`（可选 server 失败不影响启动）**未实现、被显式拒绝**。当前"可预测"指：无可选概念 + 上述固定失败语义且被测试覆盖。若未来需要可选 server，需新增语义与测试，并回填本文。

---

## 本次变更（MCP doctor）

- `src/cli/commands/doctor.ts` 新增 3 项只读检查：`mcp`（配置解析与形状）、`mcp-servers`（name/kind/readOnly/timeout/白名单形状）、`mcp-oauth`（OAuth 凭据文件状态，复用 `oauth-store.loginState`，只输出计数不泄露 token/路径）。显式 `--mcp-config` 文档优先于用户层 `mcp`（与运行时语义一致）；解析失败作为 `mcp: fail` 报告而非提前退出。
- 测试：`test/cli/doctor.test.ts` 新增「doctor MCP checks」用例组（5 条），覆盖：无配置、显式文档解析与不泄露、不可读/非法文档固定码、OAuth 凭据状态不泄露、用户层 `mcp` 检测。
- 文档：本文件 + ROADMAP 阶段 7 剩余行 + ADR-0042 实施状态（17 → 20 项检查）。
