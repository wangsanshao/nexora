# ADR-0031：Durability Contract 与故障模型

## 状态

Accepted

GitHub Actions runs `33180866893` 和 `33183557946` 已在六格矩阵通过 process-crash、lock/fencing、file sync、目录 capability、rename、artifact ordering 和 fail-closed contract。当前没有任何组合获得 OS-crash 或断电级真实副作用资格。阶段 6 按下面的「Tier P 范围」开放了单一 write 工具（`apply_patch`）的进程崩溃级使用；`process`、`network` 与 OS-crash 级承诺仍然关闭。

**阶段 6 OS-crash 证据更新（2026-12-17）**：macOS + APFS 已取得 `os-crash` 档——证据为 libuv `uv__fs_fsync` 在 darwin 上发 `fcntl(F_FULLFSYNC)` 的源码级追溯 + Apple `fsync(2)` 文档对 F_FULLFSYNC 的定义 + SIGKILL 注入 harness（恢复路径正确性）。声明机制与证据边界见 [ADR-0057](./ADR-0057-macos-apfs-os-crash-evidence.md)；本 ADR 的「真实副作用最低要求 OS-crash 级」结论不变，`process`/`network` 仍单独决策。

## Windows 目录同步补充（2026-11-02，已实现）

Windows 没有 Node 可用的目录句柄。实现位于 `adapters/persistence/windows-durability.ts`：

- 用系统 `csc.exe` 把约 40 行 C# 编译成 `%TEMP%\nexora-durability-v1\NexoraVolume.exe` 并缓存；C# 只用 `CreateFileW(GENERIC_READ | GENERIC_WRITE, FILE_FLAG_BACKUP_SEMANTICS) + FlushFileBuffers` 与 `MoveFileExW(MOVEFILE_WRITE_THROUGH)`。
- 每次 flush/rename spawn 该 exe（约 20–40ms）；`csc.exe` 不可用时回退到 PowerShell `Add-Type` 编译 DLL（约 300ms/次）。两种路径的编译或非零退出都 fail closed，不会假装成功。
- 目录同步同时收敛到契约：barrier 是文件级 sync；只有新建目录项或 rename 才同步父目录（JSONL 在首次创建 journal 时同步一次，segmented journal 在 segment/rotation/manifest 发布时同步）。这修正了此前每个 barrier 都同步父目录的过度实现。

后果：Windows 上 durability probe 可以报告 `directorySyncVerified: true`，但 `StateDurabilityCapability.verified` 仍为 `false`，`ProductionSideEffectSafetyGate` 继续拒绝 write/process 副作用，直到阶段 3 门槛开启。评估与实测数据见 [Windows 目录 Durability 评估](../spikes/windows-durability.md)。

## 阶段 6 Tier P 范围（2026-11-04，已实现）

### 声明

可用存储与工况声明 **process-crash** 级：barrier 覆盖的连续 journal 前缀在进程被杀或崩溃后可恢复，`executionStarted` 与终态输出不会随进程消失。**不声明** OS 崩溃或断电级：这些窗口内 `executionStarted` 可能丢失，而副作用已经落盘，恢复无法区分"未执行"与"已执行但无记录"。

### 为什么只开 `apply_patch`

`apply_patch` 的更新/删除/移动 change 都带 `expectedSha256`，新建以目标不存在为前置（见 [ADR-0060](./ADR-0060-apply-patch-file-operations.md)）。重复执行会在 preimage 校验或目标存在性检查处失败，因此 at-least-once 退化为**可检测的错误**，而不是静默二次写入。`process`（父进程被杀后子进程可能继续运行）与 `network`（重复请求无法用本地状态判定）没有等价保护，保持关闭，即使未来达到 os-crash 级也需要单独决策。

### 门禁条件（全部满足才允许）

1. 存储能力 `tier >= process-crash`：原语探针通过，且 state 目录位于白名单本地文件系统（macOS APFS；Linux ext2/3/4、xfs、btrfs）。Windows、网络挂载、FUSE/同步盘与无法识别的挂载一律 `tier: none`（`durability_local_filesystem_unverified`）。
2. 工具在本次 invocation 的写工具白名单内（当前只有 `apply_patch`）。
3. 工具声明 `duplicateExecutionGuard: "preimage"`。
4. 操作者提供三层显式开关：`--allow-apply-patch`（权限/policy）、`--accept-process-crash-durability`（durability 档）、`--accept-metadata-loss`（ACL/xattr/timestamps 可能变化）。三者都是 per-invocation，项目配置、环境变量之外的配置文件与 per-turn 覆写都不能开启。
5. policy/approval 仍独立生效；缺少 approval 时按拒绝处理。

任一条件不满足时 gate 返回固定码：`production_durability_unverified`、`durability_local_filesystem_unverified`、`write_tool_not_allowed`、`duplicate_guard_missing`、`production_side_effect_not_allowed`。

### 可观测性

- 日志记录 `storage.durability`（`status` = tier，`code` = reason）。
- TUI 状态行显示 `durability: <tier>`，不再用 "verified/unverified" 掩盖档位。
- `doctor` 的 `sandbox` 检查注明写工具需要上述开关。

### 已知风险

- OS 崩溃或断电可能造成"已修改但无记录"或"有记录但未修改"；前者只能靠用户检查，恢复不会自动重试（uncertain 语义只在 journal 仍可读时生效）。
- 没有 crash-injection 证据，因此不得把本档描述为数据安全或断电安全。
- 网络盘/同步盘用户仍只能只读；这是有意的 fail closed。

## 背景

Nexora 以 JSONL journal 为事实源，以 SQLite 为可删除重建的投影，并在真实副作用开始前持久化 `tool.executionStarted`。如果“已写入”“已 flush”与“在声明的故障模型下 durable”没有严格区分，系统可能在崩溃后：

- 丢失已确认 record；
- 重复执行状态未知的副作用；
- 让 manifest 引用未提交 segment；
- 让 journal 引用尚未 durable 的 artifact；
- 让 SQLite 展示 journal 中不存在的事实；
- 让失去 lock 的旧 writer 继续 append；
- 在网络或未知文件系统上给出无法兑现的安全承诺。

Node stream `flush`、`finish` 或 write callback 只能说明数据已交给运行时或操作系统，不能证明文件已同步至存储栈。首次创建文件、segment rotation，以及 manifest/artifact 的原子 rename 还涉及父目录项；只同步文件不足以证明 rename 结果在 OS 崩溃或断电后仍存在。

Nexora 的目标平台包含 macOS、Linux、Windows，实际 state 目录可能位于本地文件系统、网络挂载、FUSE/同步盘、虚拟卷或无法识别的存储栈。不同组合不能共享未经验证的承诺。因此需要先定义统一契约，再由 spike 产生支持矩阵。

详细规范见 [DURABILITY_CONTRACT.md](../DURABILITY_CONTRACT.md)。该文件是 sync、rename、rotation、artifact、恢复规则和 spike 断言的唯一规范来源；本 ADR 只记录决策、理由和状态转换条件。若摘要与 contract 冲突，以 contract 为准，并必须在同一变更中修正文档漂移。

## 决策

### 1. 采用显式故障模型与支持矩阵

阶段 0 接受时的矩阵结论是：

- macOS、Linux、Windows × Node 22.13.1/24.20.0：仅验证 process-crash 级恢复与 fail-closed 行为；
- OS-crash：没有已批准组合；
- 断电/控制器：没有已批准组合；
- 真实副作用最低要求 OS-crash 级。因此当前全部目标组合拒绝真实副作用，仅允许无副作用阶段和 ephemeral 读取。

这满足 contract 允许的“没有安全组合时全部 fail closed”接受分支，不把 process kill 证据夸大为 OS durability。

Nexora 分别处理：

1. **进程崩溃/强制退出**：支持矩阵中的基本承诺。barrier 成功覆盖的连续 journal 前缀必须可恢复；恢复也可以包含尚未向调用方返回 acknowledgment 的额外完整 record，且必须由状态机保守处理。
2. **OS 崩溃**：仅在文件 sync、目录 sync、原子 rename 和 fencing 语义均经 spike 证明的组合中承诺。
3. **断电/存储控制器故障**：仅在支持矩阵明确验证存储栈兑现同步语义时承诺，不作跨设备绝对保证。
4. **已验证的本地文件系统**：按 `OS + Node 版本 + 文件系统/挂载 + 原语` 的具体矩阵条目启用对应承诺。
5. **网络或不可验证文件系统**：默认不承诺可靠 sync、rename 与 fencing 组合语义；真实副作用 fail closed。

“路径在本机”不构成本地文件系统证据。无法识别 mount、无法将 capability probe 绑定到实际 state 目录、或无法证明所需原语时，一律按不可验证处理。

### 2. Barrier 是文件级 sync

`barrier` 必须：

1. 在单 writer 有序队列中等待此前 append 成为完整、连续的 JSONL record；
2. 重新验证 Thread lock ownership 与 fencing generation；
3. 对当前 journal 文件执行经支持矩阵批准的文件级 `sync`/`datasync` 等价原语；
4. 仅在全部成功后确认最高连续 sequence。

stream `flush`、`finish`、`end`、`close`、等待 write Promise、定时等待或同步 SQLite 均不能替代 barrier。barrier 超时或结果未知按失败处理，不能乐观确认。

### 3. 创建与 rename 必须提交父目录项

以下操作必须包含父目录同步：

- 首次创建 state、Thread、journal、segment、manifest 或 artifact 路径；
- segment rotation 引入新 segment；
- manifest 临时文件原子 rename 为正式 manifest；
- artifact 临时文件原子 rename 为最终 artifact。

首次创建多级目录时，必须对每一级新目录项的父目录完成必要同步。manifest 和 artifact 使用“同目录临时文件 → 临时文件 sync → 原子 rename → 父目录 sync”。如果目录 sync 或 rename 语义不能证明，该存储组合不能用于有真实副作用的 durable 模式。

### 4. Rotation 与 Manifest 只引用 durable 对象

segment rotation 的决策摘要为：writer 持有 takeover 不能并发完成的 publication critical section，先 barrier 旧 segment，再创建并同步新 segment；manifest 临时文件同步后，在原子 rename 前再次验证 fencing，随后 rename 并同步父目录。父目录 sync 成功后，新 manifest 即成为可恢复事实，即使 acknowledgment 尚未返回。

manifest 不得引用尚未 durable 的 segment。rename 前失败时旧 manifest 仍是恢复基线；rename 后但 acknowledgment 前崩溃时，恢复接受存储栈最终呈现且通过完整性校验的旧或新 manifest。错误会使当前 writer terminal failure，但系统不假设可以回滚已经发布的新 manifest。具体步骤和故障窗口以 durability contract 为唯一规范来源。

### 5. Artifact 先 durable，Journal 后引用

artifact 的提交顺序固定为：

```text
写 artifact 临时文件
→ artifact 文件级 sync
→ 原子 rename
→ artifact 父目录 sync
→ journal append artifact reference
→ journal barrier
→ 确认提交
```

artifact durable 后、journal reference barrier 前崩溃可以产生可扫描的 orphan；不得产生 barrier-confirmed 的悬空引用。durable journal 引用的 artifact 缺失或 hash/大小不符属于完整性损坏，必须 fail closed。

### 6. Lock/Fencing 与 Writer Failure Fail Closed

每次 append、barrier、rotation、manifest 提交和 artifact reference 提交都必须在 takeover 不能并发完成的 mutation critical section 内执行：先进入 critical section，再验证 lock ownership、owner token 和 fencing generation，并持续持有到 write/sync/rename 与 acknowledgment 所需步骤完成。可使用 writer-lifetime OS exclusive lock 或经 spike 证明等价的操作级原子协议；仅在操作前读 token 不可接受，heartbeat 也不能单独授权 takeover。lock/fencing acquisition、续持、critical section 或校验失败时：

- writer 立即进入粘滞的 terminal failure；
- 所有后续 append、barrier 和 acknowledgment 失败；
- 禁止启动新的真实副作用；
- 已开始但无法确认结果的副作用标记为 `uncertain`；
- 不通过删除 lock 文件或只比较 PID 自动 stale takeover。

旧 owner 恢复后必须无法越过新 fencing generation 写入。若目标平台无法证明原子 takeover，取消自动 takeover，使用 fail-closed 的显式 repair。

append、short write、文件/目录 sync、rename、barrier 超时、sequence/checksum/manifest 不变量破坏，也都触发 terminal writer failure。同一 writer 不得在错误后继续并对更高 sequence 返回成功。

### 7. 损坏恢复保守处理

只允许自动截断严格位于最后一个有效连续 record 之后的尾部半行。恢复采用磁盘上的最大连续有效前缀；该前缀可能包含崩溃前尚未返回 acknowledgment 的额外完整 record，不能也无需精确重建进程生前的 acknowledgment 集合。

以下情况必须 fail closed：

- journal 中间存在无法解析记录；
- checksum 不匹配；
- sequence 空洞、重复或回退；
- manifest 引用无效 segment；
- durable journal 存在悬空或内容不匹配的 artifact 引用；
- 无法判断损坏是否仅位于尾部。

不得跳过损坏继续 replay，不得用 SQLite 猜测或补写 journal。人工 repair 必须保留原始证据。

### 8. Uncertain Side Effect 不自动重试

真实副作用只能在 `tool.executionStarted` 通过 journal barrier 后执行。恢复发现 executionStarted 没有 terminal output 时，必须：

- 判定为 `uncertain`；
- 不自动执行、重试或假设失败；
- 将原 Turn 置为 `recoverable/interrupted`；
- 要求用户检查实际状态，并在继续时创建关联的新 Turn。

如果 terminal writer failure 使 `uncertain` output 也无法可靠写入，则 Thread 保持不可写，直到 repair、重新取得 fencing 并创建新 writer；不得绕过 durability 只为补记状态。

### 9. SQLite 永不领先 Journal

顺序固定为：

```text
journal append + barrier(N)
→ SQLite transaction 投影不超过 N 的 records
→ 同一 transaction 更新 watermark ≤ N
```

正常运行期间，未 barrier-confirmed 的 record 不得进入 SQLite。崩溃恢复后可以从 recovered valid prefix 重建，并保守处理额外恢复出的完整 record。启动时如果 SQLite watermark 或投影内容领先 recovered valid prefix，SQLite 整体视为不可信，停止提供投影并从 journal 重建；不得反向修改 journal。SQLite/WAL 自身的同步设置不能替代 journal barrier。

### 10. 无法证明时只允许明确的无副作用降级

对不能证明所需文件 sync、目录 sync、rename 或 fencing 语义的平台/文件系统：

- write、process、network 等真实副作用默认拒绝；
- 不允许以 stream flush、弱 durability 或 warning 后继续作为降级；
- 仅允许用户可见、显式选择的 ephemeral 模式；
- ephemeral 模式只运行经 policy 证明无外部 mutation 的 `none`/只读操作，不承诺 resume 或 crash recovery，也不得在运行中静默升级为副作用模式。

### 11. 分阶段落地

#### 阶段 0：只定义并 Spike

阶段 0 固化本文与 durability contract，编写测试探针，在可丢弃数据上验证目标矩阵。它不交付 production writer，也不启用真实副作用。产物包括支持/不支持矩阵、crash-window 结果和 lock/fencing 证据。

ADR-0031 在 durability 与 lock/fencing spike 完成前保持 Proposed。

#### 阶段 3：最小生产实现

真实副作用启用前必须交付：

- production 单 writer、有界队列、文件级 barrier 与 terminal failure 传播；
- 最小可靠 Thread exclusive lock/fencing enforcement；
- `executionStarted → barrier → execute → output → barrier`；
- 最小 durable artifact store，遵守 artifact 先 durable、journal 后引用；
- uncertain recovery、orphan 启动扫描和存储容量保护；
- 不支持矩阵上的真实副作用 fail closed。

阶段 3 可以使用满足当期范围的最小物理 journal 布局；若引入 rotation/manifest，则不得弱化本文协议。

#### 阶段 4：完整化

阶段 4 完成 manifest + 有界 segments、rotation/checksum/归档、完整 acknowledgment 生命周期、lock heartbeat 与 stale repair UX、artifact 引用追踪/GC/retention/配额、SQLite worker/watermark/migration/rebuild，以及完整 corruption/recovery 测试。

## 替代方案

### 将 stream flush 视为 durable

未采用。它不能证明数据越过 OS page cache，也不能提交 rename 后的父目录项，会制造虚假的 barrier acknowledgment。

### 只同步文件，不同步父目录

未采用。首次创建和 rename 的目录项在 OS 崩溃或断电后可能丢失，导致已同步文件不可达、manifest 回退或 artifact 悬空。

### Journal 先引用 Artifact，再异步补写 Artifact

未采用。crash 会产生 barrier-confirmed 悬空引用，破坏 canonical history。选择先 durable artifact，代价只是可能产生可扫描 orphan。

### SQLite 与 Journal 并行提交或以 SQLite 为恢复源

未采用。双事实源无法提供原子提交；SQLite 领先时可能把未 durable 的工具状态当成事实。SQLite 必须位于 journal barrier 之后并保持可重建。

### 所有文件系统 best effort，失败仅告警

未采用。真实副作用依赖 executionStarted 的可靠持久化；无法证明时继续执行可能造成不可检测的重复副作用。安全优先于功能可用性。

### 自动删除 stale lock 后接管

未采用。PID、heartbeat 或 lock 文件年龄不能 fence 住暂停后恢复的旧 writer。没有原子 takeover 证据时必须人工 repair。

### 对 uncertain 副作用自动重试

未采用。通用 CLI 无法知道外部修改是否已经完成，自动重试会放大为重复命令、重复文件修改或重复网络操作。

## 后果

### 正面影响

- barrier 的含义可测试，不再混淆 stream flush 与稳定存储。
- journal、manifest、artifact 与 SQLite 有单一提交顺序。
- crash 后恢复只接受可证明的连续事实前缀。
- lock/fencing 或存储能力不足时不会冒险执行真实副作用。
- 阶段 3 的最小安全门槛与阶段 4 的完整恢复范围清晰分离。

### 代价

- 每个关键 barrier、首次创建和 rename 需要文件/目录同步，增加延迟与 I/O。
- 需要维护按 OS、Node、文件系统和挂载类型划分的支持矩阵。
- 部分 Windows、本地虚拟卷、网络挂载或同步盘可能只能运行无副作用 ephemeral 模式。
- artifact 先提交会产生 orphan，需要启动扫描和后续 GC。
- 无可靠 stale takeover 的平台需要人工 repair，降低自动恢复便利性。
- 一旦 writer 进入 terminal failure，必须重开和验证，不能简单重试继续写入。

## 验证

### 阶段 0 已完成验证

在 Node 22.13.1/24.20.0 和 macOS/Linux/Windows runner 上已验证：

1. barrier 使用文件级 sync，不依赖 stream flush；
2. 首次创建、artifact/manifest 临时文件 sync、rename 与目录 sync capability；
3. artifact durable、journal reference append/barrier 的 process-crash 窗口；
4. 独立子进程 kill 后最大连续 journal 前缀、尾部半行和中间损坏；
5. lock acquisition/generation/manual repair、append/barrier ownership 与 sticky failure；
6. 目录 sync unsupported 时 artifact reference/patch 在第一次副作用前 fail closed；
7. 所有 OS-crash/断电组合不获真实副作用资格。

### 阶段 3/4 必须验证

1. 完整 segment rotation、manifest generation 和 publication critical section fault matrix；
2. 任一 I/O/sync/rename/lock 错误后 production writer 的所有后续 acknowledgment 失败；
3. `executionStarted` 后崩溃恢复为 uncertain 且不自动重试；
4. SQLite watermark 不领先 journal，删除 DB/WAL/SHM 后 rebuild；
5. 实际 state mount 的网络/FUSE/同步盘/未知文件系统 capability；
6. ephemeral 模式不执行 write/process/network；
7. 若启用真实副作用，至少一个组合的 OS-crash 证据。

每个支持矩阵条目必须记录 OS/版本、Node 版本、文件系统与挂载选项、所用原语、官方语义依据、自动化结果、无法自动化部分的复现实验、承诺故障等级和限制。API 存在或单次 happy path 不构成充分证据。

## 接受与实现条件

本 ADR 已按 [DURABILITY_CONTRACT.md 的阶段 0 保守门槛](../DURABILITY_CONTRACT.md#15-adr-0031-接受与实现门槛)接受：六格 process-crash/fail-closed 证据通过，并明确“阶段 3 真实副作用全部 fail closed”。

Production writer、uncertain recovery、SQLite rebuild、完整 rotation、实际 mount capability 和 OS-crash 支持仍是阶段 3/4 实现门槛；Accepted 不得被解释为这些能力已经交付，也不得用 best effort 替代证据。

## 复审条件

满足以下任一条件时必须复审：

- 支持的 OS、Node 版本、文件系统、挂载方式或存储后端变化；
- Node 文件同步、目录句柄、rename 或 lock API 语义变化；
- 引入 native helper、远程执行、云同步、跨设备 artifact 或新的数据库事实源；
- 修改 journal segment/manifest 布局、artifact 命名/提交协议或 SQLite 投影顺序；
- 故障注入发现 barrier-confirmed record 丢失、双 writer、悬空 durable 引用或 SQLite 领先；
- 生产证据表明某个已支持矩阵条目不能兑现声明的故障等级。

复审期间，受影响矩阵条目的真实副作用必须降为 fail closed，直到新证据和 ADR 更新完成。
