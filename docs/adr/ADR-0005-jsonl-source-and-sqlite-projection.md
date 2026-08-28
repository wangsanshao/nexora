# ADR-0005：分段 JSONL 事实源与 SQLite 投影

## 状态

Accepted

ADR-0018 的 `node:sqlite` 六格矩阵已通过；ADR-0031 已按“当前真实副作用全部 fail closed”的保守支持矩阵接受。JSONL canonical source 与 SQLite projection 的架构边界已满足阶段 0 决策门槛，production segments/rebuild 属阶段 4。

## 背景

Nexora 需要同时满足：

- 按顺序恢复 Thread/Turn/Item 和副作用状态；
- 崩溃后区分 confirmed、额外恢复记录和 uncertain side effect；
- 快速 thread list/search/filter；
- 存储损坏时可诊断、repair 和重建。

若 JSONL 与 SQLite 都能独立成为事实源，无法跨两个系统原子提交，会产生状态领先、丢失或分叉。

## 决策

### JSONL 是唯一 canonical source

每个 Thread 拥有逻辑 append-only journal。阶段 4 物理上使用 manifest + 有界 segments，record 至少包含 schema version、连续 sequence、类型和完整性元数据。

- 所有领域恢复只从 journal/artifact 开始；
- barrier acknowledgment 与 recovered valid prefix 服从 ADR-0031；
- 尾部半行可按 contract 截断，中间损坏 fail closed；
- 大内容先 durable 写入 artifact，再由 journal 引用；
- SQLite、日志、public JSONL 和 app-server 都不是 canonical journal 的替代品。

### SQLite 是可删除重建的 projection

SQLite 保存 thread/turn/item 列表、搜索摘要、approval/config metadata 和 projection watermark，但必须满足：

```text
journal append
→ journal barrier(N)
→ SQLite transaction 投影 sequence ≤ N
→ 同一 transaction 更新 watermark ≤ N
```

正常运行期间不得投影未 barrier-confirmed records。崩溃恢复后允许从 recovered valid prefix 重建，包括调用方未收到 acknowledgment 但已完整恢复的额外 records。

SQLite transaction 失败不回滚 journal；下次从 watermark 继续。DB/WAL/SHM 可删除，必须能仅凭 journal 与 artifact 重建。

### 领先与损坏处理

如果 SQLite watermark 或投影内容领先 recovered valid prefix：

- 停止提供该 projection；
- 备份 DB/WAL/SHM 用于诊断，并受数量/保留期约束；
- 创建新库并从 journal 重建；
- 不得用 SQLite 反向补写 journal。

SQLite 的 WAL/synchronous 设置不能替代 journal barrier。

### 隐私与生命周期

Journal、artifact、SQLite、WAL、SHM、migration/corruption backup 和 export 都属于 ADR-0032 的敏感会话数据边界。Thread delete、retention 和安全导出必须覆盖全部副本。

## 替代方案

### SQLite 作为唯一事实源

未采用。工具副作用、append-only 审计、artifact 提交顺序和故障窗口更适合显式 journal contract；数据库损坏也会失去独立重建来源。

### JSONL 与 SQLite 双写双事实源

未采用。纯 Node 无法在文件 barrier 与 SQLite transaction 之间提供跨资源原子提交。

### 只使用 JSONL，永不建立索引

未采用为长期产品方案。Thread list/search、migration 和大型历史扫描会变慢；但 SQLite 不可用时可以设计明确、有界的 journal scan 降级，而不能让 SQLite 变成事实源。

### 单个无限 JSONL 文件

未采用。启动扫描、损坏范围、归档和长期容量不可控；阶段 4 使用有界 segments 和原子 manifest。

## 后果

- 恢复语义只有一个权威来源；
- SQLite 可随时删除重建，driver 更换不改变领域事实；
- 每次 projection 必须等待 journal barrier，增加延迟；
- 需要 watermark、rebuild、migration、backup 和 corruption 测试；
- journal/manifest/artifact 的 durability 成为真实副作用前置门槛。

## 验证

### 阶段 0 决策门槛（已满足）

1. ADR-0031 已按全部真实副作用 fail closed 的保守矩阵接受；
2. ADR-0018 六格 driver/worker、transaction rollback 和 watermark 原子更新 contract 完成；
3. JSONL canonical、SQLite 单向 projection 和禁止双事实源的顺序已固定。

### 阶段 4 实现门槛（尚未交付）

1. journal barrier 前的 records 不进入 SQLite；
2. 删除 DB/WAL/SHM 后完整重建；
3. SQLite 领先时停止服务并重建，不反向修复 journal；
4. migration golden fixtures 与 corruption backup 保留期；
5. Thread delete/retention 覆盖 journal、artifact、DB 附属文件与 backup；
6. 长 Thread、segment rotation、manifest 损坏和 rebuild 性能场景通过。

Accepted 表示架构决策完成，不表示 ProjectionStore 或阶段 4 恢复能力已实现。

## 复审条件

- 引入远程数据库、云同步或多 writer；
- 改变 canonical journal、manifest 或 artifact 协议；
- SQLite 无法满足 projection 性能或迁移要求；
- 出现 projection 领先、无法重建、双事实源或敏感副本遗漏；
- 需要跨设备事务或远程执行事实源。
