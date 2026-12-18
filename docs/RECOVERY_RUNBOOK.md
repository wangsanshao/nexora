# Nexora Recovery Runbook

> 状态：1.0 草案（阶段 8）
>
> 本文给出 Nexora 本地状态损坏时的定位与恢复步骤。它只描述**当前代码真实存在**的恢复能力，并逐条对齐 [`nexora doctor`](./adr/ADR-0042-doctor-diagnostics-and-bundle.md) 的检查项与 [DURABILITY_CONTRACT.md](./DURABILITY_CONTRACT.md) 的故障模型。任何本文未列出的"自动修复"都不存在；遇到未覆盖的损坏请按第 7 节升级为人工处理。

## 目录

1. [前置：状态目录与诊断入口](#1-前置状态目录与诊断入口)
2. [journal 损坏恢复](#2-journal-损坏恢复)
3. [SQLite 投影重建](#3-sqlite-投影重建)
4. [凭据文件损坏](#4-凭据文件损坏)
5. [config 损坏](#5-config-损坏)
6. [锁残留](#6-锁残留)
7. [其他场景与升级](#7-其他场景与升级)

## 1. 前置：状态目录与诊断入口

### 1.1 状态目录布局

状态目录（state root）由高到低依次来自：`--state-dir` > 配置 `stateDir` > 环境变量 `NEXORA_STATE_DIR` > `$(tmpdir)/nexora-stage2-state`（见 `cli/commands/shared.ts` 的 `defaultStateRoot` 与 `cli/commands/doctor.ts`）。

关键路径（相对 state root，见 `adapters/persistence/state-directory.ts`）：

| 路径 | 含义 |
| --- | --- |
| `threads/<encoded-threadId>/journal.manifest.json` | 分段 journal 的 manifest |
| `threads/<encoded-threadId>/journal.jsonl` | legacy 单文件 journal |
| `threads/<encoded-threadId>/journal-segments/<segmentId>.jsonl` | journal 分段 |
| `threads/<encoded-threadId>/artifacts/sha256/<xx>/<hash>.bin` | 大输出/文件正文 artifact |
| `threads/<encoded-threadId>/.nexora-lock/` | Thread 独占锁目录 |
| `threads/<encoded-threadId>/.nexora-fencing-generation.json` | fencing generation |
| `threads/<encoded-threadId>/.nexora-deleting` | 删除标记 |
| `threads/<encoded-threadId>/.nexora-lock-repair-evidence/` | 锁 repair 证据归档 |
| `projection.sqlite`（及 `-wal`/`-shm`） | 可删除重建的 SQLite 投影 |
| `projection-backups/` | 投影损坏诊断备份（有界，默认保留 3 份） |

### 1.2 诊断入口

首选只读诊断：

```bash
nexora doctor --human                       # 人类可读的 20 项只读检查（--bundle 时额外一项 bundle）
nexora doctor --bundle ./diag.json          # 生成 0600 的可分享 bundle（脱敏投影）
nexora doctor --state-dir <path>            # 显式指定状态目录
```

doctor 是**只读、无副作用**的：不打开 SQLite、不取锁、不 spawn `rg`/`git`、不写 state 目录。`journal` 检查只验证 manifest 结构与末段尾行，不做完整 replay；语义损坏要由 `thread` 命令或产品恢复路径暴露（ADR-0042）。

## 2. journal 损坏恢复

### 2.1 症状与定位

```bash
nexora doctor --human
# journal    fail  0 healthy, 2 legacy, 1 invalid
# storage    fail  storage_unreadable        （threads 根不可读）
```

`journal` 检查（`doctor.ts` 的 `checkJournal`）对每个 Thread 目录判定三类：

- `healthy`：存在 `journal.manifest.json` 且 manifest 通过结构校验（`kind/schemaVersion/threadId/segments/relativePath`），所有分段存在且末段最后一行是 JSON 对象；
- `legacy`：无 manifest 但存在 `journal.jsonl`（阶段 4 前的旧布局，仍可读）；
- `invalid`：两者都不满足（manifest 结构非法、分段缺失、尾行非 JSON）。

### 2.2 恢复边界（对齐 DURABILITY_CONTRACT §9）

- **尾部半行**：恢复自动丢弃最后一个有效、连续、checksum 正确 record 之后的半行，并保留磁盘上的最大连续有效前缀（§9.1）。这不需要人工干预，重启/重开时自动完成。
- **中间损坏**：有效 record 之间出现无法解析的行、checksum 不匹配、sequence 空洞/重复/回退、manifest 引用缺失/非法分段、durable journal 引用的 artifact 缺失或 hash/大小不符——**必须 fail closed，不得跳过损坏继续 replay**（§9.2）。
- 恢复不得以 SQLite 补写 journal，不得自动覆盖原数据（§9.2）。

### 2.3 恢复步骤

1. 用 `nexora thread show <thread-id>` 触发读取路径：若投影缺失，`thread show` 会用 `ThreadProjectionSync` 从 journal 重放重建投影（`cli/commands/thread.ts` 的 `rebuildThreadProjection`）。中间损坏会在此暴露为失败。
2. **无 CLI 修复命令**。当前不存在自动或交互式修复 journal 中间损坏的命令；`repair` 是 `DirectoryThreadLockManager` 上的程序化接口（见第 6 节），只覆盖锁，不覆盖 journal 语义损坏。
3. 若确认是尾段尾部的半写（doctor 报 `invalid` 但 manifest 结构完好、仅末行非法），该状态应由恢复路径按 §9.1 截断；不要手工删改分段文件，否则会制造中间损坏。
4. 若为中间损坏且会话可丢弃：用 `nexora thread delete <thread-id> --yes` 删除该 Thread（含 journal/artifact/投影行），或 `nexora thread archive` 归档。删除会走 marker-first 可重入删除（ADR-0038）。
5. 若会话不可丢弃：保留原始文件作为证据，升级为人工处理（第 7 节），不要用 SQLite 反向补 journal。

## 3. SQLite 投影重建

### 3.1 症状与定位

```bash
nexora doctor --human
# projection  warn   present; not opened by read-only diagnostics
# projection  warn   missing; rebuilt on first use
# projection  warn   projection_unavailable
```

doctor 只检查 `projection.sqlite` 是否存在且是 regular file，**不打开数据库**，因此它不能报告 corruption 或 schema 版本（ADR-0042 的刻意取舍）。

运行期症状：

- 投影损坏：`openProductionThreadProjection` 捕获 `SQLITE_CORRUPT`/`SQLITE_NOTADB`/`not a database`/`database disk image is malformed`，自动备份并重建，stderr 输出 `Projection: recreated after corruption`（`adapters/persistence/production-thread-storage.ts`、`cli/surface.ts`）。
- 其他打开失败（如 schema 更新）：fail closed，`thread` 命令打印 `Projection: unavailable (sqlite_projection_unavailable)`。

### 3.2 恢复能力（对齐 DURABILITY_CONTRACT §11 与 ADR-0005）

- SQLite 只是投影，**JSONL journal 是唯一事实源**。删除 DB/WAL/SHM 后必须能仅凭 journal 与 artifact 重建（§11）。
- 投影损坏时：备份 DB/WAL/SHM 到 `projection-backups/`（有界，默认保留 3 份，`0600`），删除原文件，重建空库，再由 journal 重放（`production-thread-storage.ts` 的 `openProductionThreadProjection`）。
- 若 SQLite watermark 领先 recovered valid prefix：投影整体视为不可信，备份后从 journal 重建，**不得反向修复 journal**（§11）。

### 3.3 恢复步骤

1. 运行 `nexora thread list`（或任一打开投影的命令）。若自动恢复成功，投影会被重建并继续。
2. 若打印 `Projection: recreated after corruption`，表示已自动备份+重建；备份保留在 `projection-backups/` 供诊断。
3. 若投影始终不可用（`sqlite_projection_unavailable`），可手动删除投影文件后重建（journal 不受影响）：

   ```bash
   # 仅删除投影，不动 journal；会丢失索引，下次打开重建
   rm -f <state-root>/projection.sqlite <state-root>/projection.sqlite-wal <state-root>/projection.sqlite-shm
   nexora thread list --state-dir <state-root>
   ```

4. 单 Thread 的投影缺失也可用 `nexora thread show <thread-id>` 触发 `rebuildThreadProjection` 按需重建。
5. 确认 `nexora doctor --human` 的 `projection` 变为 `present` 或 `missing; rebuilt on first use`。

注意：删除投影前若想保留诊断证据，先复制 `projection.sqlite*` 到别处；`projection-backups/` 只保留最近 3 份，会被轮转清理。

## 4. 凭据文件损坏

两类凭据存储：macOS keychain（OpenAI 及各 provider 的 API key，产品只读不写）与 MCP OAuth token 文件（`~/.nexora/mcp-oauth/`）。

### 4.1 OpenAI / provider API key（keychain 只读）

产品**不写、不轮换、不删除** keychain（ADR-0017）。因此不存在"keychain 条目损坏"的产品恢复：产品只读，读取失败分类为 `missing`/`denied`/`unavailable`，对应 doctor 的 `credential`/`credential-source`/`keychain` 检查。

恢复动作由用户执行系统工具，例如 macOS：

```bash
security add-generic-password -U -s nexora -a openai -w   # 交互输入，不进历史
```

（per-provider：`-a <provider>`，见 ADR-0045 P8；仅 `NEXORA_KEYCHAIN=1` 时启用。）

### 4.2 MCP OAuth token 文件

症状与定位：

```bash
nexora doctor --human
# mcp-oauth  warn   0 authenticated, 1 needs-login
nexora mcp status --config <doc>   # authStatus: needs-login（损坏/不安全文件也报 needs-login，见下）
```

运行时错误码（ADR-0048）：

- `mcp_oauth_failed (mcp_oauth_store_insecure)`：目录/文件权限过宽、symlink、多硬链接、非当前用户属主（POSIX）——**只拒绝，不自动修复**，因为过宽的凭据文件可能已被他人读取。
- `mcp_oauth_failed (mcp_oauth_store_corrupt)`：文件内容非法（JSON 解析失败、字段类型错误、超 64 KiB）。
- `mcp_oauth_failed (mcp_oauth_store_locked)`：跨进程锁超时（默认 30 s）。
- `mcp_auth_required`：无 token、无 refresh token、refresh 被拒、刷新后仍 401。

恢复步骤：

1. **损坏文件（`mcp_oauth_store_corrupt`）**：重新登录即可覆盖——`nexora mcp login <server>` 会在锁内原子写回新记录；或先 `nexora mcp logout <server>` 删除再 `login`。
2. **不安全文件（`mcp_oauth_store_insecure`）**：`logout` 仍能删除该文件（`delete` 在目录过宽时也能清文件）；删除后重新 `login` 会以 `0700`/`0600` 重建。若目录本身权限过宽，先修复目录权限再 `login`。
3. **锁残留（`mcp_oauth_store_locked`）**：锁文件 `<key>.lock` 会在属主进程消失、或锁龄超过 5 分钟、或内容无法解析且超过 5 秒时被打破（`oauth-store.ts` 的 `#breakIfAbandoned`）；通常等待后重试即可，无需手工删锁。
4. **`logout` 不撤销 token**：`logout` 只清本地文件（`remoteRevocation: false`），被复制出去的 token 过期前仍有效（ADR-0048 已知限制）。

注意：`mcp status` 对不安全/损坏凭据文件显示 `needs-login` 而非报错，与运行时的 `mcp_oauth_store_insecure` 不一致（ADR-0048 已知取舍）。定位损坏文件请以运行时 stderr 的固定码为准。

## 5. config 损坏

### 5.1 症状与定位

```bash
nexora doctor --human
# config     fail   CONFIG_INVALID / CONFIG_SCHEMA_UNSUPPORTED / CONFIG_UNSUPPORTED_KEY
```

doctor 不再在配置解析阶段提前退出，而是把配置失败作为 `config: fail` 检查项报告，退出码 1（ADR-0042）。错误码只报固定码，不含文件正文、路径或值。

配置文件（`adapters/config/config-files.ts`）：

| 文件 | 层 |
| --- | --- |
| `~/.nexora/config.jsonc` 或 `~/.nexora/config.toml`（两者同时存在即错误） | user |
| `<workspace>/.nexora/config.jsonc` 或 `config.toml` | project |
| `~/.nexora/trust.json`（及 `trust.json.bak`） | 项目信任绑定 |
| `~/.nexora/trust.lock` | trust 锁（存在即无法确认信任） |

### 5.2 错误码含义与恢复

- `CONFIG_INVALID`：文档格式/结构非法、两个格式并存、文件过大（>128 KiB）、权限过宽、symlink、多硬链接、未知键、`trust.json` 非法等。**恢复：修正或删除对应层的配置文件**，然后用 `nexora doctor --human` 复核，或 `nexora config` 查看解析结果。
- `CONFIG_SCHEMA_UNSUPPORTED`：文档 `schemaVersion` 高于当前支持的版本（配置格式 v1，ADR-0016）。**恢复：升级 nexora**，而不是改文件。
- `CONFIG_UNSUPPORTED_KEY`：认得但不支持的 Codex 键（仅报键名）。**恢复：从配置中移除该键**。
- `CONFIG_POLICY_VIOLATION`：项目层写入禁止字段（如 `mcp`、`providers`、`profile` 选择等）。**恢复：移除项目层违规字段**；这是安全边界，不是格式问题，不要通过信任来绕过。

### 5.3 注意事项

- 配置分层是逐叶 origin 追踪 + 内容绑定 trust（ADR-0016）。"配置坏了"本身是可诊断结论，不要直接删整个 `~/.nexora` 目录——那里还包含 `mcp-oauth/` 与（若配置了 `stateDir`）可能的敏感数据。
- `trust.lock` 存在时 trust 无法确认：正常由写入流程清理；若残留，确认无并发写进程后按需移除（这属于信任状态维护，产品无自动清理命令，谨慎操作）。
- 项目层配置损坏只会让该工作区按 `untrusted` 处理或报错，不影响用户层与其它工作区。

## 6. 锁残留

### 6.1 症状与定位

```bash
nexora doctor --human
# thread-lock  warn   1 held (owner unknown)
```

`thread-lock` 检查只报告存在 `.nexora-lock` 目录的 Thread 数，**不判断属主是否存活**——只读诊断无法证明写入者已死（ADR-0042）。

### 6.2 恢复边界（对齐 ADR-0029）

- 首版**没有自动 stale takeover**。owner crash 后锁遗留，所有新 writer fail closed（ADR-0029 决策 6）。
- `gc` 会**跳过**持锁 Thread（`skippedLocked`），不会删除。
- 唯一程序化恢复接口是 `DirectoryThreadLockManager.repairAfterConfirmedStop`，它要求：
  - 存在锁目录；
  - `evidence.kind === "recorded-owner-stopped"` 且 `confirmedStoppedPid` 与锁内 `owner.json` 的 `pid` 一致；
  - `process.kill(pid, 0)` 确认该 pid 已不再存活（`processMayBeAlive`）；
  - incomplete acquisition（owner 元数据未产生）**没有可靠证据，repair 被禁用**（`ThreadOwnershipLostError`）。
- 该接口当前**未通过任何 CLI 命令暴露**：没有 `nexora repair` 命令。

### 6.3 恢复步骤

1. 确认持锁进程确实已停止：读取 `<thread-dir>/.nexora-lock/owner.json` 的 `pid`，用系统工具确认该 pid 已不存在（`ps` / `kill -0 <pid>`）。
2. 由于没有 CLI repair 命令，恢复只能通过以下之一：
   - 若只是残留且确认无写入者：当前代码路径**不提供**一键删除锁的入口；`gc` 也不会清理活锁。按 ADR-0029，这属于需要显式人工 repair 的场景，当前版本实际表现为 fail closed（该 Thread 无法继续写入/恢复）。
   - 若 Thread 可丢弃：`nexora thread delete <thread-id> --yes` 会走 marker-first 删除；但若删除路径同样遇到 `ThreadLockHeldError` 则被拒绝，需要先处理锁。
3. 升级为人工处理（第 7 节），保留 `.nexora-lock-repair-evidence/` 目录作为证据；不要直接 `rm -rf .nexora-lock`（会破坏 fencing 证据并可能造成双 writer）。

## 7. 其他场景与升级

### 7.1 磁盘空间不足

```bash
nexora doctor --human
# disk   warn   low free space (N GiB)
# disk   warn   disk_check_unavailable
```

doctor 以 `statfs` 检查剩余空间，低于 1 GiB 告警。恢复：清理 `threads/*/artifacts/` 的 orphan（`nexora gc --dry-run` 预演后 `nexora gc`），或归档/删除旧 Thread（`nexora thread archive/delete`）。`gc` 只处理 archived 超 TTL（默认 30 天）、orphan artifact（24 小时宽限）与陈旧锁证据（7 天），不触碰活跃会话。

### 7.2 日志目录

```bash
nexora doctor --human
# logs   warn   log_directory_unreadable
```

日志默认在 `~/.nexora/logs`（`NEXORA_LOG_LEVEL=off` 时关闭）。日志不可读只影响诊断，不影响会话持久化；修复目录权限或删除旧日志即可。

### 7.3 无法用本文恢复时

以下情况请升级为人工处理，并保留原始文件作为证据：

- journal 中间损坏且会话不可丢弃；
- 锁残留但无法确认属主进程已停止；
- 投影领先 journal（watermark > recovered valid prefix）反复出现；
- 任何"doctor 无法定位、命令行为与本文不符"的情况。

收集诊断时使用 `nexora doctor --bundle <path>` 生成脱敏 bundle（0600，日志经 `doctor-bundle` 投影二次脱敏，不含 Thread/Turn ID、正文、凭据值），不要直接打包 `~/.nexora` 原始目录。
