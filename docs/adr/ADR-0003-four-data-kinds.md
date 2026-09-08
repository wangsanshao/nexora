# ADR-0003：ModelItem、AgentItem、DurableRecord 与 CoreEvent 四类数据分离

## 状态

Accepted

Accepted 表示四类数据的职责、类型边界和 reducer 输入已经确定。当前已实现纯领域 reducer、独立 CoreEvent 与 DurableRecord 投影，以及基础 actor、mailbox 和已提交命令幂等。

## 背景

Agent 系统中的“消息”同时服务于模型上下文、产品展示、持久恢复和实时订阅。四个方向对稳定性、敏感性、粒度和生命周期有不同要求：

- 模型需要 Provider-neutral transcript，以及只能由特定 Provider 解释的 opaque state；
- 产品需要可展示的用户消息、Agent 消息、命令执行、文件变更、审批和诊断对象；
- 恢复需要完整、可版本化和可确定性重放的持久事实；
- 实时消费者既需要 durable 生命周期，也需要不适合持久化的 token/output delta。

若四者复用一个大 union 或通过别名继承同一类型，新增 Provider 字段可能泄漏到 UI 或公开事件，ephemeral delta 可能被误写入 journal，展示模型也可能被误当成恢复事实源。reducer 的输入边界会因此失去约束。

## 决策

### 四类数据使用独立类型

`ModelItem`、`AgentItem`、`DurableRecord` 和 `CoreEvent` 必须分别定义，不能复用同一个 union、类型别名、基类或通用 envelope 来表达其业务 payload。

它们可以共享经过明确审查的标量值对象，例如 branded ID、时间戳或 schema version，但共享值对象不得使四种顶层类型可互换。跨边界必须通过显式、可测试的转换或投影函数完成，不能依赖类型断言或结构兼容进行隐式传递。

### ModelItem

`ModelItem` 是 Provider-neutral 的模型 transcript，服务于模型请求和上下文构建。它可以表达用户/助手消息、可展示 reasoning summary、tool call/output、compaction summary、context fragment，以及受保护的 provider opaque state。

Nexora 生成稳定 item ID；Provider ID 仅作为映射元数据。原始 chain-of-thought 不属于 ModelItem。provider opaque state 不得因类型复用而自动进入 AgentItem、公开 CoreEvent、日志或跨 Provider 请求。

### AgentItem

`AgentItem` 是面向产品的当前投影，例如 user message、agent message、reasoning summary、command execution、file change、approval、MCP tool call 和 diagnostic。

AgentItem 由 DurableRecord 投影得到，可以更新其生命周期，但不是 canonical 事实源，也不是 reducer 的输入。需要持久化 AgentItem 变化时，必须写入专用 DurableRecord，再由 reducer 重建投影。

### DurableRecord

`DurableRecord` 是 canonical journal 中可版本化、可重放的领域事实，记录 Thread/Turn/Sampling Step 生命周期、已接受状态变化、ModelItem append、AgentItem 生命周期、审批、工具执行、compaction、usage、终止错误和恢复修复等。

DurableRecord 可以包含完成重放所需的数据副本或专用 snapshot payload，但它不是 ModelItem、AgentItem 或 CoreEvent 的别名，也不能仅保存对 ephemeral 对象的内存引用。每个 token delta 或瞬时输出 delta 不写入 canonical journal。

阶段 1 纯 reducer 的唯一输入是按 `recordSequence` 顺序提供的 DurableRecord。reducer 不消费 ModelItem、AgentItem、CoreEvent 或 Command；它可以在聚合状态中重建 ModelItem 集合和 AgentItem 投影。

### CoreEvent

`CoreEvent` 是面向实时订阅者的事件投影，同时包含：

- 由 DurableRecord 投影出的 durable 生命周期事件；
- `agentMessage.delta`、`reasoningSummary.delta`、`command.outputDelta` 等 ephemeral 活动。

CoreEvent 不是 journal 记录，也不能用于 crash recovery。丢失 ephemeral CoreEvent 不应改变 replay 后的领域状态；需要恢复的最终结果必须先成为 DurableRecord，再投影为 CoreEvent。

### 转换方向

允许的数据流是：

```text
Provider 输入/输出 ↔ 显式 adapter ↔ ModelItem
                                  ↓
已接受的领域事实 → DurableRecord → 纯 reducer → 领域状态/AgentItem 投影
                                  ↓
                              CoreEvent 投影

运行时 ephemeral delta ─────────────────→ CoreEvent
```

任何反向转换都必须有具体业务语义；尤其禁止把 CoreEvent 或 AgentItem 通用序列化后当作 DurableRecord 回放。

## 替代方案

### 使用一个统一 Item/Event union

未采用。虽然初期字段较少，但会把模型、产品、存储和实时协议绑定到同一变更节奏，并放大敏感字段泄漏和错误持久化风险。

### DurableRecord 直接复用领域对象

未采用。领域对象是某一时刻的投影，持久事实需要独立 schema、演进策略和重放语义；直接复用会使迁移和历史兼容依赖当前内存结构。

### reducer 消费 CoreEvent

未采用。CoreEvent 包含 ephemeral delta，可能丢失、重复、过滤或按受众脱敏，不能承担 canonical replay。

### AgentItem 作为唯一事实源

未采用。展示对象会聚合和覆盖历史状态，无法完整表达命令接受、生命周期转换、恢复修复和存储演进。

## 后果

### 正面影响

- Provider 敏感状态、产品展示、持久事实和实时增量具有独立边界。
- journal schema 可以演进，而不强迫模型适配器或公开事件同步变化。
- ephemeral delta 不会进入 reducer 或被误认为持久事实。
- AgentItem 和 CoreEvent 可以按各自受众投影、过滤和脱敏。
- reducer 的确定性输入集合保持最小且可审计。

### 代价

- 需要维护四组类型和显式转换函数，存在一定字段重复。
- 同一业务动作可能需要 DurableRecord payload、AgentItem 投影和 CoreEvent 投影三个表示。
- schema 演进必须分别评估模型、存储、产品和实时协议兼容性。
- TypeScript 的结构类型系统需要 branded 类型、模块边界或 lint/test 防止误用。

## 验证

阶段 1 验证：

1. 四类顶层数据不能在类型层直接互相赋值或以别名复用；
2. reducer 的公开输入只接受 DurableRecord；
3. 相同 DurableRecord 序列可重建完全相同的领域状态和 AgentItem 投影；
4. 插入、丢失或重复 ephemeral CoreEvent 不改变 DurableRecord replay 结果；
5. token/output delta 不出现在 canonical DurableRecord 类型集合；
6. ModelItem 到持久事实、DurableRecord 到 AgentItem/CoreEvent 的转换均为显式函数并有测试；
7. provider opaque state 不会通过通用类型复用进入 AgentItem 或面向用户的 CoreEvent。

阶段 1 已实现 actor、mailbox、命令幂等和 DurableRecord → CoreEvent 纯投影；运行时 EventHub、公开事件投影和 Provider opaque state 仍属于后续阶段。

## 复审条件

满足以下任一条件时复审：

- 某类数据不再具有独立消费者、生命周期或兼容性要求；
- 实际实现无法在不复制超大 payload 的情况下保持边界，且测量证明成本不可接受；
- Provider 协议要求改变 ModelItem 的安全或续接边界；
- journal 不再是 canonical recovery source；
- CoreEvent 需要获得强持久性和完整 replay 保证；
- 发现类型复用导致敏感数据泄漏、ephemeral 数据持久化或恢复结果不确定。
