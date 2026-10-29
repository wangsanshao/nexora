# ADR-0018：SQLite Driver 与 Worker

## 状态

Accepted

GitHub Actions run `33180866893` 已在 macOS、Linux、Windows × Node 22.13.1/24.20.0 通过共享 worker contract；`better-sqlite3@12.6.2` 的六格 clean-install 也通过。首选 `node:sqlite` 后，未选 native 候选已从 workspace 移除。

## 背景

Nexora 使用 JSONL journal 作为唯一事实源，SQLite 只承担可删除重建的列表、搜索和元数据投影。同步 SQLite driver 不得阻塞 Agent 主事件循环，因此连接必须由单 worker 独占。

阶段 0 需要在最低 Node 22.13.1 和当前 LTS 上比较 `node:sqlite` 与 `better-sqlite3`，覆盖 WAL、foreign keys、busy timeout、migration、transaction、worker、shutdown 与 npm 分发成本。

可执行证据和完整结果见 [SQLite Driver 与 Worker Spike](../spikes/sqlite-driver-and-worker.md)。

## 决策

### 首版优先使用 `node:sqlite`

六格矩阵通过后，首版 production adapter 使用 Node 内置的 `node:sqlite`，不把 `better-sqlite3` 加入公开包 runtime dependencies。

原因：

- `node:sqlite` 在本地 Node 22.13.1 和 24.20.0 上通过相同 worker/transaction contract；
- 避免 native addon 的 ABI、prebuild、fallback compiler、lifecycle script 和 clean-install 风险；
- 公开 npm 包保持纯 JavaScript/TypeScript 分发；
- `better-sqlite3@12.6.2` 虽能通过固定版本验证，但最新 `13.0.3` 在最低 Node 上实例化时发生 segmentation fault，`engines` 声明不足以证明运行兼容。

### 只暴露经过最低版本验证的窄接口

正式 adapter 只使用 Node 22.13.1 已验证存在的：

- `DatabaseSync(path)`；
- `exec`、`prepare`、statement `run/get/all`；
- `close`。

不得直接向 domain/application 暴露 `DatabaseSync`、`StatementSync` 或完整 `@types/node` API。`@types/node@22.20.1` 包含最低运行时尚不存在的 API，类型通过不能替代 Node 22.13.1 runtime contract。

Busy timeout 使用 `PRAGMA busy_timeout`，不使用更晚 Node minor 才加入的 constructor options。SQLite INTEGER 在 adapter 边界统一限制为 JavaScript safe integer；sequence、watermark 和所有整数输入/读取越界时 fail closed，不能让不同 driver 分别表现为报错与静默精度损失。

### 单 worker 独占连接

- 一个进程级 persistence worker 独占 projection DB 连接和 prepared statements；主线程不创建或共享连接。
- Worker 内执行同步 driver 调用；主线程只通过有界、版本化消息协议交互。
- Projection transaction 和 watermark 在同一 SQLite transaction 中提交。
- 正常运行时只投影 journal barrier-confirmed records；恢复后按 durability contract 的 recovered valid prefix 重建。
- SQLite/WAL 的同步设置不能替代 journal barrier，也不能使 SQLite 成为事实源。
- 同步调用开始后不能假设 AbortSignal 可中断；必须通过 busy timeout、有界 batch、shutdown grace 和必要时终止 worker 控制阻塞。

### 固定 SQLite 配置基线

连接打开后显式设置并验证：

```text
PRAGMA journal_mode = WAL
PRAGMA foreign_keys = ON
PRAGMA busy_timeout = <bounded value>
```

Migration 必须在 transaction 中更新 schema 与 `user_version`；失败完整回滚。DB、WAL、SHM、backup 和临时文件均服从 ADR-0032 的权限、retention、delete 与隐私边界。

### Node 22 experimental 状态

Node 22.13.1 导入 `node:sqlite` 会产生 `ExperimentalWarning`，Node 24.20.0 不会。正式实现必须在 worker 边界治理该 warning，确保：

- 不污染 public JSONL stdout；
- 不把所有其他 warning 全局静默；
- 在 doctor/debug 中仍可识别当前 driver 与 Node 版本；
- 最低版本 contract 持续运行，防止 experimental API 漂移。

### 候选依赖生命周期

比较期间，`better-sqlite3@12.6.2` 仅作为根 devDependency 用于六格 clean-install，从未进入 `packages/nexora`。ADR 接受后已移除该 native dependency、allowBuilds 和一次性 adapter；只保留对 `node:sqlite` 最低版本、worker、WAL、migration、transaction 和 shutdown 有持续回归价值的测试。

## 替代方案

### 使用 `better-sqlite3@12.6.2`

暂不采用为默认。固定版本本地验证通过，但它需要 lifecycle script，Node major/minor 矩阵必须分别安装，且 native ABI 构建产物不能跨 Node 版本复用。维护旧固定版本还会延后安全和 SQLite 更新。

如果六格矩阵发现 `node:sqlite` 的阻塞问题而 `12.6.2` 全部通过，可复审本 ADR；此时必须把 addon 作为真实 runtime dependency 做公开 tarball clean-install，不能宣称安装后自动无 SQLite 降级。

### 使用最新 `better-sqlite3`

未采用。`13.0.3` 虽声明 Node `>=22`，但在本机 Node 22.13.1/darwin-arm64 实例化时进程 exit 139。未经最低版本 runtime smoke 不接受 native 依赖升级。

### 运行时自动在两个 driver 间 fallback

未采用。它会形成两套生产行为、错误语义和升级矩阵，并掩盖安装失败。首版选择一个 driver；不可用时明确失败并给出诊断。

### SQLite 作为事实源

未采用。它会与 journal 形成双事实源并破坏 durability ordering。SQLite 必须可删除重建且永不领先 recovered journal prefix。

### 在主线程直接使用同步 driver

未采用。Migration、checkpoint、锁等待或大查询会阻塞 Agent event loop、取消和 UI。连接必须留在 worker。

## 后果

### 正面影响

- 公开包无需 native runtime dependency 和安装脚本。
- 最低 Node 与当前 LTS 共用一个窄、可运行验证的 adapter 边界。
- 同步 SQLite 不阻塞 Agent 主事件循环。
- JSONL canonical source 与 SQLite projection 的职责保持清晰。

### 代价

- Node 22 experimental API 需要持续 contract test 和 warning 治理。
- Worker protocol、fatal state、queue、shutdown 和 rebuild 需要专门实现。
- 阶段 0 曾安装 native 候选完成跨平台比较；接受决策并清理候选后，常规 CI 不再承担该 native 构建成本。
- `node:sqlite` 的 SQLite 版本跟随 Node 发行版，不能独立升级。

## 验证

GitHub Actions run `33180866893` 已满足候选比较条件；候选清理后的六格回归由 run `33183557946` 全部通过：

1. 六格 CI 在 Node 22.13.1 与 24.20.0、macOS/Linux/Windows 上运行共享 contract；
2. 两个候选均在 worker 中验证 WAL、foreign keys、busy timeout、migration rollback、projection rollback、safe-integer 边界和 close；
3. `better-sqlite3@12.6.2` 在每个矩阵单元正常执行 lifecycle script、clean install、加载和查询；
4. `node:sqlite` warning 不进入协议 stdout，并有 Node 22 最低版本行为记录；
5. 比较期间 pnpm build-script allowlist 只批准 `better-sqlite3`，候选移除后 allowlist 同步删除；
6. 候选依赖未进入公开包 manifest 或 tarball；
7. 记录六格结果后已移除未选 runtime candidate，并由 run `33183557946` 重新通过六格 build/test/pack。

Production adapter 在阶段 4 还必须增加：

- worker 消息 schema、队列上限和 fatal/shutdown；
- migration golden fixtures；
- journal rebuild 与 SQLite watermark 测试；
- 删除 DB/WAL/SHM 后重建；
- corruption backup、ACL、symlink 和 retention 测试。

### 阶段 4 实现进度

已落地（`adapters/persistence/sqlite-projection-*`）：

- `sqlite-projection-core`：`node:sqlite` 窄接口、WAL/foreign keys/busy timeout 显式校验、`user_version` transaction migration、`projection_thread` + `projection_record` schema、watermark 与 batch 在同一 transaction 内提交、拒绝未 barrier-confirmed 记录和 schema 更新版本、DB/WAL/SHM `0600`。
- `sqlite-projection-worker-protocol`：版本化 request/response，threadId、batch 上限、safe-integer 边界在 worker 边界校验。
- `sqlite-projection-worker`：worker 独占连接，仅吞掉 `node:sqlite` 的 `ExperimentalWarning`，其他 warning 继续传播。
- `sqlite-projection-store`：单 worker facade，有界队列、sticky fatal、shutdown ack + terminate 兜底，主线程不创建 SQLite 连接。
- `application/projection/thread-projection-sync`：启动时先按 journal barrier ack 计算 confirmed prefix，再按 watermark 补齐或重建；commit 后只把已确认记录投影一次。projection 失败不回滚 journal，由 `ThreadActor.projectionFailure` 暴露，下次启动自动追平。
- `createProductionThreadStorage` 接受可选 `projectionStore` 并返回 `projectionSync`；`openProductionThreadProjection` 在 state 目录打开 `projection.sqlite`。CLI 默认启用投影，worker 无法启动时打印一条 `Projection: unavailable` 并以 journal-only 模式继续，关闭时先停 Actor 再关闭 worker。
- `ProjectionStore.listThreads({ limit })` 返回有界 Thread 摘要（watermark、lifecycle、activeTurnId、createdAt、archivedAt、updatedAtMs），不包含模型内容。CLI 提供 `nexora thread list` 与 `nexora thread show <threadId>`；`show` 在投影缺失时通过 `ThreadProjectionSync` 从 journal 重建该 Thread。
- `nexora thread resume <threadId>` 以 fenced lock 重新打开持久化 Thread，启动 `ThreadActor` 完成 uncertain tool 恢复与投影追平，输出 `recoveryApplied`、watermark 与 lifecycle；archived Thread 拒绝 resume，锁被其他进程持有时 fail closed。
- 测试：core transaction/rollback、watermark 不领先 journal barrier、删除 DB/WAL/SHM 后从 journal 重建、协议版本不匹配、worker crash/exit、队列上限和 clean shutdown；真实 worker 集成测试在 `dist` 存在时运行。

仍未完成：`thread archive` 与 retention/删除策略、projection 的 migration golden fixture、corruption backup、ACL/symlink 与 retention、全文搜索查询面。

## 复审条件

- `node:sqlite` 在最低 Node 或当前 LTS 出现 contract 回归；
- Node 22 的 experimental API 发生不兼容变化；
- 支持的 Node baseline 提升到稳定 `node:sqlite` 版本；
- `better-sqlite3` 或其他 driver 提供显著更可靠且通过完整分发矩阵的能力；
- projection 性能、backup、extension 或加密需求超出内置 driver 能力；
- worker 隔离无法满足取消、shutdown 或吞吐要求；
- 发现 SQLite 领先 journal、无法重建或敏感附属文件未受保护。
