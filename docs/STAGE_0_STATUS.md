# Nexora 阶段 0 状态矩阵

> 更新日期：2026-08-28
>
> 本文件记录阶段 0 证据，不代表产品功能已实现。`packages/nexora` 当前仍只有 help/version CLI；`spikes/*` 均为可丢弃实验代码。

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
| GitHub Actions 六格矩阵 | 完成 | CI run `33180866893`：macOS、Linux、Windows × Node 22.13.1/24.20.0 全部通过 | 清理未选候选后再跑一次回归 |
| OIDC/provenance/SBOM | Proposed | ADR-0026 | 真实 repository、npm Trusted Publishing、release 演练 |

## 技术 Spike

| Spike | 本地结果 | 决策状态 | 阶段 0 剩余工作 |
| --- | --- | --- | --- |
| SQLite | 六格 `node:sqlite` worker/WAL/transaction 和 native candidate clean-install 通过 | ADR-0018 Accepted；首选 `node:sqlite`，未选 native 候选已移除 | 正式 ProjectionStore 属阶段 4 |
| Ink | 六格 CJK、无颜色、TTY-like resize、Ctrl+C 输入 contract 通过 | ADR-0019 Accepted | 真实 PTY/SIGINT 属阶段 5 |
| OpenAI Responses | 六格 loopback fake SSE、tools、structured output、opaque state、usage、errors、abort 通过 | ADR-0006 Accepted | live smoke 仅显式 opt-in，正式 adapter 属阶段 2 |
| Execa | 六格 argv/stream/timeout/abort/`.cmd` 通过；后代可在父取消后存活 | 阶段 0 结论形成 | 阶段 3 另做 process-tree backend |
| Thread lock/fencing | 六格 process-crash acquisition/generation/repair/sticky failure 通过；Windows directory sync unsupported | ADR-0029 Proposed；无自动 stale takeover | Windows generation/lock metadata OS-crash durability 由 ADR-0031 阻塞；正式 actor 接入属阶段 4 |
| Durability | 六格 process-crash、file/dir sync、rename、artifact order、middle corruption contract 通过 | ADR-0031 Proposed | OS power-off VM；断电不承诺或补硬件证据 |
| Patch | 六格 preflight、identity/preimage、LF/CRLF、sync/rename、rollback/property 通过 | ADR-0021 Proposed | metadata 策略；durable temp-record/orphan lifecycle |
| Keychain | 六格候选加载、随机凭据或预期 headless 分类通过 | ADR-0017 Accepted | 正式 CredentialProvider 属阶段 6 |
| Tokenizer | 两个 o200k 实现 corpus 一致；estimate/exact usage 分离；候选依赖已移除 | ADR-0037 Accepted | 正式 ContextManager 属阶段 4 |
| System `rg` | 六格 trusted executable 探测和精确诊断通过；部分 runner missing | 阶段 0 结论形成：不能作为必需依赖 | 阶段 3 选择 owned fallback 或明确禁用 |

## 安全与可靠性文档

| 文档/ADR | 状态 | 说明 |
| --- | --- | --- |
| Threat Model | 完成 | 模型/仓库不可信、host process、同用户 TOCTOU、凭据和存储边界 |
| Sandbox Boundary / ADR-0011 | Accepted | 纯 Node 不宣称 OS isolation；显式 native 要求不可静默回退 |
| Session Data Privacy / ADR-0032 | Accepted | canonical storage 与 public/log/OTel/doctor audience 分离 |
| Durability Contract / ADR-0031 | Proposed | 规范已形成，支持矩阵与 OS-crash 证据未完成 |
| JSONL + SQLite / ADR-0005 | Proposed | canonical source 决策已形成，依赖 ADR-0031/0018 |
| Supply Chain / ADR-0026 | Proposed | 本地供应物检查完成，真实发布链未验证 |

## 阶段 0 退出条件

对照 `ROADMAP.md`：

| 退出条件 | 当前判断 | 原因 |
| --- | --- | --- |
| 无会推翻架构的未决 native dependency | 满足 | SQLite 未选 native candidate 已移除；Keychain N-API 候选六格通过且不可用时无明文 fallback |
| SQLite、Ink、OpenAI、Execa 目标矩阵可行 | 满足 | CI run `33180866893` 六格全部通过 |
| TypeScript 与生态兼容性确认 | 满足 | TypeScript 7 与全部当前候选六格通过 |
| 纯 Node sandbox 边界明确 | 满足 | ADR-0011 Accepted，Threat Model/Sandbox Boundary 完成 |
| Threat Model 在真实副作用前完成 | 满足 | 文档完成；真实副作用尚未进入产品代码 |
| durability contract 与 lock/fencing 已验证 | 部分满足 | 两者 process-crash 六格通过；Windows directory durability、OS-crash/断电承诺未决 |
| 阻塞 ADR 已批准 | 未满足 | ADR-0005/0021/0026/0029/0031 仍为 Proposed；其余满足证据范围的 ADR 已接受 |

## 当前最小阻塞路径

1. 清理未选候选后重新运行六格回归。
2. 决定 ADR-0031 的承诺等级：
   - 增加 disposable VM power-off 测试；或
   - 只承诺 process-crash，OS-crash/断电组合 fail closed。
3. 固化 Patch metadata 与 durable temp-record 生命周期。
4. 完成真实 npm Trusted Publishing/provenance/SBOM release 演练，或明确将 ADR-0026 的发布部分留到阶段 8。
5. 根据上述结论接受 ADR-0005/0021/0031，并签署阶段 0 退出。
