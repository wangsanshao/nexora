# Windows 目录 Durability 评估

## 状态

评估完成，实现已落地。评估数据来自六格 CI run `41455920719`（Windows 两格提供数据，macOS/Linux 跳过）；实现见 `adapters/persistence/windows-durability.ts` 与 ADR-0031 的 Windows 补充。

## 要解决的问题

Windows 上 Node 无法为目录建立可 flush 的句柄，`syncDirectoryStrict` 因此降级为 no-op（ADR-0031 补充）。后果是 `StateDurabilityCapability` 保持 unverified，真实副作用在 Windows 上继续被拒绝。评估目标是判断是否存在**不引入 npm 依赖或预编译二进制**的方式，恢复目录级 durability。

可执行命令：

```text
pnpm spike:win-durability
```

## 实测数据

Windows Server 2025 runner，Node 22.13.1 / 24.20.0 结果一致：

| 探针 | 结果 |
| --- | --- |
| Node `openSync(dir, "r")` + `fsync` | 失败，`EPERM` |
| P/Invoke `CreateFileW(GENERIC_READ) + FlushFileBuffers` | flush 返回 `ERROR_ACCESS_DENIED (5)` |
| P/Invoke `CreateFileW(GENERIC_READ\|GENERIC_WRITE) + FlushFileBuffers` | **成功，返回 0** |
| P/Invoke `CreateFileW(SYNCHRONIZE\|FILE_WRITE_ATTRIBUTES) + FlushFileBuffers` | flush 返回 5 |
| `MoveFileExW(MOVEFILE_WRITE_THROUGH \| REPLACE_EXISTING)` | 成功，0，约 4–8ms |
| 一次性 PowerShell（含 `Add-Type` 编译） | 总耗时 1.2–1.4s；其中三次 flush 合计 15ms |
| 长驻 PowerShell helper（`Add-Type` 只编译一次） | 20 次 flush：平均 **1.45ms**、中位 1ms、最大 20ms |

Node 版本差异可忽略（22.13.1: 1.1ms 均值，24.20.0: 1.1ms；细分掩码后 1.45ms）。

## 结论

1. **目录 flush 在纯用户态可行**：目录句柄必须用 `GENERIC_READ | GENERIC_WRITE` 加 `FILE_FLAG_BACKUP_SEMANTICS` 打开，`GENERIC_READ` 单用会得到 `ERROR_ACCESS_DENIED`。这是评估中最关键的一条，之前两次失败正是掩码不对。
2. **rename 的写穿透也可行**：`MoveFileExW` 带 `MOVEFILE_WRITE_THROUGH` 成功，成本约 4–8ms，可作为 journal segment/manifest rename 的 Windows 实现。
3. **一次性 PowerShell 不可用于热路径**：`Add-Type` 编译固定成本约 1.2–1.4s，只适合探测，不适合每次 append。
4. **长驻 helper 适合热路径**：编译一次后每次 flush 约 1.5ms，与 POSIX `fsync` 同量级。

## 方案与最终实现

**长驻 PowerShell helper（零依赖）**（评估时推荐；实现时采用了更简单的「编译缓存 exe」变体，见下）

- 首次需要目录 flush 时启动 `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File helper.ps1`，`Add-Type` 加载 P/Invoke。
- 协议：stdin 每行一个命令（`FLUSH <path>` / `RENAME <from> <to>`），stdout 回一行结果（`OK` / `ERR:<win32code>`）；Node 侧串行化，超时即判失败。
- 语义：任何 helper 启动失败、超时、非零返回都**不得**降级为「假装成功」；应保持 `directorySyncVerified=false`，让 durability capability 继续 unverified，副作用继续被拒绝。helper 只是把 capability 从「不支持」变成「可验证」，不能绕过 probe。
- 生命周期：懒启动、空闲超时退出、进程退出时关闭；必须纳入 ADR-0012 的取消与 shutdown 约束（owner + AbortSignal + close ack）。
- 失败处理：helper 崩溃后下一次调用重新拉起；连续失败进入 sticky failure，本进程内不再尝试并保持 unverified，避免半可用状态。

备选（更简单但更慢）：只对**低频**目录事件（state 目录创建、thread 目录创建、journal 首次创建、rename/rotation）使用一次性 PowerShell；需同时把 `syncJournalFile` 的每-append 目录同步去掉，只在文件新建/rename 时同步。这样可以把 1.4s 压缩到进程启动的一次性成本，但会改动 durability 调用点，需 ADR 明确「append 不再承诺目录项 durability」。

不推荐：

- **native helper / 预编译 `.node`**：性能最好，但需要 Windows CI 构建、多架构产物、签名与供应链评估，和「单包零依赖」及 `verify-pack` 假设冲突；留到 1.x 的 native sandbox helper 一起做。
- **卷级 flush（`\\.\C:`）**：需要管理员权限并 flush 整个卷，成本与权限都不可接受。
- **维持现状**：可行但 Windows 永远无法做真实副作用，与「三平台一致语义」的目标冲突。

## 风险与验证项

- `Add-Type` 在受限环境（Constrained Language Mode、禁用 CodeDom）可能失败 → helper 启动即失败，必须 fail closed；需在 Windows CI 上增加「无 CodeDom」场景的负向测试（可选）。
- PowerShell 启动时间（约 300–600ms）会让首次 flush 变慢；可接受，因为只发生一次。
- helper 进程成为额外后台进程，需要 shutdown/abort 测试，避免 cancellation 后残留。
- 需要把上述数据补进 `DURABILITY_CONTRACT.md` 的 Windows 行，并在 ADR-0031 记录「Windows 目录 flush 的具体原语」。

## 最终实现（2026-11-02）

实现没有采用长驻 helper，而是：

1. 把 P/Invoke 代码编译成 `%TEMP%\nexora-durability-v1\NexoraVolume.exe`（系统 `csc.exe`，只编译一次并缓存）；
2. 每次 flush/rename spawn 该 exe（约 20–40ms，远低于 PowerShell 的 ~300ms，也高于长驻 helper 的 1.45ms）；
3. `csc.exe` 缺失时回退到本文实测的 PowerShell `Add-Type` 路径。
4. 同一 exe 还提供 `acl <path>` 子命令，ACL 校验也走它（约 30ms/路径），PowerShell 仅作回退。

之所以不需要长驻 helper：同时把目录同步收敛到契约（barrier 只做文件级 sync），Windows 每次进程只发生少数几次目录同步，20–40ms 的 spawn 成本可以接受，而避免了常驻后台进程的生命周期、取消与崩溃恢复复杂度。

## 下一步

1. 修订 ADR-0031（Windows 行从「不支持」改为「经 helper 支持，helper 不可用时 fail closed」）。
2. 实现 `adapters/persistence/windows-durability-helper.ts`（进程管理 + P/Invoke 脚本），接到 `syncDirectoryStrict` / `renameStrict` 的 Windows 分支。
3. 让 durability probe 在 helper 可用时报告 `directorySyncVerified: true`，但 `verified` 仍由阶段 3 门槛决定。
4. 测试：helper 正常路径、崩溃重启、超时、非零返回、进程关闭清理，以及 Windows 上 `exec --fake` 的目录 flush 计数。
