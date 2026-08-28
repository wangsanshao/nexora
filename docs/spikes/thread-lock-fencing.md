# Thread Lock 与 Fencing Spike

## 状态

阶段 0 结论已形成。GitHub Actions run `33180866893` 已在 macOS、Linux、Windows × Node 22.13.1/24.20.0 通过 fail-closed lock/fencing contract。

## 目标

验证纯 Node 是否能提供阶段 3 所需的最小单 writer 安全边界：

- 原子 exclusive acquisition；
- owner token 与单调 fencing generation；
- crash 后遗留锁 fail closed；
- owner 仍可能存活时拒绝 repair；
- 手工 repair 后 generation 推进；
- stale owner 不能 append/barrier；
- ownership failure 为粘滞 terminal failure。

命令：

```text
pnpm spike:lock-fencing
```

## 实现模型

Spike 使用固定 `.nexora-lock/` 目录的非递归 `mkdir` 作为原子 create-if-absent。Owner metadata 保存在 lock 目录内；generation 独立持久化在 Thread 目录。所有 mutation command 在单 worker queue 中串行。

它明确不实现 heartbeat 自动 takeover。锁 owner crash 后目录继续存在，所有 contender 拒绝，直到人工 repair：

1. owner metadata 完整时，recorded PID 必须与 evidence 匹配，且 `process.kill(pid, 0)` 必须确认该 PID 不存活；
2. acquisition 在 owner metadata 产生前崩溃时，repair 必须使用独立的 incomplete-acquisition evidence，明确确认不存在 writer 并填写原因；
3. 原 lock 目录被 rename 到 evidence 目录，不直接删除；
4. 下一个 owner acquisition 推进 generation。

## 本地结果

- 两个并发进程只有一个 acquisition 成功；
- 第二 contender 在 owner 存活以及 owner crash 后都无法自动取得锁；
- owner 存活时调用 repair 被拒绝；
- 确认 owner 退出后，repair 保留 evidence，新 owner generation 从 1 推进到 2；
- owner metadata/generation 被替换后，旧 writer append 失败并进入 terminal failure，后续 check 仍失败；
- acquisition 在 metadata 前中断形成的空 lock 只能通过显式 incomplete repair 恢复；无 generation 和 generation 已提交两种窗口都已覆盖，后者 repair 后从 4 推进到 5，不复用已提交 generation；
- 当前 APFS 临时目录接受目录 `sync()`。

## 结论

阶段 0 推荐采用：

```text
原子 mkdir acquisition
+ owner token
+ durable monotonic generation
+ actor/worker 内串行 mutation
+ 无自动 stale takeover
+ owner 存活时禁止 repair
+ 显式人工 repair
```

该方案用可用性换取安全，符合当前 fail-closed 分支。它不是 writer-lifetime OS advisory lock，不能抵御同一用户恶意删除/替换 lock path；该对手已明确不在首版 Threat Model 防御范围内。正常 Nexora API 不允许 repair 穿过活跃 writer，若 owner 是否停止无法证明则继续 fail closed。

PID 只用于拒绝明显仍存活的 owner，不作为自动 stale 判定。PID 复用可能导致 repair 被保守拒绝，不允许因此自动删除锁。

## 尚未证明

- Linux/macOS/Windows 六格 acquisition、PID liveness 与目录 sync；
- NFS/SMB/FUSE/同步盘上的 mkdir 排他语义；
- OS crash/断电后的 lock metadata 与 generation durability；
- 自动 stale takeover；
- 恶意同用户进程删除 lock path；
- production actor、doctor/repair UX 和完整性扫描。

如果任何目标平台无法证明基础 acquisition 或 owner-still-alive rejection，真实副作用必须 fail closed。未来若需要自动 takeover 或更强同机对手边界，必须引入 writer-lifetime OS/native lock，并重新验证 fencing critical section。
