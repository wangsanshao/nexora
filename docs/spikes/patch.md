# Structured Patch Spike

## 状态

阶段 0 结论已接受。GitHub Actions runs `33180866893` 和 `33183557946` 已在六格矩阵通过基础 contract；后续 durable temp registry 在支持目录 sync 的平台验证五个 process-crash 窗口，不支持的平台 fail closed。该代码是实验，不是 production `apply_patch`。

## 范围

Spike 只处理已存在的普通 UTF-8 文本文件，并验证：

- workspace-relative path、realpath 与 bigint `dev/ino` identity；
- traversal、symlink、hard-link 和非普通文件拒绝；
- 原始字节 SHA-256 preimage；
- LF/CRLF 保持，mixed newline、BOM、无效 UTF-8 和二进制拒绝；
- 全量预检与每个文件 rename 前最终复检；
- 同目录临时文件、完整写入、POSIX mode bits、文件 sync、rename、父目录 sync；
- 多文件失败、逆序 best-effort rollback 与 rollback identity/preimage 保护；
- preimage/postimage 单文件和总量上限；
- 200 组 fast-check replacement 性质测试；
- temp 文件 sync 后进程 crash 的故障窗口。

命令：

```text
pnpm spike:patch
```

## 本地结果

- 两文件 LF/CRLF patch 提交成功，CRLF 多行 hunk 不产生双 CR 或 mixed newline；
- POSIX mode bits 使用 `0o7777` mask 写入临时 inode；
- 任一目标 preflight 失败时所有目标保持未修改；
- plan 后 preimage 改变时 commit 拒绝；
- 每个 temp 完成 file sync 后、rename 前再次检查 identity、mode、realpath 和 preimage；
- replacement 期间后续文件发生用户编辑时，不覆盖该编辑，已提交前序文件尝试 rollback；
- rollback 前及 temp sync 后再次确认当前文件仍是本次 committed inode/postimage；用户在 commit 后编辑时，rollback 记录 `rollback_failed` 并保留用户内容；
- directory sync capability 不支持时，在第一次 rename 前返回 `failed_before_commit`；
- 注入第二文件提交前失败时，Patch 状态为 `partially_applied`，首文件逆序恢复；即使内容恢复，也不声称从未对外可见；
- hard-link 与 symlink 目标被拒绝；
- postimage 在构造大字符串和 Buffer 前先计算 UTF-8 预测大小；
- durable registry 自身 record-temp-synced、reservation、patch temp 已 sync 但 identity record 尚未更新、temp-synced、published 五个 checkpoint 强杀后分别恢复为 `registry_write_temp_removed`、`reservation_removed`、`orphan_removed`、`orphan_removed`、`published_confirmed`；正式 record 的每个结果再次恢复返回 `already_recovered`，不依赖内存或宽泛文件名扫描；
- registry 绑定目标原始 bigint identity/preimage/owner-group、temp bigint identity/owner-group 和 postimage hash；inode 为 0 或 publish/recovery 任一 identity、ownership、内容不匹配都 fail closed。

## Metadata 结论

当前验证并声明保存 POSIX mode bits 与 owner/group：temp inode 在 rename 前必须与目标 ownership 一致。以下 metadata 没有便携、可证明的保留实现：

- ACL；
- xattr；
- Windows security descriptor；
- timestamps。

因此 rollback outcome 使用 `rolled_back_with_metadata_limits`，不宣称完整 metadata 恢复。产品策略已固定：交互模式必须展示未验证字段并取得独立 metadata-loss 审批；strict、`never` 和无交互预授权模式 fail closed。

## Crash 与 TOCTOU 边界

- Spike 覆盖 temp write/sync 后、rename 前 crash，证明目标不会出现部分 postimage；
- durable temp registry 已验证 process-crash 生命周期：record 在 temp 创建前持久化，temp identity 使用 bigint dev/ino 更新，rename 后可由 postimage 收口；恢复对歧义状态 fail closed；
- 最终复检紧邻 rename，但纯 Node 仍不能消除复检 syscall 与 rename syscall 之间的同用户恶意 TOCTOU；该对手不在首版 Threat Model 防御范围，不能据此宣传 OS isolation。

## 平台结论

本地 APFS 支持 file sync、directory sync 和 replacement rename。Windows 若无法证明目录 sync，spike 会安全返回 `failed_before_commit`，而不是让 CI 假装 durable commit 成功。六格 CI 需要记录：

- symlink/junction/hard-link；
- bigint identity；
- mode/ACL capability；
- directory sync 与 replacement rename；
- CRLF；
- temp crash window。

本地成功不能推广到 NFS、SMB、FUSE、同步盘或未知 mount。

## 不包含

- 新建、删除、重命名文件；
- UTF-8 BOM、非 UTF-8 或 mixed newline；
- Unified diff parser；
- production approval/canonical intent；
- production journal、executionStarted barrier 或 uncertain recovery；
- 多文件事务；
- 未获 metadata-loss 审批时的 ACL/xattr/security descriptor 有损提交；
- OS-crash/断电级 orphan recovery。
