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
| Node/TS/pnpm 基线 | 完成 | ADR-0027；精确版本、strict ESM、frozen lockfile | 六格 CI 实际运行记录 |
| 单一公开包/private testkit | 完成 | ADR-0001；pack allowlist；`exports: {}` | npm 真实发布后复验 |
| CLI/测试/typecheck | 完成 | 内存测试、真实子进程测试、测试 TS typecheck | Agent 业务不属于阶段 0 |
| npm pack/install | 本地通过 | clean build、离线本地 tarball 安装、help/version、大小上限 | 三平台 clean install |
| GitHub Actions 六格矩阵 | 运行中 | 3 OS × Node 22.13.1/24.20.0 workflow；前两轮暴露 pnpm action 无法解析带 integrity 的 packageManager，改为 setup-node 后精确 npm 安装 pnpm | 等待修复后六格结果 |
| OIDC/provenance/SBOM | Proposed | ADR-0026 | 真实 repository、npm Trusted Publishing、release 演练 |

## 技术 Spike

| Spike | 本地结果 | 决策状态 | 阶段 0 剩余工作 |
| --- | --- | --- | --- |
| SQLite | `node:sqlite` 与 `better-sqlite3@12.6.2` worker/WAL/transaction 通过；13.0.3 最低 Node 曾 exit 139 | ADR-0018 Proposed，首选 `node:sqlite` | 六格 contract/native clean install；移除未选候选 |
| Ink | CJK、无颜色、TTY-like resize、Ctrl+C 输入 contract 通过 | ADR-0019 Proposed | 六格 frame；真实 PTY/SIGINT 属阶段 5 |
| OpenAI Responses | loopback fake SSE、tools、structured output、opaque state、usage、errors、abort 通过 | ADR-0006 Proposed | 六格 fake SSE；live smoke 仅显式 opt-in |
| Execa | argv/stream/timeout/abort 通过；后代可在父取消后存活 | 结论形成 | 六格 `.cmd`/POSIX；阶段 3 另做 process-tree backend |
| Thread lock/fencing | atomic mkdir、generation、alive-owner repair rejection、manual repair、本地 failure sticky 通过 | ADR-0029 Proposed；无自动 stale takeover | 六格；网络/未知 FS 保持 unsupported |
| Durability | APFS process-crash、file/dir sync、rename、artifact order、middle corruption 通过 | ADR-0031 Proposed | 六格；OS power-off VM；断电不承诺或补硬件证据 |
| Patch | preflight、identity/preimage、LF/CRLF、sync/rename、rollback/property 通过 | ADR-0021 Proposed | 六格；metadata 策略；durable temp-record/orphan lifecycle |
| Keychain | macOS Node 22/24 随机凭据 set/get/delete 通过 | ADR-0017 Proposed | 六格；Linux headless 分类；正式 CredentialProvider 后续实现 |
| Tokenizer | 两个 o200k 实现 corpus 一致；estimate/exact usage 分离 | ADR-0037 Accepted | 六格回归；正式 ContextManager 属阶段 4 |
| System `rg` | 本机 missing；trusted absolute/root-owned 探测和精确诊断已实现 | 阶段 0 结论形成：不能作为必需依赖 | 六格状态；阶段 3 选择 owned fallback 或明确禁用 |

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
| 无会推翻架构的未决 native dependency | 未满足 | Keychain/SQLite native 候选仍待六格矩阵和最终移除决策 |
| SQLite、Ink、OpenAI、Execa 目标矩阵可行 | 未满足 | 本地双 Node 已通过，远端三平台尚无结果 |
| TypeScript 与生态兼容性确认 | 部分满足 | 本地依赖全部通过，六格 CI 未执行 |
| 纯 Node sandbox 边界明确 | 满足 | ADR-0011 Accepted，Threat Model/Sandbox Boundary 完成 |
| Threat Model 在真实副作用前完成 | 满足 | 文档完成；真实副作用尚未进入产品代码 |
| durability contract 与 lock/fencing 已验证 | 部分满足 | process-crash 本地通过；六格和 OS-crash 证据未完成 |
| 阻塞 ADR 已批准 | 未满足 | ADR-0005/0006/0017/0018/0019/0021/0026/0029/0031 仍为 Proposed |

## 当前最小阻塞路径

1. 创建首次 commit 并推送，让六格 CI 真正运行。
2. 根据六格结果修复 Windows/Linux 差异，更新各 spike 报告。
3. 决定 ADR-0031 的承诺等级：
   - 增加 disposable VM power-off 测试；或
   - 只承诺 process-crash，OS-crash/断电组合 fail closed。
4. 固化 Patch metadata 与 durable temp-record 生命周期。
5. 移除未选 SQLite/tokenizer/native 候选依赖。
6. 将满足条件的 Proposed ADR 转为 Accepted，再签署阶段 0 退出。
