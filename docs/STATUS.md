# Nexora 项目状态

> 维护：每次合入后刷新。本文件是"当前在哪"的一页纸快照；路线图见 [ROADMAP.md](./ROADMAP.md)，变更历史见 [CHANGELOG.md](./CHANGELOG.md)，架构决策见 [ADR_INDEX.md](./ADR_INDEX.md)。

> 更新时间：2026-12-23（仅补充阶段 10 规划，其余状态截至 2026-12-18）

## 阶段矩阵

| 阶段 | 状态 | 剩余 |
| --- | --- | --- |
| 0 技术风险关闭与 ADR 基线 | 完成 | 无 |
| 1 领域内核与 Thread Actor | 完成 | 无 |
| 2 最小端到端闭环验证 | 完成 | 无 |
| 3 生产工具、安全与取消 | 完成 | 无 |
| 4 持久化、恢复与 Context 治理 | 完成 | 无 |
| 5 产品 Surface | 完成 | 无 |
| 6 OpenAI 完整化与运维 | 进行中 | Alpha 验收未开展（代码侧已就绪：fixture contract tests、doctor、macOS APFS os-crash 档均已落地） |
| 7 MCP 扩展 | 进行中 | 1.0 标 experimental（不纳入 stable 兼容面）；MCP OAuth 基础联调已完成（ardot 腾讯 SSO + simple-auth），进阶场景（refresh 轮换/撤销/并发）待实测；未对接真实第三方 MCP server |
| 8 稳定化与正式发布 | 未启动 | 全部交付与退出条件 |
| 9 后续增强 | 部分提前 | Skills、Plugins、native sandbox、PTY、app-server daemon、多 Agent、远程执行 |
| 10 Computer Use | 未启动 | [ADR-0061](./adr/ADR-0061-computer-use.md)（Proposed）：工具回图验证、macOS 单窗口操作、审批与故障恢复验收 |

## 近期工作

最近 10 条提交主题（`main`，非 merge）：

1. fix(tui): keep reply tail on truncation and smooth line scroll
2. fix(tui): stop frame overflow residual by tightening line-height estimate
3. feat(tui): line-granular scroll aligned with Claude Code
4. feat(tui): fork Ink render backend for cell-level diff
5. docs(adr): add ADR-0055 TUI architecture positioning and cell-diff gap
6. feat(tui): mouse/trackpad scroll and scrollbar indicator
7. fix(tui): truncate oversized single entries to fit the viewport
8. feat(tui): opt-in render diagnostics to locate scrollbar-jump root cause
9. fix(tui): virtual scroll transcript history + keep entry on non-positive budget
10. docs(adr): add ADR-0054 TUI anti-flicker rendering

## 硬缺口（1.0 前必须）

- **OS-crash/断电级 durability 证据**：macOS + APFS 已取得 `os-crash` 档（ADR-0057，F_FULLFSYNC 源码级证据 + SIGKILL 注入 harness）；Linux（ext4/xfs/btrfs）待 dm-flakey 证据，Windows 无目录同步原语仍为 `none`。`apply_patch` 之外的真实写副作用仍被拒绝。
- **发布门槛**：license 决定、真实版本号、CHANGELOG、npm OIDC trusted publisher 绑定、SBOM 归档、npm 真实发布。
- **migration/rollback 演练**（阶段 8）：storage/config 升级与回滚流程未演练。
- **package provenance 可验证**：`publishConfig.provenance` 已设置，但真实发布未执行。
- **支持矩阵完整验证**：macOS/Linux/Windows 的 Node 22.13.1 最低版本 + 当前 LTS 完整矩阵未跑。
- **MCP OAuth 真实环境验收**：ADR-0048 基础联调已完成（ardot 腾讯 SSO + 本地 simple-auth），进阶场景（refresh 轮换/撤销/并发/step-up）待实测，ADR 仍为 Proposed。
- **真实厂商 live smoke**：DeepSeek 已验证通过；OpenAI/Anthropic 真实 API 未验证。

## 已知漂移（文档待同步项）

- README 已精简为极简门面（定位 + 特性 + 安装 + 快速开始 + 文档导航），多 Provider 配置等用户使用细节迁移至 [USER_GUIDE.md](./USER_GUIDE.md)（§3.3 providers）。
- 阶段 7 标题为「MCP 扩展」，但其批次 27-35 多为多 Provider/config 工作；MCP OAuth 仍在阶段 7 交付列表标注 Proposed（ADR-0048）。
- 原 ROADMAP 把"OS-crash 证据与发布门槛"记在阶段 6 剩余中，实际发布门槛属阶段 8 范畴，已在本次重构中归位。
- 阶段 6/7 的"第 N 批"流水账与"本批本地验收"数字已迁出 ROADMAP，改由 CHANGELOG.md 维护，验收数字不再随 ROADMAP 更新。
