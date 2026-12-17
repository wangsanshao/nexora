# ADR-0057：macOS APFS 的 OS-crash 档证据（F_FULLFSYNC 语义 + 静态矩阵）

## 状态

Accepted

## 背景

Durability 三档 `none` / `process-crash` / `os-crash` 中，`os-crash` 长期被注释为 "reserved for crash-injection evidence; no platform currently qualifies"。ADR-0031 明确：真实副作用的最低要求是 OS-crash 级，在新增相应证据并更新矩阵前，只开放 Tier P（`apply_patch`，process-crash 级）。

本 ADR 记录 macOS + APFS 组合取得 `os-crash` 档的证据链。它必须回答三个问题：

1. barrier 的 file fsync 原语在 macOS 上是否断电安全；
2. barrier 的 directory fsync 原语是否同样断电安全（否则 rename 的目录项在断电后不可持久，os-crash 不成立）；
3. SIGKILL 注入 harness 与 os-crash 证据的边界在哪里。

## 证据链（源码级）

### 1. Node 的 fsync 底层实现

Node.js `src/node_file.cc` 把 `fs.fsyncSync(fd)` 绑定到 libuv 的 `uv_fs_fsync`，把 `fs.fdatasyncSync(fd)` 绑定到 `uv_fs_fdatasync`：

```cpp
// nodejs/node src/node_file.cc（Fsync / Fdatasync，节选）
SyncCall(env, args, &req_wrap_sync, "fsync",     uv_fs_fsync,     fd);
SyncCall(env, args, &req_wrap_sync, "fdatasync", uv_fs_fdatasync, fd);
```

libuv `src/unix/fs.c` 的 `uv__fs_fsync` 在 `__APPLE__` 上直接发出 `F_FULLFSYNC`，仅在文件系统不支持时回退 `F_BARRIERFSYNC`，最后才回退 `fsync()`：

```c
// libuv src/unix/fs.c（uv__fs_fsync，节选；Node 22.19 内置 libuv 1.51.0 沿用）
static ssize_t uv__fs_fsync(uv_fs_t* req) {
#if defined(__APPLE__)
  /* Apple's fdatasync and fsync explicitly do NOT flush the drive write cache
   * to the drive platters. ... F_FULLFSYNC is Apple's equivalent for flushing
   * buffered data to permanent storage. If F_FULLFSYNC is not supported by the
   * file system we fall back to F_BARRIERFSYNC or fsync(). ... */
  int r;
  r = fcntl(req->file, F_FULLFSYNC);
  if (r != 0)
    r = fcntl(req->file, 85 /* F_BARRIERFSYNC */); /* fsync + barrier */
  if (r != 0)
    r = fsync(req->file);
  return r;
#else
  return fsync(req->file);
#endif
}

static ssize_t uv__fs_fdatasync(uv_fs_t* req) {
#if defined(linux) || ...
  return fdatasync(req->file);
#elif defined(__APPLE__)
  return uv__fs_fsync(req);  /* 与 fsync 走同一条 F_FULLFSYNC 路径 */
#else
  return fsync(req->file);
#endif
}
```

该实现自 libuv PR #1580（2017，jorangreef）起落地。关键结论：**在 macOS 上，`fsyncSync` 与 `fdatasyncSync` 都等价于 `fcntl(fd, F_FULLFSYNC)`，且对文件与目录 fd 一视同仁**（`uv__fs_fsync` 不区分 fd 类型）。

### 2. Apple 对 F_FULLFSYNC 的官方定义

Apple `fsync(2)` man page 原文：

> Note that while fsync() will flush all data from the host to the drive (i.e. the "permanent storage device"), the drive itself may not physically write the data to the platters for quite some time and it may be written in an out-of-order sequence. Specifically, if the drive loses power or the OS crashes, the application may find that only some or none of their data was written. ... For applications that require tighter guarantees about the integrity of their data, Mac OS X provides the F_FULLFSYNC fcntl. The F_FULLFSYNC fcntl asks the drive to flush all buffered data to permanent storage.

即：普通 `fsync()` 只把数据交到 drive cache，断电后可能只落盘部分或零数据；`F_FULLFSYNC` 才要求把缓冲数据 flush 到永久存储介质。因此，只要 barrier 使用的原语是 `F_FULLFSYNC`，barrier 成功即意味着被覆盖 record 已到达稳定介质，满足 OS-crash / 断电级承诺。

### 3. 实测佐证（辅助，非决定性）

本机（macOS，APFS 0x1a）在 Node v22.19.0（libuv 1.51.0）与 Python 3.13 对照下：

| 原语 | 延迟/次 | 量级 |
| --- | --- | --- |
| Node 文件 `fsyncSync` | ~5–10 ms | F_FULLFSYNC |
| Node 文件 `fdatasyncSync` | ~5–11 ms | F_FULLFSYNC |
| Node 目录 `fsyncSync` | ~7.5 ms | F_FULLFSYNC |
| Python 文件 `os.fsync`（普通 fsync） | ~23 µs | 普通 fsync |
| Python 文件 `fcntl(F_FULLFSYNC)` | ~5 ms | F_FULLFSYNC |
| Python 目录 `os.fsync` | ~1.1 µs | 普通 fsync |

Node 的 fsync/fdatasync（文件与目录）延迟与 `F_FULLFSYNC` 同量级，比普通 `fsync()` 高约两个数量级，与源码结论一致。计时数据只用于交叉佐证，证据以第 1、2 节的源码引用为准。

## 决策

### 1. barrier 三要素在 macOS 上均断电安全

Nexora 的 barrier 三要素与 `durability-sync.ts` 的映射：

- **file fsync**：`syncFileStrict` → `fsyncSync(fd)` → `F_FULLFSYNC` ✓
- **directory fsync**：`syncDirectoryStrict` → `openSync(dir, "r")` + `fsyncSync(fd)` → `F_FULLFSYNC` ✓（libuv 对目录 fd 走同一 `F_FULLFSYNC` 路径，实测目录 `fsyncSync` 落在 F_FULLFSYNC 量级且不报错）
- **atomic rename**：`renameStrict` → `renameSync`（APFS 同目录 rename 原子），随后 `syncDirectoryStrict` 以 `F_FULLFSYNC` 提交父目录项 ✓

因此 manifest 的 "临时文件 sync → 原子 rename → 父目录 sync" 与 segment 的 file sync 在 macOS APFS 上都有断电安全语义。

### 2. os-crash 声明的唯一依据

`probeStateDurabilityCapability` 声明 `tier: "os-crash"` 当且仅当三者同时成立：

1. 原语探针全通过（`fileSyncVerified` && `directorySyncVerified` && `atomicRenameVerified`）；
2. state 目录位于白名单本地文件系统（macOS APFS `0x1a`）；
3. `os-crash-evidence.ts` 静态矩阵命中该 `platform + filesystemType` 组合。

静态矩阵 `osCrashEvidenceMatrix` 目前只含 `darwin + 0x1a` 一项，`method` 记录为 "F_FULLFSYNC (libuv uv__fs_fsync) + SIGKILL fault-injection"。命中则 `tier: "os-crash"`、`reasonCode: null`；本地文件系统但矩阵未命中则保持 `tier: "process-crash"`，并在 `statePathProbe.osCrashEvidence: null` 中留下可读的降级原因。

### 3. 证据边界：SIGKILL harness 不是 os-crash 证据

`test/adapters/persistence/crash-injection.test.ts` 用 execa 启动真实 `SegmentedThreadJournal` worker，在四个窗口（append 后未 barrier、barrier 后、segment rotation 后、尾部半行）注入 SIGKILL，重启后用 `readRecords` 校验「最长连续有效前缀可重放、无半写、中间损坏 fail-closed」。

这一层证明的是 **journal 恢复代码路径的正确性**，不是 os-crash 安全性：SIGKILL 不丢 page cache，无法模拟断电丢 page cache 或 drive cache 的场景。os-crash 档的承重证据是第 1、2 节的 F_FULLFSYNC 原语语义；SIGKILL harness 是恢复逻辑在真实崩溃下正确的必要条件证据。两层必须分开表述，不得用 SIGKILL 结果夸大为断电安全。

## 后果

- macOS + APFS（`darwin + 0x1a`）的 `StateDurabilityCapability` 从 `process-crash` 升为 `os-crash`，`reasonCode` 为 `null`。
- 现有 `ProductionSideEffectSafetyGate` 对 `apply_patch` 的门槛是 `durabilityAtLeast(tier, "process-crash")`，os-crash 档不影响当前白名单行为；`process`/`network` 仍按 ADR-0031/ADR-0053 独立决策，不因 os-crash 档自动放开。
- Linux（ext4/xfs/btrfs）暂不声明：其 `fsync`/`fdatasync` 语义虽按 man page 断电安全，但缺少 fault-injection 层（`dm-flakey` `drop_writes` 需 root + 专用块设备，单机 CI 无法自动化）。在 dm-flakey 证据落地前，Linux 保持 `process-crash`。

## 替代方案

### 用 SIGKILL 注入结果直接声明 os-crash

未采用。SIGKILL 不丢 page cache，与断电/OS 崩溃的故障模型不等价，会把恢复路径证据夸大为断电安全。

### 只依赖 Apple 文档、不做源码级追溯

未采用。Node 的 fsync 是否真的走 F_FULLFSYNC 是承重结论，必须追溯到 `node_file.cc` 与 libuv `uv__fs_fsync`，计时只能佐证。

### 用 native addon 直接调 F_FULLFSYNC

未采用。违反「不得引入 native 依赖」约束，且 libuv 已经代劳，无需重复。

## 复审条件

- libuv 或 Node 改变 `uv__fs_fsync` 在 darwin 上的实现（例如回退到普通 `fsync()`）；
- APFS 的 `F_FULLFSYNC`/rename 语义被 Apple 变更或出现反例；
- 静态矩阵新增/删除条目（例如 Linux 拿到 dm-flakey 证据），或 crash-injection harness 在任一已声明组合上失败；
- 出现 barrier-confirmed record 在真实断电/OS 崩溃后丢失的证据。
