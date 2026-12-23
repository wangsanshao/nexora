# Nexora 架构决策索引

> 本文件记录需要在实现前后固化的架构决策主题。ADR 应包含背景、决策、替代方案、后果和复审条件。当前不创建大量空 ADR 文件；进入相应阶段时再形成独立决策记录。

## 状态说明

- **Accepted**：正式 ADR 已落地并接受，实施必须遵循。
- **Proposed**：正式 ADR 草案已落地，但必须满足其中的验证门槛后才能接受。
- **已确定**：技术方案已经明确，实施前写入正式 ADR。
- **阶段验证**：方向已确定，但需要 spike 数据确认具体实现。
- **后续决策**：不阻塞当前阶段，在功能进入范围前处理。

## 决策列表

| 编号 | 主题 | 状态 | 落地阶段 | 核心结论 |
| --- | --- | --- | --- | --- |
| [ADR-0001](./adr/ADR-0001-single-public-package-and-private-testkit.md) | 单一公开包和 private testkit | Accepted | 0 | 首版只发布一个 npm CLI 包，不把内部边界过早拆成公共包 |
| [ADR-0002](./adr/ADR-0002-thread-actor-and-lifecycle.md) | Thread Actor 与生命周期层次 | Accepted | 1 | 持久生命周期与 runtime 分离；基础 actor、bounded mailbox、串行提交和已提交命令幂等已实现 |
| [ADR-0003](./adr/ADR-0003-four-data-kinds.md) | 四类数据分离 | Accepted | 1 | ModelItem、AgentItem、DurableRecord、CoreEvent 类型独立；reducer 只消费 DurableRecord |
| [ADR-0004](./adr/ADR-0004-identities-causation-and-sequences.md) | Command/Event/Record 标识和顺序 | Accepted | 1 | 独立 ID 与直接 causation/贯穿 correlation；activitySequence 与连续 recordSequence 分离 |
| [ADR-0005](./adr/ADR-0005-jsonl-source-and-sqlite-projection.md) | 分段 JSONL 事实源与 SQLite 投影 | Accepted | 0/4 | JSONL canonical、SQLite 可重建；production segments/rebuild 属阶段 4 |
| [ADR-0006](./adr/ADR-0006-openai-first-provider-port.md) | OpenAI-first Provider Port | Accepted | 0/2 | 六格 fake SSE 通过；第二 Provider 在 1.0 后验证抽象 |
| [ADR-0007](./adr/ADR-0007-immutable-step-snapshot.md) | 不可变 StepSnapshot | Accepted | 2 | shape/parser、actor 原子 capture、DurableRecord/replay revalidation 与 canonical hash verification 已实现 |
| [ADR-0008](./adr/ADR-0008-complete-response-before-tools.md) | 完整 response 后执行工具 | Accepted | 2 | bounded collector、normalizer、Actor/TurnTask loop 与 fake executable tool gate 已实现 |
| [ADR-0009](./adr/ADR-0009-tool-registry-snapshot-and-ordering.md) | Tool registry/spec 分离与并发顺序 | Accepted | 2/3 | ToolRegistry snapshot、visible spec hash、Zod input contract 与 deterministic fake scheduler 已实现 |
| ADR-0010 | 不确定副作用恢复 | 已确定 | 3/4 | executionStarted 后崩溃不自动重试，恢复为 uncertain |
| [ADR-0011](./adr/ADR-0011-node-only-sandbox-boundary.md) | Node-only sandbox 边界 | Accepted | 0/3 | 首版只承诺逻辑约束和审批，不宣称 OS sandbox |
| [ADR-0012](./adr/ADR-0012-abort-controller-cancellation-tree.md) | AbortController 取消树 | Accepted | 1/3 | 父子取消作用域；Turn task 回投 mailbox；interrupt、graceful stop 与 actor abort 分离 |
| [ADR-0013](./adr/ADR-0013-context-budget-and-compaction.md) | Context 预算与 Compaction | Accepted | 4 | 六格 contract 通过；head-drop/summarized/mid-turn/model_switch 与 context-limit 映射已实现 |
| [ADR-0014](./adr/ADR-0014-public-jsonl-and-journal-separation.md) | Public JSONL v1 与 Internal Journal 分离 | Accepted | 4/5 | 六格 contract 通过；独立 `jsonl/v1` 版本空间、allowlist DTO、有界 transport、显式 backpressure fault 与公开 export path |
| [ADR-0015](./adr/ADR-0015-agent-client-and-app-server.md) | AgentClient 和 stdio app-server | Accepted | 5 | 六格 CI 通过；AgentClient/TUI/headless/app-server 共用同一门面，app-server 首批方法与通知、golden fixture 已落地 |
| [ADR-0016](./adr/ADR-0016-jsonc-config-and-project-trust.md) | JSONC 配置分层、项目 Trust 与配置版本 | Accepted | 6 | 六层 JSONC/逐叶 origin/内容绑定 trust；项目不提权；版本错误与文档错误分离；发布前只有 v1、不做迁移 |
| [ADR-0017](./adr/ADR-0017-credential-storage.md) | 凭据存储与正式 Keychain adapter | Accepted | 0/6 | 注入/env 优先，失败不回退；macOS 走固定 `security` helper + opt-in，无 native 依赖；Linux/Windows 待矩阵验证 |
| [ADR-0018](./adr/ADR-0018-sqlite-driver-and-worker.md) | SQLite Driver 与 Worker | Accepted | 0/4 | 六格 contract/native clean-install 通过；首选 node:sqlite，未选 native 候选已移除 |
| [ADR-0019](./adr/ADR-0019-ink-tui.md) | Ink TUI | Accepted | 0/5 | 六格 CJK、无颜色、resize、Ctrl+C contract 通过；阶段 5 骨架已接入 transport，含 usage/context 面板、宽度/resize、delta 帧级合并与 esbuild 自足 bundle |
| ADR-0020 | 结构化命令与 Raw Shell 分离 | 已确定 | 3 | 默认 `program + args[]`；raw shell 是独立高风险工具 |
| [ADR-0021](./adr/ADR-0021-structured-patch.md) | 结构化 Patch 与 Partial Apply | Accepted | 0/3 | 六格预检/复检/partial contract 与 process-crash temp registry 通过；未授权 metadata loss fail closed |
| ADR-0022 | MCP 作为 ToolRouter Adapter | 已确定 | 7 | MCP 工具复用 schema、policy、approval、journal 和 cancellation |
| ADR-0023 | Skills 作为受限 Context | 后续决策 | 9 | Skills 只注入有界内容，不自动执行代码 |
| ADR-0024 | Out-of-process Plugins | 后续决策 | 9 | 禁止把任意插件 JS import 到主进程 |
| ADR-0025 | Native Sandbox Helper | 后续决策 | 9 | 作为版本化 ExecutionBackend 接入；不可用时 fail closed |
| [ADR-0026](./adr/ADR-0026-npm-supply-chain.md) | npm OIDC、Provenance 与供应链 | Accepted | 0/8 | 阶段 0 接受发布架构；阶段 6 落地元数据/provenance 显式门槛、tarball allowlist 与 SBOM 生成；OIDC 发布 workflow 仍属阶段 8 |
| [ADR-0027](./adr/ADR-0027-toolchain-baseline.md) | Node、TypeScript 与 pnpm 版本基线 | Accepted | 0 | Node >= 22.13.1；TypeScript 7.0.2；pnpm 11.24.0 |
| [ADR-0028](./adr/ADR-0028-public-protocol-compatibility.md) | 公共协议兼容策略与机器可读 schema | Accepted | 6 | 稳定 JSONL v1 与 experimental app-server 分离；schema 由声明表生成、`additionalProperties: false`；v1 内只增不减 |
| [ADR-0029](./adr/ADR-0029-thread-lock-and-fencing.md) | Thread Exclusive Lock 与 Fencing | Accepted | 0/4 | 六格 process-crash contract 通过；OS-crash durability 由 ADR-0031 的全局副作用 fail-closed 约束 |
| ADR-0030 | Artifact Store | 已确定 | 3/4 | 大输出外置；先 durable 再写 journal 引用，并实现引用追踪/GC/配额 |
| [ADR-0031](./adr/ADR-0031-durability-contract.md) | Durability Contract 与故障模型 | Accepted | 0/3/4 | 六格 process-crash contract 通过；阶段 6 开放 Tier P 下 preimage 校验的 `apply_patch`（三层显式开关），process/network 与 OS-crash 仍关闭 |
| [ADR-0032](./adr/ADR-0032-session-data-privacy.md) | Session Data Privacy | Accepted | 0/4 | journal/artifact 保存恢复内容；日志/遥测/公开协议单独脱敏，状态目录受保护 |
| [ADR-0033](./adr/ADR-0033-provider-reasoning-and-opaque-state.md) | Provider Reasoning 与 Opaque State | Accepted | 2/6 | response opaque payload 的 `outputJson` 校验、bounded collection、canonical opaque ModelItem/replay 已实现 |
| [ADR-0034](./adr/ADR-0034-audience-specific-event-projection.md) | Audience-specific Event Projection | Accepted | 2/5 | reducer、CoreEvent projector 与 machine-readable public draft DTO projector 已分离实现 |
| ADR-0035 | Canonical Intent Protocol | 已确定 | 3 | 版本化 canonical bytes、跨平台路径/环境规范和 SHA-256，approval 绑定该 hash |
| ADR-0036 | Process Cancellation Outcome | 已确定 | 3 | 仅确认进程树停止时标 cancelled；无法确认时标 uncertain 且不重试 |
| [ADR-0037](./adr/ADR-0037-token-estimation.md) | Token Estimate 与 Exact Usage 分离 | Accepted | 0/4 | 请求前 estimate 与 Provider exact usage 分离；未知 encoding 的 byte heuristic 不宣称绝对上界 |
| [ADR-0038](./adr/ADR-0038-session-retention-and-deletion.md) | Session Retention、删除与导出 | Accepted | 4 | 六格 contract 通过；marker-first 可重入删除、显式 gc 与导出过滤已实现 |
| [ADR-0039](./adr/ADR-0039-zero-dependency-openai-transport.md) | 零依赖 OpenAI Transport | Superseded by 0045 | 6 | 六格 CI 通过；自实现 `node:https` + 有界 SSE，重试留给 Turn 层。多 Provider 后传输改由官方 SDK 承担 |
| [ADR-0040](./adr/ADR-0040-image-input.md) | 图片输入 | Accepted | 6 | 只保存 artifact 引用不保存 base64；固定预算与结构检查（不解码像素）；CLI/app-server/TUI 三入口共用同一校验，超限复用 durable compaction |
| [ADR-0041](./adr/ADR-0041-local-structured-logs.md) | 本地结构化日志与受众脱敏 | Accepted | 6 | 自带 NDJSON sink 保持零依赖；默认关闭、invocation 级文件与硬上限；内容默认不记录，local-log/otel/doctor-bundle 三套投影 |
| [ADR-0042](./adr/ADR-0042-doctor-diagnostics-and-bundle.md) | Doctor 诊断与可分享 bundle | Accepted | 6 | 17 项只读检查；不打开 SQLite、不取锁、不 spawn；bundle 使用 doctor-bundle 投影、0600、有界 |
| [ADR-0043](./adr/ADR-0043-opt-in-otlp-telemetry.md) | 可选 OTLP 遥测导出 | Accepted | 6 | 自带 OTLP/HTTP JSON，无 SDK；复用 otel 属性白名单；默认关闭、有界缓冲、失败隔离、退出最多等 1.5s |
| [ADR-0044](./adr/ADR-0044-mcp-client-and-dependency-exception.md) | MCP 客户端与运行时依赖例外 | Accepted | 7 | SDK 1.32.2 + ajv 8.20.0；stdio/HTTP、单次 catalog、白名单、readOnly 断言、2020-12 校验、`mcp status`、mcp backend 进入 policy/approval；非只读工具受 durability 限制 |
| [ADR-0045](./adr/ADR-0045-sdk-provider-transports.md) | SDK 化的多 Provider 传输与配置驱动模型选择 | Accepted | 7/9 | `openai` 与 `@anthropic-ai/sdk` 承担传输，事件映射留在 adapter；三种 kind、per-Turn 解析、`/model` 选择器；依赖政策改为受控依赖集（+65 MB 安装体积）|
| [ADR-0048](./adr/ADR-0048-mcp-oauth-authorization.md) | MCP OAuth 授权（Streamable HTTP） | Proposed | 7 | 已在 loopback 假服务器上实现并通过测试，并完成基础真实联调（2026-12-18 ardot 腾讯 SSO + 本地 simple-auth）；**进阶真实环境场景未验证**（refresh 轮换/撤销/并发/step-up，验收清单见 ADR 内「真实环境验收清单」）；仅 HTTP；SDK `OAuthClientProvider`，授权码 + PKCE(S256)；`mcp login/logout` 与运行时分离（运行时只用已保存 token，缺失报 `mcp_auth_required`，不开浏览器；`logout` 仅清本地凭据、不撤销 token）；token 存 `0600` 文件 + 跨进程锁；`resource` 必带；不做 CIMD / client_credentials |
| [ADR-0049](./adr/ADR-0049-custom-commands.md) | 自定义命令（本地 markdown，展开为一条用户消息） | Proposed | 9 | Phase 1 已实现并在本地 macOS 验证（含 TUI 候选/`/help`/`/commands` 选择器与 `nexora commands list\|show`）；user（`~/.nexora/commands`）与 compat（`~/.codex/prompts`，默认开，`commands.codexPrompts` 可关，项目层禁止）；命令只是文本，不改 permission/approval/sandbox，无 shell/文件内联；无占位符时追加 `ARGUMENTS:`；项目层、`origin` 与 exec/app-server 留后续阶段，升 Accepted 待负责人确认产品取舍 |
| [ADR-0050](./adr/ADR-0050-context-fragment-control-plane.md) | 上下文 Fragment 控制面（Phase 0） | Proposed | 4 | Phase 0 已实现并通过定向测试，保留 Proposed 待负责人确认升 Accepted：运行时 snapshot 上限单一来源并在 storage v1 内上调（单记录 ≤ ~513 KiB）；fragment 与工具规格计入压缩预算、超限 fail closed；priority 升序 + key 稳定排序（仅捕获时）；Chat/Messages adapter 显式映射 fragment role；hash 不动，仅记录结论 |
| [ADR-0051](./adr/ADR-0051-context-assembler-rules.md) | ContextAssembler 与用户层规则文件注入（Phase 1） | Proposed | 4 | Phase 1 已实现并通过定向测试（含用户层 rules 目录 `~/.nexora/rules/*.md`），保留 Proposed 待负责人确认升 Accepted：Turn 级预解析并冻结规则 fragment；用户层 `~/.nexora/AGENTS.md`（key `rule:user:AGENTS.md`、role system、priority 100）；32 KiB 超限整条跳过不截断；项目层留后续与 trust 一起做 |
| [ADR-0052](./adr/ADR-0052-skills.md) | Skills 作为受限上下文（Phase 1：目录常驻 + 显式 `$name` 全文注入） | Proposed | 9 | Phase 1 已实现并通过定向测试，保留 Proposed 待负责人确认升 Accepted：一期只做用户层 `~/.nexora/skills/<name>/SKILL.md`；目录 fragment（key `skill:catalog`、role system、priority 200、8000 字符 name-first 裁剪）；显式 `$name`/`[$name](path)` 提及注入 `<skill>` 正文（priority 300、8000 字节 UTF-8 边界截断，排除环境变量名）；目录/全文计入预算超限 fail closed；项目层与隐式读文件留后续 |
| [ADR-0053](./adr/ADR-0053-mcp-write-approval.md) | 放开 MCP 写工具：process 副作用改走审批路径 | Proposed | 7 | gate 放开 process（放弃崩溃恢复幂等保证、靠人工审批兜底），network 仍 deny；policy 层 process→dangerous-host-access+on-risk 审批；敏感工具名黑名单（token/secret/credential/authorization/api_key/private_key，注册期跳过、只记工具名与 reason、无覆盖手段） |
| [ADR-0054](./adr/ADR-0054-tui-render-anti-flicker.md) | TUI 渲染防闪烁：增量 diff + 视口虚拟化 + 备用屏 | Accepted | 5 | `incrementalRendering`（行级 diff）+ transcript 按 `stdout.rows` 虚拟化（帧高恒低于终端，规避 overflow clearTerminal）+ 备用屏；不换 Ink 追平 ratatui 单元格级 diff；blink 200ms 采样与 resize/modal 的一次性全清经源码核实为最优，无必要改动 |
| [ADR-0055](./adr/ADR-0055-tui-architecture-positioning-and-cell-diff.md) | TUI 渲染架构定位：page CLI / Ink 路线与 cell 级 diff 差距 | Accepted | 5 | 定位为 page CLI 全屏 TUI、声明式 Ink/React、同族 Claude Code；三方案对比（Claude Code fork Ink cell 级 diff / Codex Ratatui / nexora stock Ink 行级 diff）；沉淀闪烁问题链与 stock Ink 行级 diff 的因果；结论短期维持 stock Ink、触发式 fork Ink、长期仅战略需要才换 Ratatui |
| [ADR-0056](./adr/ADR-0056-fork-ink-cell-diff.md) | Fork Ink 实现 cell 级 diff + 双缓冲 | Proposed | 5 | 已实现（`patches/ink@7.1.1.patch` 经 pnpm `patchedDependencies` 生效，`cell-diff.test.tsx` 等验证），保留 Proposed 待负责人确认升 Accepted：patch `ink@7.1.1` 的 `log-update.js`，加 `createCellDiff`（re-tokenize + frontFrame/backFrame 双缓冲 + 最小 SGR 过渡），`NEXORA_TUI_CELL_DIFF` 默认开、`=0` 回退 stock 行级 diff；不改 `ink.js`，`clearTerminal` 保留为真实 overflow 兜底 |
| [ADR-0057](./adr/ADR-0057-macos-apfs-os-crash-evidence.md) | macOS APFS 的 OS-crash 档证据（F_FULLFSYNC 语义 + 静态矩阵） | Accepted | 6 | 源码级追溯 Node `fsyncSync`/`fdatasyncSync` → libuv `uv__fs_fsync` → darwin `fcntl(F_FULLFSYNC)`（文件与目录 fd 同路径），Apple 文档定义 F_FULLFSYNC=flush 到永久存储；barrier 三要素（file/directory fsync + atomic rename）在 macOS 断电安全；`os-crash-evidence.ts` 静态矩阵只含 darwin+APFS(0x1a)，probe 命中即 `os-crash`；SIGKILL harness 是恢复路径证据、非 os-crash 证据，Linux 待 dm-flakey |
| [ADR-0058](./adr/ADR-0058-web-search.md) | 联网搜索能力架构——厂商原生优先 + 通用兜底 | Proposed | 9 | 三层架构（统一工具层 web_search/web_fetch + WebSearchBackend 抽象 + 厂商原生/通用兜底）；sideEffect 归 read + `--allow-web-search` 开关（或用户配置 `allowWebSearch: true`）+ 来源标注/URL 约束/成本上限/redaction。已落地多厂商：DeepSeek legacy active、tokenlink hosted、Kimi/GLM active（search+fetch）、StepFun active（search-only）、MiniMax hosted（Beta，openai-responses）；定向测试通过。剩余：Qwen/WSA、通用兜底（Tavily/Brave/SearXNG）、hosted citations/annotations 与 `pause_turn`、模型切换动态重路由；维持 Proposed 待负责人确认领受范围 |
| [ADR-0059](./adr/ADR-0059-terminal-text-selection-copy-and-links.md) | 终端文本选择、复制与链接打开 | Proposed | 9 | 已实现（2026-12-22 合入，与渲染/视口共用 `tui/transcript-rows.ts` 显示行模型；选择/复制/链接单测与 PTY 覆盖），保留 Proposed 待负责人确认升 Accepted：零依赖「选择/复制/链接打开」——复制双通道（系统命令优先 + OSC 52 兜底）；打开用 open/xdg-open/cmd start 且仅 http/https；键盘浏览模式（Ctrl+G，覆盖全部 entry）+ 鼠标拖选/右键复制；linkify 高亮 + OSC 8 超链接；完整 scrollback 保留仍未做 |
| [ADR-0060](./adr/ADR-0060-apply-patch-file-operations.md) | apply_patch 支持新建、删除、移动（重命名）文件 | Proposed | 3 | 已实现并完成定向验证（`node-apply-patch-tool.test.ts` 41 项 + `node-patch-temp-registry-ops.test.ts` 3 项通过；TUI 卡片/参数摘要与文档同步），保留 Proposed 待负责人确认升 Accepted：在 `{ changes: [...] }` 内新增 `op: "create"`（目标不存在、无 expectedSha256）、`op: "delete"` / `op: "move"`（需 expectedSha256，move 带 destinationPath 且目标不存在）；父目录必须已存在、禁止逃出 workspace；原子性/回滚/durability 延续 ADR-0021/0031（非事务、best-effort 回滚、父目录 sync、三层显式开关与 metadata-loss 审批不变） |
| [ADR-0061](./adr/ADR-0061-computer-use.md) | Computer Use：受控单窗口 GUI 验证 | Proposed | 10 | 2026-12-23 刚规划，未实现、未实机验收（不阻塞 1.0）：默认关闭；先验证工具截图回传（fake backend + OpenAI Responses 契约），再接 macOS 进程外 helper；完整响应后逐次审批，窗口与帧复检，不确定动作不重试，不引入实时执行 |

## 阶段 2 当前实施状态

当前已实现 `JsonValue`、`StepSnapshot`、actor 原子 capture 与 Snapshot DurableRecord/replay revalidation、canonical hash producer/verification、`ModelRequest`、Provider-neutral event/error、scripted fake、bounded response collector/completion validation、OpenAI fixture adapter、ContextManager、ToolRegistry/scheduler、collector 的 actor/loop 接入、canonical tool/opaque records、machine-readable public draft DTO projector 和 fake-only model-tool loop。ADR-0007、0008、0009、0033、0034 已满足阶段 2 验证门槛并标记 Accepted；阶段 2 仍不是 Alpha。

## ADR 编写模板

```markdown
# ADR-NNNN：标题

## 状态

Proposed / Accepted / Superseded / Deprecated

## 背景

需要解决的问题、约束和当前证据。

## 决策

明确说明选择什么，以及关键不变量。

## 替代方案

列出认真考虑过的方案和未采用原因。

## 后果

正面影响、代价、迁移成本和运维影响。

## 验证

需要哪些测试、指标或 spike 证明决策成立。

## 复审条件

什么事实变化后需要重新评估。
```

## 第一批必须形成正式 ADR 的顺序

阶段 0：

1. ADR-0001 单一公开包。
2. ADR-0005 JSONL + SQLite。
3. ADR-0011 Sandbox 边界。
4. ADR-0017 凭据存储。
5. ADR-0018 SQLite Worker。
6. ADR-0019 Ink TUI。
7. ADR-0021 Patch。
8. ADR-0026 发布与供应链。
9. ADR-0027 工具链版本。
10. ADR-0029 Thread Lock/Fencing。
11. ADR-0031 Durability Contract。
12. ADR-0032 Session Data Privacy。

阶段 1～2：

1. ADR-0002 Thread Actor。
2. ADR-0003 四类数据。
3. ADR-0004 ID 和 sequence。
4. ADR-0006 Provider Port。
5. ADR-0007 StepSnapshot。
6. ADR-0008 完整 response 后执行工具。
7. ADR-0009 Tool 并发顺序。
8. ADR-0012 Cancellation Tree。
9. ADR-0033 Provider Reasoning/Opaque State。
10. ADR-0034 Audience-specific Event Projection。

阶段 3～5：

1. ADR-0010 不确定副作用恢复。
2. ADR-0013 Context/Compaction。
3. ADR-0014 Public JSONL 与 Journal 分离。
4. ADR-0015 AgentClient/App-server。
5. ADR-0016 Config/Trust。
6. ADR-0020 Command/Shell 分离。
7. ADR-0028 Protocol Compatibility。
8. ADR-0030 Artifact Store。
9. ADR-0035 Canonical Intent Protocol。
10. ADR-0036 Process Cancellation Outcome。
