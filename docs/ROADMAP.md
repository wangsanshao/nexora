# Nexora 分阶段实施路线图

> 本路线图以生产级 Coding Agent CLI 为目标。阶段 2 的最小 Agent 闭环只是架构验证，不代表产品完成。

> 文档导航：[STATUS.md](./STATUS.md)（当前状态快照）· [CHANGELOG.md](./CHANGELOG.md)（变更历史）· [ADR_INDEX.md](./ADR_INDEX.md)（架构决策索引）

## 1. 阶段总览

| 阶段 | 名称 | 主要结果 | 发布状态 |
| --- | --- | --- | --- |
| 0 | 技术风险关闭与 ADR 基线 | 关键选型可行、架构边界固定 | 不发布 |
| 1 | 领域内核与 Thread Actor | 确定性状态机和事件内核 | 不发布 |
| 2 | 最小端到端闭环验证 | OpenAI → Tool → OpenAI 跑通 | 开发预览 |
| 3 | 生产工具、安全与取消 | 可受控地执行真实副作用 | 开发预览 |
| 4 | 持久化、恢复与 Context 治理 | 可长期运行和崩溃恢复 | Pre-Alpha |
| 5 | 产品 Surface | TUI、headless、JSONL、app-server | Pre-Alpha |
| 6 | OpenAI 完整化与运维 | 内部持续使用版本 | Alpha |
| 7 | MCP 扩展 | 外部工具生态 | Beta |
| 8 | 稳定化与正式发布 | 兼容面冻结、跨平台发布 | RC → 1.0 |
| 9 | 后续增强 | 第二 Provider、Skills、Plugins、原生 sandbox | 1.x |
| 10 | [Computer Use](./adr/ADR-0061-computer-use.md) | 受控单窗口 GUI 验证、工具回图与可恢复的动作记录 | 1.0 后，experimental |

## 2. 全阶段质量门槛

任何阶段都必须遵守：

1. 新的状态变化有 reducer 和状态机测试。
2. 新的副作用有 policy、approval、cancellation 和 durable output。
3. 新的外部输入有运行时 schema 校验和大小限制。
4. 新的后台任务有 owner、AbortSignal 和 shutdown。
5. 新的公共事件有版本化 Schema 和 golden fixture。
6. 新的上下文内容有硬上限。
7. 新的敏感数据经过中央 redaction。
8. 阶段退出条件未满足时，不以功能数量代替质量门槛。

---

## 阶段 0：技术风险关闭与 ADR 基线

> 状态：完成（2026-08-28）
>
> 已完成：关键选型可行性已验证，架构边界、Threat Model、三平台 CI 矩阵与 ADR 基线固定。
>
> 剩余：无（决策与证据见 [STAGE_0_STATUS.md](./STAGE_0_STATUS.md)）。

### 目标

验证所有可能推翻 npm 分发、跨平台运行或核心架构的技术风险。

### 依赖

无。

### 交付

- Node.js 最低版本固定为 22.13.1，并同时确定当前 LTS 的验证矩阵；ESM、TypeScript、pnpm 版本固定。
- npm 包名检查，确定 package name 和 `nexora` bin。
- 初始 workspace 和 CI 方案，但不开始业务实现。
- SQLite、Ink、OpenAI、Execa、Thread exclusive lock/fencing、Patch 六个阻塞性 spike。
- 文件/目录同步、rename 和 artifact 引用顺序的 durability spike。
- OS keychain、tokenizer 和系统 `rg` 的 timeboxed spike。
- 首版 Threat Model，明确同机进程、文件系统、host process 和网络边界。
- 初始 ADR 结论。
- macOS、Linux、Windows CI 矩阵。
- sandbox 降级文案和安全承诺。

### 退出条件

- 不存在会推翻整体架构的未决 native dependency。
- SQLite、Ink、OpenAI、Execa 在目标矩阵可行。
- TypeScript 版本和生态兼容性确认。
- 纯 Node sandbox 能力边界已明确，不存在虚假安全承诺。
- Threat Model 在第一次真实副作用前完成。
- journal/artifact durability contract 和 lock/fencing 策略已验证。
- 阻塞 ADR 已批准。

---

## 阶段 1：领域内核与 Thread Actor

> 状态：完成（2026-09-01）
>
> 已完成：纯领域 reducer、事件投影、内存 Journal/ProjectionStore、bounded mailbox、Thread actor、串行提交、幂等、取消树与 interrupt/steer/recover 语义。
>
> 剩余：无（实现细节见 [STAGE_1_IMPLEMENTATION.md](./STAGE_1_IMPLEMENTATION.md)）。

### 目标

建立不依赖真实模型、工具、数据库和 UI 的确定性 Agent kernel。

### 依赖

阶段 0。

### 交付

- Thread、Turn、Sampling Step、ModelItem、AgentItem。
- Command/Event/DurableRecord envelope。
- Thread actor、supervisor，以及作为 bounded AsyncQueue 实现的有界 mailbox。
- AbortController cancellation tree。
- 内存 Journal 和 ProjectionStore。
- 纯 reducer 和 invariant checker。
- fake Turn task、fake clock、deterministic IDs；fake model/tool 闭环从阶段 2 开始。
- interrupt、steer、resume、recover 的领域语义。

### 退出条件

- 同一 record 序列重复 replay 得到完全相同状态。
- 100% Thread 状态变化由 actor 驱动。
- 非法状态转换、sequence 空洞和重复 terminal event 被测试拦截。
- domain 不依赖 Provider、TUI、SQLite 和日志实现。

---

## 阶段 2：最小端到端闭环验证

> 状态：完成（2026-09-26）
>
> 已完成：`用户 → 模型 → 工具 → 模型 → 最终回答` 端到端闭环（StepSnapshot、Provider-neutral event、bounded collector、ContextManager、ToolRegistry/Router、Zod 校验、fake 工具、deterministic scheduler、OpenAI fixture adapter、最小 JSONL、public DTO、`nexora exec --fake`）。
>
> 剩余：无。本阶段只是验证里程碑，不是 Alpha；真实副作用、production durability barrier、完整 recovery 与稳定 public JSONL 留后续阶段。

### 目标

证明 `用户 → 模型 → 工具 → 模型 → 最终回答` 的完整架构可行。

### 依赖

阶段 1。

### 交付

- OpenAI Responses 最小 adapter，含 reasoning summary 与同 Provider continuation 所需 opaque state 的安全类型隔离。
- 已实现 Provider-neutral `ModelRequest`/`ModelStreamEvent`、严格 `ModelRequestLimits`（含 `outputJson`），以及 bounded `CompletedModelResponse` collector/completion gate：严格 runtime-neutral event parsing、completion/protocol validation、稳定 `ModelProviderError` 分类、AbortSignal 转发与非阻塞 best-effort iterator cleanup；其 deep-frozen 结果仍是 noncanonical 中间值，不授权工具执行。
- StepSnapshot。
- ContextManager 基础实现。
- ToolRegistry 与 ToolRouter snapshot，以及只承载无副作用 fake tools 的最小 deterministic scheduler。
- Zod 工具输入校验。
- 内存虚拟文件系统上的 fake `read_file` 工具。
- 完全无真实文件、进程、网络副作用的 fake tool。
- 最小 JSONL journal 仅用于验证记录模型，不作为真实副作用的 durability 基础。
- 首次落盘前创建当前用户独享的 state 目录，设置 Windows ACL、拒绝路径 symlink，并对已知 credential 字段执行 canonical-storage redaction。
- 开发预览提供 Thread 删除和最小 retention 行为。
- 开发版 `nexora exec`。
- 从 internal CoreEvent 显式投影的 machine-readable public DTO 草案；local plain exec 使用独立受众。

### 退出条件

- model→tool→model 的端到端闭环稳定通过。
- 任意合法前缀中每个 tool call 至多一个 terminal output；writer 健康且工具批次成功收敛时恰好一个。
- Provider SDK 类型停留在 adapter。
- 模型 response 未完成时不会执行工具。
- 本阶段没有真实工具副作用；默认测试不访问真实文件、进程或外部系统。
- 可选 live OpenAI smoke 仅产生明确授权的模型 API 网络请求和计费，不执行任何模型提出的副作用工具。

---

## 阶段 3：生产工具、安全与取消

> 状态：完成（2026-10-21）
>
> 已完成：真实 file/process 副作用受控执行（durability barrier、lock/fencing、`executionStarted → barrier → execute → output → barrier` 协议、uncertain recovery、artifact store、PolicyEngine、ApprovalBroker、canonical intent hash、真实工具与 Execa backend、SIGINT 语义）。
>
> 剩余：无（完整 stale repair UX 留阶段 4；OS-crash/断电级 durability 证据留后续阶段）。

### 目标

让 Nexora 可以受控地执行真实的文件和进程副作用。

### 依赖

阶段 2，以及阶段 0 已批准的 Threat Model、durability contract、exclusive lock/fencing 和 patch 安全结论。

### 交付

- production journal writer 和经过阶段 0 验证的 durability barrier。
- 最小 Thread exclusive lock/fencing 的运行时 enforcement；完整 stale repair UX 留到阶段 4。
- `executionStarted`/terminal output 协议与 uncertain recovery 最小实现。
- 最小 durable artifact store；严格遵守 artifact 先 durable、journal 后引用，并具备单 artifact 上限、全局紧急配额、磁盘余量保护和启动 orphan 扫描。
- 将阶段 2 的 secure state-directory 前置条件扩展到 production journal writer、artifact store 和所有真实副作用相关 session data；不重复宣称首次实现。
- PolicyEngine。
- ApprovalBroker 和 approval lifecycle。
- versioned canonical intent protocol/hash，定义 key 顺序、UTF-8/Unicode、数字、Windows 路径/环境变量规范，绑定工具版本、参数、cwd/realpath、preimage、policy/backend revision。
- Permission profile 与 approval mode。
- `read_file`、`list_files`、`search_text`、`apply_patch`、`exec`。
- 将阶段 2 的最小 deterministic scheduler 升级为接入 policy、approval 和真实 backend 的 production parallel-safe/exclusive scheduler。
- Execa process backend。
- tool timeout、output cap。
- workspace root、realpath、symlink/junction、hard-link alias、文件类型与 metadata 检查；workspace-only 的内容读取和修改默认拒绝 `nlink > 1`。
- structured command 与 raw shell 分离。
- 所有 host process 均按 `dangerous-host-access` 处理。
- degraded sandbox 状态和提示。
- SIGINT：第一次 interrupt，第二次 shutdown。

### 退出条件

- 所有副作用统一经过 schema、policy、approval、backend、persistence。
- 所有副作用发生前，intent 和 `executionStarted` 已通过文件级 durability barrier。
- Thread exclusive lock/fencing 已在运行时强制执行，不能出现双 writer。
- 阶段 2 已建立的 state 目录权限、ACL、symlink 防护和已知凭据 guard 持续覆盖 production writer、artifact 与全部真实副作用相关 session data。
- crash 后 uncertain 副作用不会自动重放。
- approval wait、模型、工具和子进程均可被同一 Turn signal 取消。
- 不存在绕过 ToolRouter 的文件或命令修改入口。
- `workspace-write` 仅适用于自有 file backend；所有 host process 按完整主机权限提示和审批。
- UI 和文档没有把 host execution 描述成 sandbox。

---

## 阶段 4：持久化、恢复与 Context 治理

> 状态：完成（2026-10-29）
>
> 已完成：manifest + 有界 segments、完整 lock/fencing、artifact GC/保留期、SQLite 投影、schema migration/rebuild、thread resume/archive、orphaned Turn 检测、uncertain recovery、token estimator、Context normalization、compaction checkpoint。
>
> 剩余：无。

### 目标

从可运行原型升级为可以长期使用、崩溃恢复和管理长上下文的 Agent runtime。

### 依赖

阶段 3。

### 交付

- 将逻辑 per-thread journal 扩展为 manifest + 有界 segments。
- segment rotation、checksum、manifest 原子更新和归档。
- 单 writer、有界队列、persist/barrier/shutdown ack 的完整化。
- 完整化 Thread lock/fencing：heartbeat、stale takeover 或 fail-closed repair UX、诊断和崩溃清理。
- artifact 引用追踪、完整 GC、保留期、归档和长期容量配额。
- Thread/session data 的删除、导出和 retention；覆盖 journal、artifact、SQLite、WAL、SHM、migration/corruption backup。
- 阶段 0 选定的 SQLite projection worker。
- schema migration、watermark、rebuild。
- thread list/read/resume/archive。
- orphaned Turn 检测。
- uncertain tool output 和 recover 流程。
- token estimator 与 exact usage 分离。
- Context normalization。
- pre-turn/mid-turn compaction checkpoint。
- model switch/context limit 处理。

### 退出条件

- 任意已 barrier-confirmed record 可在声明支持的故障模型内恢复。
- SQLite 可随时删除重建。
- 恢复不会自动重放 uncertain 副作用。
- segment/manifest 方案满足约定的启动和 rebuild 性能上限。
- artifact 无永久 orphan，并有引用、GC、保留和配额测试。
- context、item、tool output、artifact 和扫描均有硬上限。
- Compaction checkpoint 未完整持久化前不会被使用。

---

## 阶段 5：产品 Surface

> 状态：完成（2026-11-02）
>
> 已完成：同一 AgentClient 上 TUI、headless `exec`、`jsonl/v1`、experimental app-server 三种入口统一（含 doctor/config/auth status 骨架、稳定 exit code 候选、真实 PTY 验收）。
>
> 剩余：无。

### 目标

在同一 AgentClient 上建立交互、自动化和外部协议三种入口。

### 依赖

阶段 4。

### 交付

- AgentClient。
- InProcessTransport。
- 正式候选 `nexora exec`。
- stable-candidate public JSONL v1，使用独立 `jsonl/v1` 版本空间。
- Ink TUI。
- experimental stdio app-server，使用独立 experimental 版本空间，不共享 JSONL 的稳定承诺。
- threads/auth/config/doctor 命令骨架。
- JSONL 与 app-server 各自独立的 schema fixtures。
- 稳定 exit code 候选。
- stdout/stderr 隔离。
- event backpressure、delta coalescing，以及 terminal/durable event 拥塞时显式 fault/断开/resync；不承诺慢消费者、断连或进程崩溃下绝对无损。

### 退出条件

- TUI、exec、app-server 共用 AgentClient。
- TUI 不引用核心 Thread、ToolRouter、Provider 或 SQLite。
- JSONL stdout 只有合法协议行。
- 慢 UI 不阻塞核心 request/response 和 durable writer。

---

## 阶段 6：OpenAI 完整化、配置与运维

> 状态：进行中（2026-11-04）
>
> 已完成：OpenAI 真实传输、usage/retry/structured output/图片输入、六层 JSONC 配置与 CredentialProvider、产品入口统一、结构化日志、完整 doctor、OTel 遥测、协议 schema、Keychain、pack/provenance、Tier P 写工具、MCP 全套接入（stdio/HTTP/校验/白名单/policy/取消/断流恢复/catalog 刷新/配置迁入）、受控依赖集（逐批见 [CHANGELOG.md](./CHANGELOG.md)）。
>
> 剩余：Alpha 退出条件尚未正式验收（内部团队可持续用于真实仓库、无未解决 P0）；OS-crash/断电级 durability 证据部分落地（macOS APFS 已获 os-crash 档，见 ADR-0057；Linux 待 dm-flakey，Windows 仍无目录同步原语）；真实厂商 live smoke 待补（OpenAI/Anthropic；Kimi/GLM/StepFun/MiniMax Beta 待测）；发布门槛留阶段 8。

### 目标

补齐 OpenAI 能力和生产运维，进入 Alpha。

### 依赖

阶段 5。

### 交付

- OpenAI reasoning summary、Provider opaque state、image input、structured output。
- usage、cached tokens、service tier、request ID。
- retry budget 和错误分类。
- JSONC config layering、origin、trust、migration。
- CredentialProvider 和 OS keychain 结论。
- 本地结构化日志（自带 NDJSON，ADR-0041），以及覆盖日志、公开 JSONL、OTel 和 doctor bundle 的 audience-aware redaction；canonical storage 的已知凭据脱敏已在更早阶段启用。
- OTel traces/metrics opt-in。
- 完整 `nexora doctor`。
- npm pack、provenance 和 install smoke pipeline。
- config/protocol schema 生成。

### 退出条件

- 内部团队可持续用于真实仓库。
- 无未解决的持久性、安全和协议 P0。
- OpenAI 主要 Agent 能力有 fixture contract tests。
- doctor 能定位常见安装、配置、凭据和存储问题。

---

## 阶段 7：MCP 扩展

> 状态：进行中（2026-11-05）
>
> 已完成：Responses 传输迁移到 SDK、配置 v3 + ProviderRegistry、per-Turn 模型解析、openai-chat 与 anthropic-messages 适配器、TUI `/model` 选择器与持久化、per-provider 凭据、可组合状态行、DeepSeek thinking 续接、MCP doctor、MCP OAuth 基础联调（ardot 腾讯 SSO + 本地 simple-auth，见 ADR-0048 联调记录）、DeepSeek live smoke（逐批见 [CHANGELOG.md](./CHANGELOG.md)）；0.0.1-beta.4 已发布（后续版本需 bump + Release 预检）。
>
> 剩余：MCP OAuth 进阶场景未实测（refresh 轮换/撤销/并发/step-up，ADR-0048 仍 Proposed）；未对接真实第三方 MCP server；Beta 退出条件已形成验收证据（见 [STAGE_7_MCP_EXIT_EVIDENCE.md](./STAGE_7_MCP_EXIT_EVIDENCE.md)），journal/redaction 端到端与真实环境项仍为缺口。

### 目标

证明统一工具、安全、持久化和 Context 抽象可以承载外部工具生态。

> 1.0 定位：MCP 不纳入 1.0 stable 兼容面，标记为 experimental（与 app-server 一致）；1.0 发布后通过独立 ADR 决定何时提升为 stable。核心 Agent 能力不依赖 MCP。

### 依赖

阶段 6；ToolRouter、CoreEvent 和 approval API 已冻结候选。

### 交付

- 官方 MCP TypeScript SDK v2 adapter。
- stdio transport。
- Streamable HTTP。
- required/optional server。
- startup/tool timeout。
- catalog snapshot 和 revision。
- Ajv 2020 schema validation。
- namespace 和 collision policy。
- MCP policy/approval。
- output cap、cancel、故障隔离（不重连）与握手重试。
- MCP doctor/status。
- MCP OAuth（ADR-0048，Proposed）：**已在 loopback 假服务器上实现并通过测试，并完成基础真实联调（ardot 腾讯 SSO + 本地 simple-auth）；进阶真实环境场景（refresh 轮换/撤销/并发/step-up）仍未验证**。HTTP 传输的授权码 + PKCE 授权，`nexora mcp login/logout <server>` 与运行时分离（`logout` 仅清除本地凭据，不撤销 token），token 文件 + 跨进程锁，固定码 `mcp_auth_required` / `mcp_scope_insufficient` / `mcp_oauth_failed`；`client_credentials`/`private_key_jwt` 与 Client ID Metadata Document 列为后续阶段。接受（Accepted）前需完成 ADR-0048「真实环境验收清单」并修订 ADR-0017 / TECHNICAL_DESIGN §14.2。

### 退出条件

> 验收证据与缺口见 [STAGE_7_MCP_EXIT_EVIDENCE.md](./STAGE_7_MCP_EXIT_EVIDENCE.md)。

- MCP 不绕过 ToolRouter、policy、approval、journal 和 redaction。
- MCP server 故障不破坏 Thread actor。
- catalog/schema/output 有硬上限。
- required/optional server 行为可预测。

---

## 阶段 8：稳定化与正式发布

> 状态：进行中（beta 阶段已发布）
>
> 已完成：0.0.1-beta.1～beta.5 已在 npm 发布（2026-12-18～2026-12-23）；兼容面盘点与 migration/rollback 内存演练已落地（[STAGE_8_COMPAT_FREEZE.md](./STAGE_8_COMPAT_FREEZE.md)、[STAGE_8_MIGRATION_ROLLBACK.md](./STAGE_8_MIGRATION_ROLLBACK.md)）；前置的 pack/provenance/SBOM 与受控依赖集门槛已在阶段 6 落地。
>
> 剩余：写盘级迁移与真实版本迁移（config `schemaVersion` 一直为 1，beta.1 之后仅新增可选字段 `webSearch`、`allowWebSearch`）、兼容面冻结决策项、发布和回滚流程、provenance 可验证性与 SBOM 归档、支持矩阵、benchmark baseline 及其余交付与退出条件（见下）。

### 目标

冻结兼容面，完成安全、恢复、性能和发布验证。

### 依赖

阶段 7。若 MCP 未达到门槛，可从 1.0 stable 范围移除，但不能降低核心质量。

### 交付

- JSONL v1 stable。
- CLI flags 和 exit codes stable。
- app-server 继续保持 experimental，不纳入 1.0 稳定兼容面；后续通过独立 ADR 决定何时提升为 stable v1。
- storage/config migration 和 rollback（已落地内存迁移链框架与构造 fixture 的 rollback 演练；写盘迁移与真实版本迁移未做）。
- 对阶段 0 Threat Model 的 1.0 最终复审和安全评估。
- Sandbox boundary 文档。
- Recovery runbook。
- 发布和回滚流程。
- npm provenance、SBOM 和支持矩阵。
- benchmark baseline。
- known limitations。

### 退出条件

- JSONL v1 stable：兼容面冻结，公开协议线不再变更。
- storage/config migration 与 rollback 演练完成（内存迁移/回滚/hash 完整性演练已完成；写盘级迁移与真实版本迁移仍为缺口）。
- 发布和回滚流程就绪。
- npm provenance 可验证，SBOM 归档完整。
- 零未解决 P0/P1 durability、安全和协议问题。
- 所有公开兼容面有 golden fixture。
- 安装、运行、恢复、升级和卸载在支持平台可复现。

---

## 阶段 9：1.0 后增强

> 状态：部分提前
>
> 已完成（提前）：第二 Provider 抽象已通过 openai-chat/anthropic-messages 适配器、多 Provider 配置与 TUI `/model` 选择器/持久化提前验证；并已提前落地 Web Search 多厂商（ADR-0058：DeepSeek legacy、tokenlink hosted、Kimi/GLM/StepFun active、MiniMax hosted Beta）、自定义命令 Phase 1（ADR-0049，含 `/commands` picker）、用户规则文件与 Skills Phase 1（ADR-0051/0052）、TUI 选择/复制/链接（ADR-0059）、完整历史/显示行滚动与输入区占位/ghost 候选（见 [CHANGELOG.md](./CHANGELOG.md)）。
>
> 剩余：out-of-process Plugins、native sandbox helper、PTY 与长进程 session tool、app-server daemon/HTTP、多 Agent、远程执行与云同步；Web Search 的 Qwen/WSA、通用兜底（Tavily/Brave/SearXNG）、hosted citations/`pause_turn` 与模型切换动态重路由。

### 建议顺序

1. 第二 Provider，用真实实现验证 Provider 抽象。
2. Skills，作为受限 Context 内容。
3. out-of-process Plugins。
4. native sandbox helper。
5. PTY 和长进程 session tool。
6. app-server daemon/HTTP。
7. 多 Agent。
8. 远程执行和云同步。

### 约束

每项增强必须复用现有：

- Thread actor。
- Command/Event。
- StepSnapshot。
- ToolRouter。
- policy/approval。
- journal/reducer。
- ContextFragment。
- cancellation tree。
- observability。

---

## 阶段 10：Computer Use

> 状态：未启动（2026-12-23 刚规划）。设计见 [ADR-0061：受控单窗口 GUI 验证](./adr/ADR-0061-computer-use.md)（Proposed）。不阻塞 1.0。

### 目标

让 Nexora 在用户授权的测试窗口内执行「观察 → 操作 → 再观察」，用操作后的界面验证代码修改效果。首版面向 macOS 交互式 TUI，默认关闭。不含实时音视频、跨应用或无人值守控制。

### 依赖

复用阶段 3–6 的工具调度、审批、取消、artifact、恢复、图片输入及 Provider 适配。沿用阶段 9 的进程外扩展边界，不依赖通用多 Agent 或远程执行完成。

### 交付

1. **10.1 工具回图验证**：fake backend、工具图片引用与预算、OpenAI Responses 契约及受控 live 验证。先证明模型能读取工具返回的图片，再开放真实桌面操作。
2. **10.2 单窗口执行**：`ComputerUseBackend`、版本化 macOS helper、`computer_observe` / `computer_act`、显式授权、逐次审批及窗口和帧复检。
3. **10.3 恢复与实机验收**：撤销与接管、故障注入、截图隐私与生命周期验证、测试应用正反例及脱敏验收记录。

### 退出条件

- 工具图片和调用正确配对；无授权、预算超限或能力不匹配时不上传，不回退到全屏操作。
- 实机完成设置页主题切换并与测试应用独立断言一致；点击无效时不得报告验证通过。
- 响应不完整、审批拒绝、窗口变化或取消后不派发新动作；崩溃后不自动重放结果未知的操作。
- 旧会话可恢复；截图引用可回收，公开协议、日志和诊断不泄露图片或输入正文。完成 ADR-0061 评审后方可退出。

---

## 3. 跨阶段测试矩阵

| 测试 | 每个 PR | Nightly | Release |
| --- | ---: | ---: | ---: |
| Unit/Property | 是 | 是 | 是 |
| OpenAI fixtures | 是 | 是 | 是 |
| JSONL replay/recovery | 是 | 是 | 是 |
| SQLite migration/rebuild | 是 | 是 | 是 |
| Process cancellation | 核心场景 | 全矩阵 | 全矩阵 |
| File/Patch security | 是 | 是 | 是 |
| TUI snapshots | 是 | 是 | 是 |
| JSONL/App-server contract | 是 | 是 | 是 |
| npm pack/install | Linux 主矩阵 | 三平台 | 三平台全矩阵 |
| Crash fault injection | 关键窗口 | 全窗口 | 全窗口 |
| Live OpenAI | 否 | 可选 | RC 受保护执行 |
| MCP malicious fixtures | 阶段 7 后 | 是 | 是 |
| Soak/Performance | 否 | 是 | 是 |

## 4. 风险处置优先级

任何阶段发现以下问题时，应停止新增功能并先修复：

1. durability barrier 后仍丢失记录。
2. 同一副作用被自动执行两次。
3. 自有 file backend 越过授权路径，或未经 policy/approval 执行命令。
4. secret 进入日志、公开 JSONL 或诊断包；已知凭据字段未经脱敏进入 canonical session storage。
5. cancellation 后仍有未知后台进程长期运行。
6. SQLite 投影领先 journal。
7. Context 或队列无界增长。
8. 公共 JSONL 输出被日志污染。
9. migration 破坏旧会话。
10. TUI 与 headless 使用不同业务路径。
