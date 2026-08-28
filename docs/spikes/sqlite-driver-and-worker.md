# SQLite Driver 与 Worker Spike

## 状态

阶段 0 结论已形成。GitHub Actions run `33180866893` 已在 macOS、Linux、Windows × Node 22.13.1/24.20.0 通过 `node:sqlite` worker contract 和 `better-sqlite3@12.6.2` clean-install。ADR-0018 已接受，未选 native 候选已移除。

## 目标

比较 `node:sqlite` 与 `better-sqlite3` 是否能满足 Nexora 的最小 projection contract：

- 同步连接只在 worker 内创建、使用和关闭；
- 文件数据库启用 WAL、foreign keys 和显式 `PRAGMA busy_timeout`；
- migration 与 projection transaction 失败时完整回滚；
- projection 数据与 watermark 在同一 transaction 中提交；
- Node 22.13.1、当前 LTS、macOS/Linux/Windows 可安装和运行；
- 候选依赖不进入公开 npm 包。

本 spike 不实现 production ProjectionStore、journal、rebuild、backup、崩溃恢复或正式 migration framework。

## 可执行内容

当前保留的回归内容：

- `spikes/sqlite/src/driver-contract.ts`：只包含选定 `node:sqlite` adapter 需要的窄同步接口。
- `spikes/sqlite/src/node-sqlite-driver.ts`：最低 Node 22.13.1 已验证的 API 边界。
- `spikes/sqlite/src/worker.ts`：worker 内独占创建、使用和关闭连接。
- `spikes/sqlite/src/validation.ts`：WAL、PRAGMA、migration rollback、projection rollback 和 foreign-key contract。
- `spikes/sqlite/src/run-spike.ts`：在独立 worker 中验证正常关闭。

历史比较阶段还存在 `better-sqlite3` adapter 和 clean-install 脚本；六格证据完成后已删除，结果保留在本文和提交历史中。

当前命令：

```text
pnpm spike:sqlite
```

## 本地结果

测试日期：2026-08-27。

| 环境 | 候选 | 结果 | SQLite | 备注 |
| --- | --- | --- | --- | --- |
| macOS arm64 / Node 22.13.1 | `node:sqlite` | 通过 | 3.47.2 | 导入时产生 `ExperimentalWarning`；warning 在 stderr，不污染 JSONL stdout |
| macOS arm64 / Node 22.13.1 | `better-sqlite3@12.6.2` | 通过 | 3.51.2 | pnpm 精确批准 build script；npm 干净安装与实际查询通过 |
| macOS arm64 / Node 24.20.0 | `node:sqlite` | 通过 | 3.53.4 | 无 experimental warning |
| macOS arm64 / Node 24.20.0 | `better-sqlite3@12.6.2` | npm 干净安装通过 | 3.51.2 | 不能复用 Node 22 构建产物；ABI 127 与 Node 24 ABI 137 不兼容，重新安装后通过 |
| macOS arm64 / Node 22.13.1 | `better-sqlite3@13.0.3` | 失败 | — | 最新版本实例化时进程发生 segmentation fault，exit 139；因此不能只依据 `engines: >=22` 接受候选 |

共享 contract 对通过的候选均验证：

- `journal_mode=wal`；
- `foreign_keys=1`；
- `busy_timeout=250`；
- schema migration 失败后 `user_version` 和建表均回滚；
- projection 失败后新增 row 与 watermark 同时回滚；
- foreign-key violation 被拒绝；
- worker 关闭连接并正常退出；
- SQLite INTEGER 只允许 JavaScript safe integer：`Number.MAX_SAFE_INTEGER` 边界精确返回，越界读取在两个 adapter 中统一失败，避免一个报错、另一个静默丢精度。

## 最低 Node API 边界

Node 22.13.1 的 `node:sqlite` 已提供本 spike 使用的最小 API：

- `DatabaseSync(path)`；
- `exec(sql)`；
- `prepare(sql)`；
- statement `run/get/all`；
- `close()`。

`@types/node@22.20.1` 还声明了 Node 22.13.1 不具备的较新 API。正式 adapter 不得直接扩散完整 `node:sqlite` 类型面，也不得使用较新 constructor options；busy timeout 必须通过 SQL PRAGMA 设置。Domain sequence、watermark 和其他 SQLite INTEGER 必须限制为 JavaScript safe integer，越界输入或读取 fail closed。精确最低版本 runtime contract 不可由类型检查替代。

## Native addon 与供应链结论

`better-sqlite3@12.6.2` 需要 lifecycle script：

```text
prebuild-install || node-gyp rebuild --release
```

比较期间根 workspace 仅对 `better-sqlite3` 设置 `allowBuilds: true`，不批准其他依赖脚本；六格 clean-install 完成并选择 `node:sqlite` 后，该候选和 allowBuilds 条目均已移除。

`better-sqlite3` 是 ABI 相关原生模块：每条 Node 版本线必须分别安装，不能把 Node 22 构建产物拿给 Node 24 使用。最新 `13.0.3` 在最低 Node 上发生段错误，也说明采用 native driver 会增加升级、预编译产物、fallback 编译和崩溃风险。

## 推荐结论

首版优先选择 `node:sqlite`，理由：

1. 本地两个 Node 版本的共享 contract 均通过；
2. 不增加公开包的 native runtime dependency、install script 或 ABI 矩阵；
3. worker 可以隔离同步调用与 experimental warning；
4. `better-sqlite3` 虽在固定旧版本通过，但最新版本已在最低 Node 出现进程级崩溃，升级风险更高。

接受条件已满足：

- GitHub Actions run `33180866893` 六格运行共享 contract；
- 同一六格分别完成 `better-sqlite3@12.6.2` 正常 lifecycle clean-install；
- Node 22.13.1 experimental warning 只出现在 worker stderr，不污染协议 stdout；
- 保留的 `node:sqlite` adapter 只使用最低版本 runtime probe 验证的窄接口；
- 未选 native 候选、allowBuilds 条目和一次性 adapter 已移除。

## 不代表什么

- WAL 通过不代表 SQLite 是事实源；JSONL journal 仍是唯一 canonical source。
- Transaction 通过不代表 journal 与 SQLite 可以原子双写；严格顺序仍是 journal barrier 后投影。
- Worker 正常关闭不代表同步 SQLite 调用可由 AbortSignal 中断；正式实现仍需有界 batch、busy timeout 和 worker fatal/shutdown 语义。
- 六格 CI 证明当前 runner 矩阵，不自动推广到所有文件系统、CPU 架构或未来 Node 版本。
