# ADR-0060：apply_patch 支持新建、删除、移动（重命名）文件

## 状态

Proposed

schema 契约已固定，核心实现与 TUI 卡片/参数摘要已合入；2026-12-23 本地定向验证通过（`node-apply-patch-tool.test.ts` 41 项、`node-patch-temp-registry-ops.test.ts` 3 项），用户指南与 ADR 索引已同步四类操作。保留 Proposed，待负责人确认后转为 Accepted；Linux/Windows 目录同步与跨文件系统 move 等边界继续受 ADR-0031/0057 支持矩阵约束。

## 背景

此前 `apply_patch` 只对既有工作区文件做查找替换（`relativePath` + `expectedSha256` + `find` + `replace`）。代码修改任务经常需要新建文件、删除文件或移动/重命名文件，若拆成其它写工具或让模型绕道 shell，会绕过既有 mutation plan、统一审批、preimage 幂等保护与 durability 门禁。

ADR-0021 的复审条件已明确列出「支持创建、删除、rename」；ADR-0031 要求写工具继续满足 Tier P 的 process-crash durability、preimage 重复执行保护和三层显式开关。本 ADR 记录在 `apply_patch` 内扩展 `create` / `delete` / `move` 的输入契约、一致性约束，以及原子性、回滚、durability 与 metadata 规则的延续。

## 决策

### 1. 输入 schema

顶层仍为 `{ "changes": [...] }` 数组。每个 change 的字段名固定如下：

- 兼容替换/更新（可选 `op: "update"`）：
  `{ "relativePath", "expectedSha256", "find", "replace" }`
- 新建：
  `{ "op": "create", "relativePath", "content" }`
- 删除：
  `{ "op": "delete", "relativePath", "expectedSha256" }`
- 移动/重命名：
  `{ "op": "move", "relativePath", "expectedSha256", "destinationPath" }`

更新操作省略 `op` 时保持原行为；`op` 为 `"update"` 时等价。`create` 以 `content` 作为完整文件内容，不携带 `find`/`replace` 或 `expectedSha256`；`delete` 不携带 `destinationPath`；`move` 同时携带源 `relativePath`、源 `expectedSha256` 与目标 `destinationPath`。字段名与上述契约严格一致，不引入别名。

### 2. 一致性约束

- **目标不存在**：`create` 的 `relativePath` 与 `move` 的 `destinationPath` 必须不存在；目标已存在时在写入任何文件前 fail closed，不静默覆盖。
- **delete/move 需 expectedSha256**：`delete` 与 `move` 必须提供源的 `expectedSha256`，并在 preflight/复检时与实际文件 preimage 匹配；缺失或不匹配即拒绝。
- **父目录必须已存在**：目标父目录必须已存在，`apply_patch` 不自动创建目录；父目录缺失即拒绝。
- **禁止逃出 workspace**：`relativePath` 与 `destinationPath` 都相对 workspace root 解析；拒绝绝对路径、`..` 逃逸、symlink/junction 逃逸以及非普通文件/硬链接等既有路径安全约束。
- **重复执行保护延续**：`create` 以目标不存在为前置条件；`delete`/`move` 以源的 `expectedSha256` 为 preimage 校验；重复执行在 preflight 阶段失败，而不是二次写入。
- **metadata loss / durability 确认保持**：继续要求 `--allow-apply-patch` + `--accept-process-crash-durability` + `--accept-metadata-loss` 三层显式开关与独立审批；新增操作不得绕过 metadata loss 审批或 durability 档门禁（ADR-0031）。

### 3. 原子性、回滚与 durability：延续 ADR-0031

- 全部 changes 先解析为同一结构化 mutation plan，在写入任何文件前完成全量预检（路径、目标存在性、父目录、preimage、编码/metadata、冲突目标等），执行前与发布前再次复检；任一预检失败零写入。
- 每个操作沿用逐文件提交协议：同目录私有 temp → 完整写入 → 复制已验证 metadata → file sync → 最终 identity/preimage 检查 → 原子 rename → 父目录 sync。`create` 的新建目录项、`delete` 的删除目录项与 `move` 的源/目标目录项变更都必须纳入父目录同步；目录同步能力不支持时在第一次变更前 fail closed。
- 多文件 patch 仍**不是事务**：逐文件发布，失败时按逆序 best-effort rollback。rollback 前必须确认当前目标仍是本次 committed identity/postimage，用户或其它进程的并发修改不得被覆盖，无法确认时报告 `rollback_failed`；已发生部分发布的状态如实保留，不报告 `committed`。
- 任何 sync/rename 结果未知时不得报告 committed；durable temp registry 与 process-crash 恢复必须覆盖新增的目录项操作，只在能确认精确 identity/postimage 时清理 temp 或恢复，不扫描宽泛前缀。
- durability 档位与 OS-crash/断电承诺不做扩大：仍按 ADR-0031、ADR-0057 的支持矩阵与门槛执行，不因新增操作提升可声明档位。

### 4. Metadata 策略

沿用 ADR-0021/ADR-0031 的 Node-only 后端边界：只对实际验证的 metadata 作承诺（POSIX mode bits 与 owner/group 必须在 temp inode 上与目标一致），ACL、xattr、timestamps 与 Windows security descriptor 不宣称保留；未验证的 metadata 变化需要 `--accept-metadata-loss`，strict、`never` 与无交互预授权模式 fail closed。`create` 不宣称新文件继承特定模板 metadata；`delete` 与 `move` 的 metadata 影响同样纳入显式 metadata-loss 风险展示与审批。

## 替代方案

| 方案 | 结论 |
| --- | --- |
| 新增独立的 create/delete/move 写工具 | 未采用。会扩大写工具白名单并复制一套路径、审批、preimage 与 durability 门禁；集中到 `apply_patch` 可复用同一 mutation plan 与部分失败语义。 |
| 自动创建缺失的父目录 | 未采用。当前契约要求目标父目录已存在，避免模型隐式扩大目录结构；需要建目录时先通过既有方式准备父目录。 |
| `create`/`move` 允许覆盖已存在目标 | 未采用。覆盖会丢失用户或其它进程的现有内容，违背 preimage/并发保护原则；修改已有文件应使用 update。 |
| 把多文件 patch 宣称为事务 | 未采用。逐文件 rename 会暴露中间状态，rollback 也可能因并发编辑失败（延续 ADR-0021）。 |

## 后果

- 正面：`apply_patch` 可覆盖新建、删除、移动/重命名与更新的完整文件操作集合；现有 preimage 幂等保护、审批、metadata-loss 与 durability 约束保持统一，不新增写工具入口。
- 代价：mutation plan、durable temp registry 与 TUI 展示需理解四种操作；跨目录 move 和 create/delete 的目录项同步扩大了需要验证的故障窗口。
- 风险点：
  - **元数据**：`move`/`delete` 可能改变或移除 mode/owner/ACL/xattr/timestamps，`create` 的新文件 metadata 也无模板承诺；只能依赖显式 `--accept-metadata-loss` 确认，不能宣称保留。
  - **跨目录/跨文件系统**：`move` 跨目录时需要分别处理源父目录与目标父目录的同步与回滚；跨文件系统的 move 不具备原子 rename 语义，本契约未定义非原子复制+删除的降级行为，实现必须 fail closed 或另行决策，不得静默降级。
  - **回滚**：多文件中途失败时，`create` 的回滚可能需要删除已创建文件，`move` 的回滚涉及两个目录项；若用户已并发修改，只能报告 `rollback_failed`/部分应用，不能无条件覆盖。
  - **并发与原子性边界**：纯 Node 路径 API 对同用户恶意 TOCTOU 仍只有既有残余风险，不宣称 OS 隔离；`delete`/`move` 的 preimage 校验失败即拒绝，不自动重试。

## 验证

接受前必须覆盖：

1. schema/解析：四种操作字段名与必填约束、更新省略或显式 `op: "update"`、未知字段/缺失字段拒绝；
2. 预检：`create`/`move` 目标已存在、`delete`/`move` 缺失或不匹配 `expectedSha256`、父目录不存在、绝对路径/`..`/symlink 逃逸均在零写入前拒绝；
3. 执行与 durability：create/delete/move 的 file sync、父目录 sync、process-crash 故障窗口与恢复/幂等清理通过；目录同步不支持时第一次变更前失败；
4. 部分失败与回滚：多文件含四类操作时状态（`committed`/`failed_before_commit`/`partially_applied`/`rollback_failed`）真实，回滚不覆盖并发编辑；
5. metadata：未给 `--accept-metadata-loss` 或 strict/`never` 模式 fail closed，已给时审批语义一致；
6. 文档：`docs/USER_GUIDE.md`、`docs/ADR_INDEX.md` 摘要与本 ADR 的字段名完全一致，无「只支持替换」类过时描述。

## 复审条件

- 支持二进制或非 UTF-8 文件的 create/delete/move；
- 引入自动创建父目录、覆盖式 create/move 或跨文件系统 move 的降级语义；
- metadata/ACL/xattr 策略变化或新增 OS-crash/断电承诺；
- 引入 native handle-relative file backend 或多文件事务能力；
- 发现路径逃逸、preimage 绕过、回滚覆盖用户编辑、temp 误清理或部分失败状态错报。
