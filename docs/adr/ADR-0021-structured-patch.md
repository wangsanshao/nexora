# ADR-0021：结构化 Patch 与 Partial Apply

## 状态

Proposed

等待六格 Patch spike、metadata 策略和 durable temp-record 生命周期结论后接受。

## 背景

Patch 会直接修改用户源码。路径 alias、preimage 变化、编码/换行、rename durability、多文件中途失败和 metadata 丢失都会使模型展示的修改与实际提交不一致。纯 Node 也不能提供多文件文件系统事务。

证据见 [Structured Patch Spike](../spikes/patch.md)。

## 决策

### 结构化计划与全量预检

Patch 输入必须先解析成结构化 mutation plan。在写入任何文件前，对全部目标完成：

- workspace-relative path、父目录、realpath、symlink/junction、hard-link 与普通文件检查；
- 原始字节 SHA-256 preimage；
- 编码、换行、文件 identity、mode 和可支持 metadata 能力；
- 全部 hunk 唯一匹配与 postimage 大小；
- canonical intent 和统一审批。

首版默认拒绝 `nlink > 1`、symlink/junction、非普通文件、未知编码和无法安全处理的 metadata。

### 执行前和 rename 前复检

审批后执行前重新验证全部目标。每个文件 temp 完整写入和 file sync 后、rename 前，再验证该目标 identity、mode、realpath 和 preimage。任何变化使旧 intent 失效并 fail closed。

纯 Node 的最终 check/rename 仍有同用户恶意 TOCTOU 残余风险；不得宣称 OS isolation。

### 提交协议

每个文件：

```text
同目录 private temp
→ 完整写入
→ 复制已支持 metadata
→ file sync
→ 最终 preimage/identity 检查
→ replacement rename
→ parent directory sync
```

目录 sync 能力不支持时，在第一次 rename 前拒绝。任一 sync/rename 结果未知时不得报告 committed。

### 多文件不是事务

多文件逐个发布，后续失败时按逆序 best-effort rollback。Rollback 前和 rename 前必须确认当前目标仍是本次 committed identity/postimage；若用户或其他进程已修改，不得覆盖，结果为 `rollback_failed`。

Patch 级状态：

- `committed`：全部目标提交并完成要求的 sync；
- `failed_before_commit`：没有任何目标 rename；
- `partially_applied`：至少发生过一次目标 rename，但完整 patch 未成功。即使 rollback 内容恢复，也保留该状态。

Per-file 结果必须包含 committed、failed、not_started、rollback_failed，以及 `rolled_back_with_metadata_limits` 等真实状态。

### Metadata 与 orphan temp

当前 spike 只证明 POSIX mode bits。Ownership、ACL、xattr、Windows security descriptor 和 timestamps 尚未形成可移植策略，ADR 在该决策完成前保持 Proposed。

真实提交的 temp path/identity 必须在 crash 前进入可恢复记录或受控专用目录，才能做安全、幂等 orphan cleanup。不能按宽泛文件名前缀扫描删除。当前该生命周期尚未实现。

## 替代方案

### 直接让模型输出 shell patch 命令

未采用。它绕过结构化 schema、preimage、policy、approval、durability 和 per-file 结果。

### 只在计划阶段检查 preimage

未采用。审批、temp write 和逐文件提交期间仍可能发生用户编辑。

### 把多文件 patch 宣称为事务

未采用。逐文件 rename 会向其他进程暴露中间状态，rollback 也可能失败或因并发编辑而被禁止。

### Rollback 无条件覆盖当前文件

未采用。它可能删除用户在 patch 提交后的新编辑。

### 按文件名前缀清理 orphan temp

未采用。可能删除用户文件或另一个活跃 patch 的临时文件。

## 后果

- Patch 展示、审批和实际 mutation 可以绑定相同 preimage/identity；
- 并发用户编辑优先保留，不被 commit/rollback 静默覆盖；
- 多文件失败结果真实但更复杂；
- 不支持 metadata 或目录 sync 的平台可能无法启用 durable patch；
- 阶段 3 仍需 production journal、lock/fencing、approval、temp record 和 uncertain recovery。

## 验证

接受前必须：

1. 六格矩阵通过 LF/CRLF、strict UTF-8、traversal、symlink/junction、hard-link 和 bigint identity；
2. 任一 preflight 失败时零写入；
3. temp sync 后、rename 前的并发修改被拒绝；
4. rollback 不覆盖 commit 后用户编辑；
5. directory sync unsupported 时第一次 rename 前失败；
6. postimage 资源上限在大对象构造前生效；
7. property test seed 可复现；
8. metadata preservation/loss 形成明确产品策略；
9. durable temp record 与幂等 orphan cleanup fault-window 通过；
10. OS crash/断电承诺只覆盖经过支持矩阵验证的文件系统。

## 复审条件

- 支持创建、删除、rename、二进制或非 UTF-8 文件；
- 引入 native handle-relative file backend；
- metadata/ACL/xattr 策略变化；
- 文件系统提供多文件事务能力；
- 发现 path escape、preimage 绕过、rollback 覆盖用户编辑、temp 误删或 partial result 错报。
