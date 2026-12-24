# Nexora 项目状态

> 维护：每次合入后刷新。本文件是"当前在哪"的一页纸快照；路线图见 [ROADMAP.md](./ROADMAP.md)，变更历史见 [CHANGELOG.md](./CHANGELOG.md)，架构决策见 [ADR_INDEX.md](./ADR_INDEX.md)。

> 更新时间：2026-12-23（对齐 `main` `9dcffa8`；0.0.1-beta.1～beta.5 已于 2026-12-18～2026-12-23 在 npm 发布，当前含多厂商 Web Search 与 ADR-0061 阶段 10 规划）

## 阶段矩阵

| 阶段 | 状态 | 剩余 |
| --- | --- | --- |
| 0 技术风险关闭与 ADR 基线 | 完成 | 无 |
| 1 领域内核与 Thread Actor | 完成 | 无 |
| 2 最小端到端闭环验证 | 完成 | 无 |
| 3 生产工具、安全与取消 | 完成 | 无 |
| 4 持久化、恢复与 Context 治理 | 完成 | 无 |
| 5 产品 Surface | 完成 | 无 |
| 6 OpenAI 完整化与运维 | 进行中 | Alpha 验收未开展（代码侧已就绪：fixture contract tests、doctor、macOS APFS os-crash 档均已落地）；Linux/Windows durability 证据、真实厂商 live smoke（OpenAI/Anthropic）待补 |
| 7 MCP 扩展 | 进行中 | 1.0 标 experimental（不纳入 stable 兼容面）；MCP OAuth 基础联调已完成（ardot 腾讯 SSO + simple-auth，ADR-0048），进阶场景（refresh 轮换/撤销/并发/step-up）待实测；未对接真实第三方 MCP server |
| 8 稳定化与正式发布 | 进行中 | 0.0.1-beta.1～beta.5 已在 npm 发布（beta 阶段）；已完成兼容面盘点与 migration/rollback 内存演练（见 STAGE_8_* 文档）。剩余：写盘级/真实版本迁移、兼容面冻结决策项、发布与回滚流程、provenance/SBOM 归档、支持矩阵、benchmark baseline 等全部退出条件 |
| 9 后续增强 | 部分提前 | 已提前落地：多 Provider（ADR-0045）、Web Search 多厂商（ADR-0058：DeepSeek legacy / tokenlink hosted / Kimi、GLM、StepFun active / MiniMax hosted Beta）、自定义命令 Phase 1（ADR-0049，含 `/commands` picker）、用户规则文件与 Skills Phase 1（ADR-0051/0052）、TUI 选择/复制/链接（ADR-0059）、TUI 完整历史/显示行滚动/`/model` 持久化/输入区占位与 ghost 候选；剩余：Plugins、native sandbox、PTY、app-server daemon、多 Agent、远程执行、WSA/Qwen/通用兜底 |
| 10 Computer Use | 未启动（刚规划） | [ADR-0061](./adr/ADR-0061-computer-use.md)（Proposed，不阻塞 1.0）：工具回图验证、macOS 单窗口操作、审批与故障恢复验收 |

## 近期工作

最近代表性提交主题（`main`，非 merge，除 HEAD `9dcffa8` 的 beta.5 bump 外截至 `68d8e3e`）：

1. docs(web-search): document StepFun and MiniMax backends
2. test(web-search): cover MiniMax hosted Responses web_search path
3. feat(web-search): add StepFun active search backend
4. docs(computer-use): propose ADR-0061 and plan stage 10
5. docs(web-search): document Kimi and GLM active backends
6. feat(web-search): add GLM active web search and reader backend
7. feat(web-search): add Kimi active search and fetch backend
8. feat(web-search): generalize multi-vendor routing and active backend base
9. fix(tui): show update notice on its own line
10. chore(release): bump version to 0.0.1-beta.4
11. feat(tui): refine composer placeholder and add history ghost candidates
12. fix(nexora): preserve full TUI history and tool content
13. feat(tui): persist model switches to user config
14. feat(tui): add /commands picker to insert custom commands
15. feat(nexora): route hosted web_search for openai-responses providers

## 硬缺口（1.0 前必须）

- **OS-crash/断电级 durability 证据**：macOS + APFS 已取得 `os-crash` 档（ADR-0057 Accepted，F_FULLFSYNC 源码级证据 + SIGKILL 注入 harness）；Linux（ext4/xfs/btrfs）待 dm-flakey 证据，Windows 无目录同步原语仍为 `none`。`apply_patch` 之外的真实写副作用仍被拒绝。
- **CI/发布现状**：`0.0.1-beta.1`～`0.0.1-beta.5` 已在 npm 发布（`0.0.1-beta.4` 时 Release workflow 失败为重复发布 E403，不是构建失败）；1.0 正式发布前仍需先 bump 版本号并完成 Release 预检（版本/CHANGELOG/发布权限/SBOM/provenance 归档）。
- **migration/rollback 演练**（阶段 8）：已落地内存迁移链框架（`MigrationChain` + config 接线）与构造 v1→v2→v3 fixture 的迁移/回滚/hash 完整性自动化演练，见 [STAGE_8_MIGRATION_ROLLBACK.md](./STAGE_8_MIGRATION_ROLLBACK.md)。**如实缺口**：未做写盘级迁移与真实版本迁移——`currentConfigSchemaVersion` 仍为 1、`configMigrationChain` 为空，beta 阶段（beta.1 之后仅新增可选字段 `webSearch`、`allowWebSearch`）未发生真实 schema 迁移；1.0 冻结后若变更格式须升 v2、补真实迁移步骤与写盘级 backup/原子替换/回滚演练。
- **package provenance 与 SBOM 归档**：`publishConfig.provenance` 已设置且 beta.1～beta.5 已发布，但可验证性与 SBOM 归档仍待确认/补齐。
- **支持矩阵完整验证**：macOS/Linux/Windows 的 Node 22.13.1 最低版本 + 当前 LTS 完整矩阵未跑。
- **MCP OAuth 真实环境验收**：ADR-0048 基础联调已完成（ardot 腾讯 SSO + 本地 simple-auth），进阶场景（refresh 轮换/撤销/并发/step-up）待实测，ADR 仍为 Proposed。
- **真实厂商 live smoke**：DeepSeek 已验证通过，tokenlink hosted 网关已实测可执行 `web_search`（citations/参数透传/计费仍待核实）；Kimi、GLM、StepFun 与 MiniMax（Server Tools Beta）待真实 API 验证；OpenAI/Anthropic 真实 API 未验证。
- **Web Search 剩余**：Qwen / WSA 后端（`wsa` 枚举已预留、适配器未实现，未实现时 fail closed）、通用兜底（Tavily / Brave / SearXNG）、hosted 形态 citations/annotations 与 `pause_turn` 多轮续跑（MiniMax Beta、tokenlink）、模型切换时的动态工具后端重路由与 hosted 参数透传（`search_source`/`search_context_size`）。

## 已知漂移（文档待同步项）

- README 已精简为极简门面（定位 + 特性 + 安装 + 快速开始 + 文档导航），多 Provider 配置等用户使用细节迁移至 [USER_GUIDE.md](./USER_GUIDE.md)（§3.3 providers）。
- 阶段 7 标题为「MCP 扩展」，但其批次 27-35 多为多 Provider/config 工作；MCP OAuth 仍在阶段 7 交付列表标注 Proposed（ADR-0048），基础真实联调已完成，进阶场景待补。
- 原 ROADMAP 把"OS-crash 证据与发布门槛"记在阶段 6 剩余中，实际发布门槛属阶段 8 范畴，已在本次重构中归位。
- 阶段 6/7 的"第 N 批"流水账与"本批本地验收"数字已迁出 ROADMAP，改由 CHANGELOG.md 维护，验收数字不再随 ROADMAP 更新。
- ADR-0058（多厂商 Web Search）、ADR-0059（终端选择复制链接）、ADR-0060（apply_patch create/delete/move）实现与测试已落地，但状态仍为 Proposed，需负责人按各自验证/复审门槛确认后升 Accepted；ADR-0049/0050/0051/0052/0056 同样已实现但仍保留 Proposed（各有剩余范围或待确认取舍）。
- Web Search 当前覆盖 active 多厂商（DeepSeek/Kimi/GLM/StepFun）+ hosted（tokenlink/MiniMax Beta）两条路径；Qwen/WSA/通用兜底与 hosted citations/`pause_turn`/动态重路由尚未实现，文档按此边界描述。
- `[Unreleased]` 已累积多厂商 Web Search（Kimi/GLM/StepFun/MiniMax）与 ADR-0061 阶段 10 规划；下次发布需 bump 版本并更新 CHANGELOG（CHANGELOG.md 由发布任务维护，本快照不修改）。
