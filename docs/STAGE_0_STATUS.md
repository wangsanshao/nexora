# Nexora 阶段 0 状态矩阵

> 归档：历史快照（截至 2026-08-28），当前状态见 [STATUS.md](./STATUS.md)。

> 更新日期：2026-08-28
>
> 阶段 0 于 2026-08-28 按保守 fail-closed 范围完成。本文件记录决策与证据，不代表产品功能已实现。`packages/nexora` 当前仍只有 help/version CLI；`spikes/*` 均为可丢弃实验代码。
>
> 关键边界：六格 process-crash contract 已验证，但当前没有 OS-crash/断电级支持组合。因此阶段 1～2 可以继续，阶段 3 在新增相应证据并更新 ADR-0031 前必须拒绝全部 write/process/network 副作用。

## 状态定义

- **完成**：阶段 0 所需决策和当前范围证据已经满足。
- **本地通过**：macOS arm64 的 Node 22.13.1/24.20.0 已验证，仍需远端矩阵。
- **Proposed**：方向和本地证据存在，但 ADR 接受条件未满足。
- **阻塞**：阶段 0 退出前仍需证据或决策。
- **后续实现**：风险结论已形成，production 能力属于阶段 1 以后。

## 工程基线

| 项目 | 状态 | 证据 | 剩余工作 |
| --- | --- | --- | --- |
| Node/TS/pnpm 基线 | 完成 | ADR-0027；精确版本、strict ESM、frozen lockfile；CI run `33180866893` | 后续 Node LTS 升级时复验 |
| 单一公开包/private testkit | 完成 | ADR-0001；pack allowlist；`exports: {}` | npm 真实发布后复验 |
| CLI/测试/typecheck | 完成 | 内存测试、真实子进程测试、测试 TS typecheck | Agent 业务不属于阶段 0 |
| npm pack/install | 完成 | 六格 clean build、tarball allowlist/大小、隔离安装、help/version 和 Windows `.cmd` shim | 真实 registry 发布后复验 |
| GitHub Actions 六格矩阵 | 完成 | run `33180866893` 完成候选矩阵；清理未选依赖后的 run `33183557946` 再次六格全通过 | 后续 Node LTS 升级时复验 |
| OIDC/provenance/SBOM | 后续实现 | ADR-0026 Accepted 发布架构；正式发布当前禁止 | 阶段 8 配置 Trusted Publishing、protected environment 和 release 演练 |

## 技术 Spike

| Spike | 本地结果 | 决策状态 | 阶段 0 剩余工作 |
| --- | --- | --- | --- |
| SQLite | 六格 `node:sqlite` worker/WAL/transaction 和 native candidate clean-install 通过 | ADR-0018 Accepted；首选 `node:sqlite`，未选 native 候选已移除 | 正式 ProjectionStore 属阶段 4 |
| Ink | 六格 CJK、无颜色、TTY-like resize、Ctrl+C 输入 contract 通过 | ADR-0019 Accepted | 真实 PTY 验收见 [PTY Spike](./spikes/pty.md) 与 `test/tui/pty.test.ts`（阶段 5） |
| OpenAI Responses | 六格 loopback fake SSE、tools、structured output、opaque state、usage、errors、abort 通过 | ADR-0006 Accepted | live smoke 仅显式 opt-in，正式 adapter 属阶段 2 |
| Execa | 六格 argv/stream/timeout/abort/`.cmd` 通过；后代可在父取消后存活 | 阶段 0 结论形成 | 阶段 3 另做 process-tree backend |
| Thread lock/fencing | 六格 process-crash acquisition/generation/repair/sticky failure 通过；Windows directory sync unsupported | ADR-0029 Accepted：fail-closed 策略固定、无自动 stale takeover | production publication/actor 接入属阶段 3/4，并受 ADR-0031 全局副作用禁用约束 |
| Durability | 六格 process-crash 与 fail-closed contract 通过 | ADR-0031 Accepted：OS-crash/断电无支持组合，阶段 3 证据前全部真实副作用禁止 | 若阶段 3 启用副作用，先增加 VM/硬件证据并更新矩阵 |
| Patch | 六格 preflight/identity/rollback/property 通过；durable temp/registry 五个 crash 窗口与重复恢复通过 | ADR-0021 Accepted：POSIX mode/ownership 保留，其他 metadata loss 需独立审批或 fail closed | production 接入属阶段 3，且受 ADR-0031 全局副作用禁用约束 |
| Keychain | 六格候选加载、随机凭据或预期 headless 分类通过 | ADR-0017 Accepted | 正式 CredentialProvider 属阶段 6 |
| Tokenizer | 两个 o200k 实现 corpus 一致；estimate/exact usage 分离；候选依赖已移除 | ADR-0037 Accepted | 正式 ContextManager 属阶段 4 |
| System `rg` | 六格 trusted executable 探测和精确诊断通过；部分 runner missing | 阶段 0 结论形成：不能作为必需依赖 | 阶段 3 选择 owned fallback 或明确禁用 |

## 安全与可靠性文档

| 文档/ADR | 状态 | 说明 |
| --- | --- | --- |
| Threat Model | 完成 | 模型/仓库不可信、host process、同用户 TOCTOU、凭据和存储边界 |
| Sandbox Boundary / ADR-0011 | Accepted | 纯 Node 不宣称 OS isolation；显式 native 要求不可静默回退 |
| Session Data Privacy / ADR-0032 | Accepted | canonical storage 与 public/log/OTel/doctor audience 分离 |
| Durability Contract / ADR-0031 | Accepted | process-crash 六格通过；未验证 OS-crash/断电组合统一禁止真实副作用 |
| JSONL + SQLite / ADR-0005 | Accepted | canonical source 与 projection 边界固定，production 实现属阶段 4 |
| Supply Chain / ADR-0026 | Accepted | 阶段 0 架构固定；真实 OIDC/provenance/SBOM 是阶段 8 发布门槛 |

## 阶段 0 退出条件

对照 `ROADMAP.md`：

| 退出条件 | 当前判断 | 原因 |
| --- | --- | --- |
| 无会推翻架构的未决 native dependency | 满足 | SQLite 未选 native candidate 已移除；Keychain N-API 候选六格通过且不可用时无明文 fallback |
| SQLite、Ink、OpenAI、Execa 目标矩阵可行 | 满足 | CI run `33180866893` 六格全部通过 |
| TypeScript 与生态兼容性确认 | 满足 | TypeScript 7 与全部当前候选六格通过 |
| 纯 Node sandbox 边界明确 | 满足 | ADR-0011 Accepted，Threat Model/Sandbox Boundary 完成 |
| Threat Model 在真实副作用前完成 | 满足 | 文档完成；真实副作用尚未进入产品代码 |
| durability contract 与 lock/fencing 已验证 | 满足 | process-crash 六格通过；OS-crash/断电无支持组合并明确 fail closed，不存在虚假承诺 |
| 阻塞 ADR 已批准 | 满足 | 阶段 0 正式 ADR 均 Accepted；后续实现门槛保留在各 ADR 验证章节 |

## 阶段 0 后续门槛

阶段 0 已完成，以下工作仍由后续阶段负责：

1. 阶段 1：实现不依赖真实副作用的领域内核与 Thread actor。
2. 阶段 2：只运行 fake model、内存文件系统和无副作用 fake tools。
3. 阶段 3：启用任何 write/process/network 前，必须新增 OS-crash 支持证据并更新 ADR-0031；当前默认全部拒绝。
4. 阶段 3：将 Accepted 的 Patch temp registry、metadata 审批和 lock/fencing contract 接入 production writer。
5. 阶段 8：完成 npm Trusted Publishing、protected environment、provenance、SBOM 和真实发布演练。
