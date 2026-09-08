# ADR-0004：Command、Event、Record 的标识、因果与顺序

## 状态

Accepted

Accepted 表示标识、因果链和两类 sequence 的不变量已经确定。阶段 1 已实现 DurableRecord 顺序、ID 分配、已提交 command 幂等和 mailbox 定序；内部 completion 的直接因果边仍待后续事件管线补齐。

## 背景

Nexora 的一次用户意图会经过 Command 接收、领域事实提交、实时 Event 发布和后续内部 Command，形成跨异步边界的处理链。系统还同时存在两种不同顺序：

- 实时活动包含 token/output delta 等 ephemeral 事件；
- canonical journal 只包含需要恢复的 DurableRecord。

如果 Command、Event 和 Record 复用同一 ID，就无法判断日志或错误指向请求、事实还是通知；如果 causation 表示整条链中的任意祖先，直接触发关系无法追踪；如果实时活动和 journal 共用 sequence，ephemeral 事件会在持久记录中制造空洞。JavaScript `number` 超出 safe integer 后还会失去精确整数语义，破坏重放顺序。

## 决策

### Command、Event、Record 使用独立 ID

三类 envelope 分别拥有：

- `commandId`：一次命令提交的身份；
- `eventId`：一次事件发布的身份；
- `recordId`：一条持久记录的身份。

三种 ID 独立生成、独立命名并使用独立的 branded 类型；不得通过复制、派生或字段别名让一个 ID 同时充当另一类 ID。内容相同、同属一次操作或一一对应的 Command、Event、Record 仍然各自拥有独立 ID。

ID 表示对象身份，不表示先后顺序。排序、去重和 replay 不得依赖 ID 的字典序或生成时间。基础 actor 使用 `commandId` 实现已提交命令幂等：近期结果保存在有界缓存中，缓存淘汰或 actor 重建后通过 journal identity lookup 恢复。重试身份比较 `commandId + correlationId + command payload`；`causationId` 是路由元数据，不改变同一逻辑命令的身份。领域拒绝表示命令未被接受，不占用持久幂等身份。

### causation 表示直接原因

`causationId` 只指向当前 envelope 的直接原因，而不是链根、任意祖先或“相关对象”：

- Command 被接受后产生的 DurableRecord，其 causation 指向该 `commandId`；
- DurableRecord 投影出的 Event，其 causation 指向该 `recordId`；
- Event 或异步完成触发的内部 Command，其 causation 指向直接触发它的 `eventId` 或对应完成信号的身份。

链根没有可识别的直接原因时，`causationId` 可以缺省；只要存在直接原因，就必须记录直接前驱的 ID，不能跳过中间节点指向根。

因果引用是带判别字段的 `ActivityRef`（`{ type: "command" | "event" | "record", id }`），而不是裸字符串 union。这样 JSON 序列化后仍保留被引用 ID 的类别，诊断工具不得依靠 ID 文本猜测类型。

### correlation 贯穿整条处理链

`correlationId` 标识一个端到端活动链。根 Command 创建新的 correlation ID；由它直接或间接产生的所有 Command、DurableRecord 和 CoreEvent 都原样继承该 correlation ID，直到该链终止。

新的用户意图或没有父链的系统活动创建新的 correlation ID。correlation 只用于关联，不代替 causation，也不用于排序或幂等。跨链合并时不得静默选择任意一个 correlation；必须由具体协议定义新的链及其关联元数据。

### activitySequence 与 recordSequence 分离

`activitySequence` 用于 Thread 内运行时活动定序。durable 生命周期事件和 ephemeral delta 都可以占用 activitySequence。它服务于当前活动流的相对顺序，不是 canonical replay cursor；事件过滤、断连或未持久化 delta 都可能使消费者看到空洞。

`recordSequence` 只用于 canonical DurableRecord，并满足以下不变量：

- 作用域是单个 Thread，不是全局序列；
- 第一条 DurableRecord 的 `recordSequence` 必须为 `1`；
- 后续每条必须严格等于前一条加 `1`，不允许空洞、重复、回退或从零开始；
- 值必须是 `Number.isSafeInteger(recordSequence)` 为真的正整数；
- 达到 `Number.MAX_SAFE_INTEGER` 后必须拒绝继续 append 并 fail closed，不得回绕、转为浮点近似或静默重置；
- record ID 与 recordSequence 分别承担身份和顺序，不得相互替代。

activitySequence 的分配不会改变 recordSequence。一个 activitySequence 区间可以没有 DurableRecord，也可以包含由同一持久事实产生的多个 CoreEvent；下一条 DurableRecord 仍使用前一条 recordSequence 加一。

### Stage 1 reducer 的顺序责任

阶段 1 纯领域 reducer 只消费 DurableRecord，并验证每个 Thread 的 recordSequence：

- 空状态只接受 recordSequence 为 `1` 的首条记录；
- 非空状态只接受 `lastRecordSequence + 1`；
- 接受后把 `lastRecordSequence` 更新为该记录序号；
- gap、duplicate、rollback、非整数、非正数和 unsafe integer 都是无效输入；
- reducer 不分配 commandId、eventId、recordId、activitySequence 或 recordSequence，也不根据 wall clock 推断顺序。

阶段 1 actor 负责已提交命令幂等、mailbox 串行消费、ID/sequence 分配、提交协调和异步结果回投，并遵守本 ADR。公开事件 sequence 和 completion signal identity 由后续事件管线补齐。

## 替代方案

### Command、Event、Record 复用一个 operation ID

未采用。一个 operation 可能产生多条 Record 和 Event，复用 ID 会丢失对象身份和一对多关系；correlationId 已承担整链关联职责。

### causation 始终指向根 Command

未采用。这样只能知道共同起点，无法解释哪一条 Record 或 Event 直接触发了当前动作，也无法准确定位重试和故障边界。

### 只使用 causation，不使用 correlation

未采用。查询完整活动链需要逐级追踪且可能跨异步边界中断；correlation 提供稳定的端到端关联，同时不牺牲直接因果信息。

### activity 与 record 共用一个 sequence

未采用。ephemeral delta 会让 journal 出现空洞；若为了连续而持久化全部 delta，则会显著放大 journal，并把传输粒度错误地变成恢复协议。

### recordSequence 使用时间戳、UUID 顺序或任意精度数值

未采用。时间戳和 UUID 不能保证单 Thread 严格连续；首版 TypeScript/JSON 协议使用 number，任意精度整数会增加序列化和跨边界复杂度，因此明确限制为 safe integer 并在耗尽时 fail closed。

## 后果

### 正面影响

- 日志、错误和审计可以准确区分命令、事实和事件。
- causation 可重建直接触发图，correlation 可查询完整端到端链。
- ephemeral 活动不会破坏 journal 的连续 replay cursor。
- 每个 Thread 可通过 recordSequence 快速检测 gap、重复和乱序。
- safe integer 约束避免 JSON/JavaScript 数值精度导致的静默状态分叉。

### 代价

- 每个 envelope 需要额外 ID 和因果元数据。
- 观测与调试工具必须理解三类 ID 及 causation/correlation 的不同语义。
- runtime 必须维护 activitySequence 和 per-thread recordSequence 两套计数器。
- recordSequence 耗尽需要显式迁移或协议升级，不能继续写入。
- 阶段 1 actor 已实现已提交 commandId 幂等和 mailbox 定序；受监督任务使用内部 command 回投并继承 correlation。内部 completion command 当前没有可引用的 completion signal identity，因此 `causationId` 为 null；公开 CoreEvent 的完整 sequence 分配也仍需后续事件管线实现。

## 验证

阶段 1 验证：

1. 空状态拒绝 recordSequence 不为 `1` 的首条 DurableRecord；
2. reducer 拒绝 gap、重复、回退、零、负数、小数、非有限值和 unsafe integer；
3. 每个 Thread 的合法 DurableRecord 序列从 `1` 开始严格连续，且 replay 结果确定；
4. 不同 Thread 的 recordSequence 相互独立；
5. commandId、eventId、recordId 使用不可互换的类型，并且不参与排序；
6. fixture 中 causation 总是指向直接原因，correlationId 在完整派生链中保持不变；
7. 含 ephemeral CoreEvent 的 activitySequence 不会改变 DurableRecord 的连续 recordSequence；
8. 属性测试生成的合法/非法记录序列分别稳定通过/失败。

actor 测试验证重复的已提交 commandId 不产生重复提交、mailbox 并发输入仍得到唯一连续 recordSequence、ID 分配不复用，以及异步 terminal outcome 通过内部 command 回投并保持 correlation。completion 的直接 causation 不属于 Stage 1 已完成验证项。

## 复审条件

满足以下任一条件时复审：

- Thread 不再是 recordSequence 的单写者或聚合边界；
- 引入多 writer、跨设备合并或离线同步，需要可合并顺序模型；
- JSON 协议改用原生大整数或字符串序号，safe integer 上限不再适用；
- activity 流需要持久化、断点续传或无空洞交付保证；
- causation/correlation 无法表达 fan-in、fan-out 或跨 Thread 工作流的真实关系；
- 发现 ID 复用、sequence 空洞或数值精度导致错误去重、错误排序或 replay 分叉。
