# ADR-0053：放开 MCP 写工具：process 副作用改走审批路径

## 状态

Proposed

## 背景

MCP 工具在 `stdio-mcp-tool-source.ts` 里把 side effect 映射为 `readOnly ? read : process`，因此非只读 MCP 工具一律是 `process` 副作用。政策层（`domain/policy.ts`）早已完整支持 `process`：

- `riskForSideEffect("process") = "dangerous-host-access"`；
- `requiredProfileForSideEffect("process") = "dangerous-host-access"`；
- `profileAllows` 只在 `dangerous-host-access` 下放行 process；
- `requiresApproval("on-risk", "process") = true`，即 on-risk 下触发 `needs_approval`。

但 `ProductionSideEffectSafetyGate.decide`（`application/tools/side-effect-safety-gate.ts`）对一切非 `read`/`write` 的副作用（即 process 与 network）直接返回 `deny`（`production_side_effect_not_allowed`）。而调度器（`deterministic-tool-scheduler.ts`）的顺序是**先 `decidePolicy`，再 `gate.decide`**：gate 一旦 deny 就直接失败，根本走不到 `needs_approval` 审批。

结果：政策层明明已经为 process 设计好了 `dangerous-host-access` 权限 + on-risk 审批，却被 gate 这一层挡住，MCP 写工具实际上永远不可用。这与业界（"添加即可用，写工具靠人工审批"）不一致。

## 决策

### 1. gate 层放开 process，交给 policy 层审批

`ProductionSideEffectSafetyGate.decide` 中：

- `none` / `read`：仍 `allow`（行为不变）；
- `process`：改为 `allow`，不再返回 `production_side_effect_not_allowed`。process 的权限判定与审批完全由 policy 层负责（`dangerous-host-access` + on-risk `needs_approval`）；
- `network`：**保持 `deny`（`production_side_effect_not_allowed`）**。当前没有任何 MCP 工具映射到 network（`sideEffect` 只可能是 `read` 或 `process`），保守保留 deny，并在注释里写明"待真实 network 工具出现后再评估"；
- `write`：行为完全不变（仍要求 durability ≥ process-crash + allowedWriteTools 白名单 + preimage 幂等保护），内置 `apply_patch` 的崩溃恢复幂等保护不受影响。

### 2. 分层职责

- **gate（side-effect-safety-gate.ts）**：只回答"这个副作用在本 durability 档位上是否具备崩溃恢复的幂等保证"——`write` 必须有 preimage + durability，`process` 放弃该保证、放行，`network` 无保证、关闭。
- **policy（domain/policy.ts）**：回答"这个副作用需要什么权限、是否要审批"——`process` → `dangerous-host-access` 权限，on-risk 下 `needs_approval`；untrusted / workspace-write 下 `permission_profile_insufficient` deny（不是 gate 层）。
- **scheduler（deterministic-tool-scheduler.ts）**：先 policy 后 gate 的顺序不变；gate 放行后，`needs_approval` 正常弹审批，approve 执行、deny 不执行。

### 3. 取舍：放弃 MCP 写工具的崩溃恢复幂等保证

`write` 工具靠 preimage 让"重复执行可被检测"从而在崩溃恢复时 fail closed；process 工具（子进程可能越过父进程存活、命令/请求没有 preimage）无法提供该保证。放开后：

- **接受**：崩溃恢复时（executionStarted 之后进程死亡）可能重复执行同一 MCP 写工具，恢复结果为 uncertain 且不自动重试（与 ADR-0010/0036 一致）。
- **兜底**：靠人工审批（on-risk 下每次 `dangerous-host-access` 都弹审批）约束写工具的触发面；审批记录绑定 canonical intent hash，保证"审的是要执行的那一次"。

### 4. 敏感工具名黑名单（保护凭据泄露，与 readOnly 无关）

在 `stdio-mcp-tool-source.ts` 的 catalog 构建处新增一个**注册期**黑名单：

- 匹配规则：工具名**大小写不敏感**地包含 `token` / `secret` / `credential` / `authorization` / `api_key` / `private_key`（`isSensitiveToolName`）；
- 命中即跳过：该工具不进入 router，`skippedCount` 计入；并记一条 warn（`mcp.tool.sensitive_name_skipped`），**只含工具名与固定 reason，绝不记描述/schema/路径/正文**（描述或 schema 本身可能夹带 secret）；
- 语义：**默认保护，无显式覆盖手段**。命中工具无法用 `readOnly` 或 per-server `tools` 白名单捞回（黑名单判断先于白名单）。已知 ardot 的 `get_editor_token` 属此类。

## 替代方案

- **继续由 gate 统一 deny 一切 process**：现状。与政策层已完成的 process 支持矛盾，MCP 写工具永远不可用。
- **给 process 引入类似 preimage 的幂等证明**：MCP 协议不提供命令/请求级别的 preimage，无法在不改协议的前提下实现；成本高且收益不确定，推迟。
- **在 gate 里内联 process 的权限判定**：把 policy 职责复制进 gate，破坏单一职责且导致两处判定漂移。
- **黑名单可显式覆盖（如 `allowSensitiveTools` 白名单）**：引入新的提权通道，增加凭据泄露面；当前无真实需求，故不提供覆盖手段。

## 后果

- 正面：非只读 MCP 工具在 `dangerous-host-access` 权限 + on-risk 下可用，靠人工审批兜底，与业界一致。
- 代价：放弃 MCP 写工具的崩溃恢复幂等保证，崩溃时可能重复执行；network 副作用仍被 gate 关闭。
- 敏感工具名黑名单默认生效，凭据泄露面下降；命中工具无法被配置捞回，需要时改代码（扩展/收紧黑名单）。
- 无新运行时依赖、无 jsonl/v1 / app-server 协议 / journal / golden 变化、无 storage schema 变化。

## 验证

- `test/application/tools/side-effect-safety-gate.test.ts`：process 在 none / os-crash 档位均 `allow`；network 仍 `deny`；write 行为不变。
- `test/application/tools/deterministic-tool-scheduler.test.ts`：process 工具在 `dangerous-host-access` + on-risk 下触发审批（approval.request 的 `summary.risk === "dangerous-host-access"`），approve 后执行、deny 后不执行；untrusted / workspace-write 下 policy 层 deny（`permission_profile_insufficient`）。
- `test/adapters/mcp/stdio-mcp-tool-source.test.ts`：`isSensitiveToolName` 大小写不敏感命中；敏感工具名在 readOnly + 白名单下仍被跳过（`skippedCount` 计入）、warn 只含工具名与 reason。
- `pnpm typecheck`、`pnpm vitest run` 全绿；`jsonl-v1-stream.jsonl`、`app-server-stream.ndjson`、`projection-schema-v1.json` 零 diff。

## 复审条件

- 出现真实 `network` 副作用工具时，重新评估 gate 是否放开 network，并补齐其幂等/审批语义。
- 崩溃恢复中实际观察到 MCP 写工具重复执行导致问题，且人工审批不足以兜底时，考虑协议级幂等证明或恢复期隔离。
- 黑名单误伤合法工具名（如 `tokenizer`）引发真实需求时，评估精确匹配（词边界/整词）或受限覆盖手段。
