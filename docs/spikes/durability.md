# Durability Fault-window Spike

## 状态

阶段 0 结论已接受。GitHub Actions runs `33180866893` 和 `33183557946` 已在六格矩阵通过 process-crash 与 fail-closed contract；OS crash 与断电尚无 VM/硬件证据，因此当前没有任何组合允许真实副作用。

## 目标

验证可丢弃 state 目录中的以下顺序：

- JSONL append、完整行、文件级 `sync` 和 recovery prefix；
- 临时 artifact 文件 sync、rename、父目录 sync；
- `artifact durable → journal reference → journal barrier`；
- manifest 临时文件 sync、rename、父目录 sync；
- 尾部半行恢复与中间损坏 fail closed。

命令：

```text
pnpm spike:durability
```

每个 scenario 在独立子进程完成指定步骤后发送 checkpoint；controller 随即强制终止进程，再由父进程恢复磁盘状态。Checkpoint 只定位故障窗口，不被当作 durability 证据。

## 本地结果

| 场景 | 恢复结果 |
| --- | --- |
| journal 尾部半行 | 丢弃，0 records |
| 完整行、未 file sync | 恢复到 1 record；证明 acknowledgment 是下界而非精确上界 |
| 完整行 + file sync、ack 前 kill | 1 record，必须恢复 |
| artifact temp 已 sync、未 rename | 无正式 artifact，无 journal reference |
| artifact rename + parent sync、reference 前 | 正式 artifact 成为 orphan，journal 为空 |
| reference append、barrier 前 | 本机恢复到完整 reference；artifact 已先 durable，因此安全 |
| reference file sync、ack 前 | artifact 和 reference 同时恢复 |
| manifest temp sync、rename 前 | generation 1 旧 manifest |
| manifest rename 返回、dir sync 前 | 进程 crash 后 generation 2 可见 |
| manifest dir sync、ack 前 | generation 2 可见 |
| journal 中间损坏 | recovery fail closed |

本机 `FileHandle.sync()`、目录 handle `sync()` 和同目录 rename 均调用成功。Spike 还注入了确定性的 directory-sync-unsupported 场景，验证该情况下不会写 journal artifact reference；绿色退出只表示 fail-closed 行为正确，不表示该平台获得 OS-crash durability。

## 支持矩阵判定

当前仅能声明：

- macOS/APFS/Node 22.13.1 与 24.20.0 的进程崩溃级 fault-window 行为通过；
- 文件和目录 sync API 在当前组合可调用；
- 同目录 rename 在进程 crash 后保持完整可见文件；
- artifact ordering 在当前组合通过。

当前不能声明：

- kernel panic、VM power-off 或物理断电后仍满足相同结果；
- `sync()` 一定到达物理介质；
- Windows 父目录 flush 可用；
- Linux runner 结果可推广到 ext4/xfs/btrfs/overlay/NFS；
- 网络、FUSE、同步盘或未知 mount 可用于真实副作用。

## 结论

阶段 0 已建立可重复的 process-crash harness，并按“真实副作用全部 fail closed”的保守分支接受 ADR-0031。阶段 3 若要启用副作用，必须先：

1. 六格 CI 记录 file sync、directory sync、rename 与 process-crash 结果；
2. 对 directory sync unsupported 的平台明确只允许无副作用 ephemeral；
3. 使用 disposable VM 在 file sync、rename、dir sync 和 acknowledgment 窗口执行真实 OS power-off；
4. 若要承诺断电，增加物理设备/控制器层证据；否则明确不支持；
5. 后续 Patch spike 复用同一 temp-file/sync/rename contract。
