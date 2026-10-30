# ADR-0038：Session Retention、删除与导出

## 状态

Accepted（2026-10-30）

GitHub Actions run `41008050971` 已在 macOS / Linux / Windows × Node 22.13.1 / 24.20.0 通过 `thread archive`、`thread delete`、`thread export`、`gc` 与存储层 marker / projection purge / reconcile 的 contract。数据边界与安全约束继承 [ADR-0032](./ADR-0032-session-data-privacy.md)，durability 语义继承 [ADR-0031](./ADR-0031-durability-contract.md)。

Backup 未实现，按本条明确排除在验收范围外；引入任何 backup 或跨设备副本时，必须同时实现对该副本的 delete/retention 继承，并补充对应测试。

## 背景

阶段 4 要求 Thread/session 数据具备删除、导出与 retention 能力。ADR-0032 已规定：Thread 删除必须覆盖 journal、SQLite 行、WAL/SHM 中可管理状态、artifact、受策略管理的 backup 副本以及 Provider opaque state；必须定义崩溃恢复与重试语义，避免部分删除长期残留；不得宣称物理安全擦除。

当前实现只有 `pruneThreadDirectories(stateRoot, maxThreads)`：按目录 mtime 删除、跳过带 `.nexora-lock` 的目录。它没有 archive 语义、没有 projection 清理、没有 artifact 引用判断、没有导出，也没有中途崩溃后的收敛规则。直接调用会把 journal、artifact、projection 三者留在不一致状态。

## 决策

### 1. 数据清单与归属

| 数据 | 位置 | 敏感级别 | retention 归属 |
| --- | --- | --- | --- |
| canonical journal | `threads/<id>/journal.jsonl` 或 `journal.manifest.json` + `journal-segments/` | 会话正文，敏感 | Thread 生命周期 |
| artifact | `threads/<id>/artifacts/sha256/...` | 工具输出，敏感 | Thread 生命周期 |
| projection | `projection.sqlite` + `-wal` / `-shm` | 派生副本，可重建 | 跟随 journal |
| lock / fencing / repair evidence | `threads/<id>/.nexora-lock`、`.nexora-fencing-generation.json`、`.nexora-lock-repair-evidence/` | 诊断元数据 | 独立短 TTL |
| durability probe | `stateRoot/.nexora-durability-probe/` | 无会话内容 | 每次探测自清理 |
| backup | 尚未实现 | 与源同级 | 实现时必须继承同一 delete/retention |
| export | 用户指定路径 | 新的敏感副本 | 用户/接收方负责 |

不得新增不受本 ADR 管理的副本：临时文件、原子替换旧文件、projection 重建中间文件都必须在操作结束或下次启动时清理。

### 2. 策略参数（首版默认值）

```ts
interface RetentionPolicy {
  archivedTtlDays: number;        // 30
  orphanArtifactGraceMs: number;  // 24h，覆盖刚提交但尚未被 journal 引用确认的窗口
  lockEvidenceTtlDays: number;    // 7
  maxThreadsPerSweep: number;     // 64，单次 sweep 上限
  maxBytesPerSweep: number;       // 2 GiB，单次 sweep 上限
  maxExportBytes: number;         // 512 MiB
  maxExportArtifacts: number;     // 10_000
}
```

- 参数可被显式 CLI 覆盖，但不从项目配置读取（项目配置不可信，见 ADR-0016）。
- sweep 有硬预算：达到上限就停止并在输出中报告剩余数量，不无限运行。
- 不做“按总容量驱逐活跃 Thread”。容量压力由 artifact 配额与显式 `thread delete` 处理。

### 3. Archive

- `thread archive <threadId>` 追加 `thread.archived` 并 barrier；此后 reducer 拒绝新记录。
- Archive 是**生命周期标记**，不删除任何数据：journal、artifact、projection 行全部保留，`lifecycle` 变为 `archived`。
- Archive 后可 `resume` 拒绝（`thread_archived`），可 `show`/`export`，可由 retention sweep 在 TTL 后删除。
- Archive 不改变 artifact 引用集合，不做 GC。

### 4. Delete：marker-first，可重入

删除是存储生命周期操作，不是领域状态，因此不引入新的 journal record 类型，而是写入一个 durable marker：`threads/<id>/.nexora-deleting`。

步骤（全程持有 fenced lock，直到第 4 步结束）：

1. 获取 exclusive lock；失败则 fail closed（`Thread lock is already held`），不降级为无锁删除。
2. 对 journal 做 barrier，确认已有记录不再变化。
3. 写入 `.nexora-deleting`（内容含 `threadId`、`requestedAt`、`reason`），`fsync` 文件并同步父目录；这一步是删除意图的唯一 durable 证据。
4. 关闭 journal、释放 lock。
5. 在一个 SQLite transaction 中删除该 Thread 的 projection 行，并执行 `PRAGMA wal_checkpoint(TRUNCATE)`。
6. `rm -rf threads/<id>`（journal、segment、artifact、lock、fencing、repair evidence、marker 一起消失），同步 `threads/` 父目录。
7. 输出 `{ type: "thread.delete", status: "deleted", removedArtifacts, removedBytes }`。

崩溃窗口与收敛：

| 崩溃点 | 残留状态 | 下次启动/命令的处理 |
| --- | --- | --- |
| 写 marker 前 | 无变化 | 视为未删除 |
| marker 已 durable，未清 projection | marker + journal + projection | 看到 marker 即继续第 5–6 步 |
| projection 已清，目录未删 | journal + marker | 继续第 6 步 |
| 目录已删，marker 随目录消失 | 无残留 | 完成 |
| 目录已删，但 projection 行仍在（顺序异常） | projection 行无 journal | reconcile：journal 不存在则删除 projection 行 |

- 任何一步失败都保留 marker 并返回可重试错误；重复执行必须幂等。
- 删除期间不允许其他进程 resume；lock 未获取时不得触碰 journal 或 marker。
- 不承诺物理擦除；输出必须说明这一点。

### 5. Retention sweep（`nexora gc`）

首版只提供显式命令，不在 CLI 启动时自动执行，避免“打开工具即删数据”。

顺序与规则：

1. **Reconcile**：projection 中 journal 目录已不存在的行 → 删除；`threads/` 中 marker 存在 → 完成删除。
2. **Archived TTL**：`lifecycle === "archived"` 且 `archivedAt` 早于 `archivedTtlDays` 的 Thread → 执行第 4 节删除流程；有 lock 的跳过并报告 `skipped_locked`。
3. **Orphan artifact**：对每个 Thread 执行引用扫描（`scanOrphans`），未被任何 journal record 引用且超过 `orphanArtifactGraceMs` 的 artifact 删除；临时文件直接删除。
4. **Lock evidence**：`.nexora-lock-repair-evidence/` 超过 `lockEvidenceTtlDays` 删除。
5. 每步都受 `maxThreadsPerSweep` / `maxBytesPerSweep` 预算约束；达到预算即停止并报告 `truncated: true`。

`--dry-run` 只输出计划（`threadId`、动作、字节数），不产生任何写入。

### 6. Export

- 范围：单个 Thread；输出必须是显式 `--out <path>`，不默认写入 state 目录。
- 格式：`records.jsonl` + `manifest.json`：
  ```json
  {"protocol":"nexora.export","version":1,"threadId":"...","exportedAt":"...",
   "recordCount":42,"canonical":false,"filtered":["provider_opaque_state"],
   "includeArtifacts":false,"artifacts":[]}
  ```
- 默认**排除** `provider_opaque_state` 的 `modelItem.appended` 记录（ADR-0032）；被过滤时 `canonical:false` 且 `filtered` 显式声明，导出物不能被当作可重放 journal 导入。
- `--include-artifacts` 时把 artifact 内容复制到 `artifacts/<sha256>.bin`，并受 `maxExportArtifacts` / `maxExportBytes` 限制；超限整体失败，不产生部分导出。
- 导出文件权限 `0600`，目录 `0700`；写入使用临时目录 + rename，失败不留下半成品。
- 导出不修改源数据、不取得 lock 的写权限以外的能力；导出期间允许源 Thread 继续写，导出只包含开始时的稳定前缀（barrier 后的 confirmed prefix）。

### 7. Projection 一致性

- delete 完成后 projection 不得再有该 Thread 的行；`list`/`show` 不得回退到已删除数据。
- projection 可随时整库删除重建：重建只从存在的 journal 出发，不存在 journal 的 Thread 不重建。
- archive 只更新 projection 的 `lifecycle` 字段（由 `thread.archived` record 投影），不删除行。

### 8. CLI 命令面

```text
nexora thread archive <threadId> [--state-dir <path>]
nexora thread delete  <threadId> [--state-dir <path>] --yes
nexora thread export  <threadId> --out <path> [--include-artifacts] [--state-dir <path>]
nexora gc [--dry-run] [--state-dir <path>]
```

- `thread delete` 非交互必须显式 `--yes`，否则退出码 2；输出不得包含会话正文。
- 所有命令在 Windows 上沿用 ACL hook 规则：无已验证 ACL 时 fail closed。
- 退出码：0 成功；1 失败/不可执行（锁、ACL、IO）；2 参数错误。

### 9. 诊断与审计

- 每次 delete/gc 输出结构化摘要：`threadId`、动作、删除字节数、artifact 数、耗时、是否 truncated。
- 不记录会话正文、artifact 内容或 opaque payload。
- marker 内容只含 `threadId`、时间与原因枚举，不含路径外的用户数据。

## 替代方案

### 直接 `rm -rf` Thread 目录

未采用。崩溃后无法判断删除是否完成，projection 与 artifact 可能长期残留，也无法向用户证明删除意图。

### 软删除（只标记 lifecycle）

未采用。数据仍保留在 journal/artifact 中，与用户“删除”的预期不符；retention 也无法收敛。

### 用 journal record 表达删除

未采用。删除后 journal 本身必须消失，record 无处可回放；marker 是存储层事实，不需要进入领域状态机，也不应让 replay 出现“已删除 Thread”的中间态。

### 物理安全擦除

未采用。SSD、文件系统日志、swap、系统备份与快照不受应用控制；输出必须明确这是逻辑删除。

### 启动时自动 sweep

未采用首版。启动即删除会放大误配置风险；先提供显式 `gc`，后续如需自动化必须单独评审。

## 后果

- 删除可重入、可观察，且不会让 projection 成为残留副本；
- 导出默认更安全，但被过滤的导出不能作为 canonical journal 重放；
- 需要新增 marker 写入、projection reconcile 与 sweep 预算控制；
- 删除期间持有独占锁，长时间运行的 resume 会短暂阻塞删除；
- 归档 Thread 的 artifact 在 TTL 内仍占用空间。

## 验证

- 每个崩溃窗口（写 marker 前/后、清 projection 后、删目录后）都有注入测试，且重复执行收敛；
- delete 后 projection 无行、`threads/<id>` 不存在、artifact 全部消失；
- projection 整库删除后重建不包含已删除 Thread；
- gc dry-run 不产生写入，预算截断有明确输出；
- archived TTL 只删除超期且无 lock 的 Thread；
- orphan artifact grace 内不被删除，引用中的 artifact 永不删除；
- export 默认不含 opaque state，`--include-artifacts` 超限整体失败且无半成品；
- 导出文件权限 `0600`，Windows 走 ACL hook；
- 删除/导出过程中不输出会话正文。

## 实现进度

已落地（存储层）：

- `threadDeletionMarkerPath` 与 `delete-thread-storage.ts`：durable `.nexora-deleting`（0600 + 文件/目录 sync）、`readThreadDeletionMarker`（损坏时仍视为 present 以保持收敛）、`writeThreadDeletionMarker`；
- `deleteThreadStorage`：state 目录隐私校验 → 独占 lock → marker → best-effort journal barrier → 释放锁 → projection purge 回调 → 删除目录 → `threads/` 父目录 sync；返回 artifact 数量/字节与 `resumed`；对已删除 Thread 幂等并仍执行 projection 清理；lock 被占用时 fail closed 且不写 marker。

- `ProjectionStore.deleteThread`：in-memory、SQLite core（单事务删除 + 行级 change 计数 + `wal_checkpoint(TRUNCATE)` + reducer cache 失效）、worker 协议与 store facade 全链路；`deleteThreadStorage` 已通过真实 worker 验证 projection 清空。

- `nexora thread archive <threadId>`：fenced lock + Actor 追加 `thread.archived` 并 barrier，projection 通过 `ThreadProjectionSync` 同步 lifecycle；重复 archive 返回 `already_archived`，archived 后 `resume` 返回 `thread_archived`。
- archive/resume 的 CLI Actor 使用独立 record/command id 前缀（`archive-*` / `resume-*`），避免与既有 `record-N` 冲突触发 fault。

- `nexora thread delete <threadId> --yes`：缺 `--yes` 时 exit 2；通过 `deleteThreadStorage` 删除 journal/artifact/marker 并调用 `ProjectionStore.deleteThread`；输出 `status/resumed/removedArtifacts/removedBytes/scanTruncated`；已删除 Thread 幂等返回 `already_deleted`；锁被占用 fail closed。

- `export-thread-storage.ts` + `nexora thread export <threadId> --out <path> [--include-artifacts]`：barrier 后取 confirmed prefix、默认过滤 `provider_opaque_state`（manifest `canonical:false` + `filtered`）、artifact 数量/字节上限、临时目录 + rename、0600/0700 权限、目标已存在或超限时整体失败且无半成品。

- `application/maintenance/thread-gc.ts` + `nexora gc [--dry-run]`：projection 中 journal 缺失的行 reconcile、未完成的 marker 删除续跑、archived TTL、orphan artifact grace、lock repair evidence TTL，受 `maxThreadsPerSweep` / `maxBytesPerSweep` 预算限制并报告 `truncated`；`--dry-run` 不产生任何写入。

验收范围外：backup 继承策略。`thread resume` 对 archived Thread 已 fail closed（`thread_archived`）。

## 复审条件

## 复审条件

- 需要自动 retention（定时或启动时）或按容量驱逐；
- backup、跨设备同步或云端副本进入范围；
- 法规要求可验证删除、审计日志或数据驻留；
- export 需要可重新导入的 canonical 格式；
- artifact 去重/共享导致引用计数需要跨 Thread 生命周期管理；
- Thread 数量或单 Thread 体积使 sweep 预算模型失效。
