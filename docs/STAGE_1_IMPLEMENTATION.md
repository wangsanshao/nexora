# Nexora 阶段 1：从一次真实任务理解 Agent 内核

> 归档：历史快照（截至 2026-09-01），当前状态见 [STATUS.md](./STATUS.md)。

> 这不是一份 API 清单。
>
> 本文会一直使用同一个故事：**用户让 Nexora 修复一个登录 Bug**。我们沿着任务实际发生的时间线，解释阶段 1 为什么需要 Thread、Turn、Record、Reducer、Actor、Mailbox、Steer、Interrupt 和 Recovery。
>
> 看完故事后，第二部分再把每个概念映射到具体文件、类型和函数。
>
> **故事与当前实现的边界：**“修复登录 Bug”是未来产品流程的模拟。阶段 1 目前没有自动 Agent loop、模型或工具，也没有代码能自行理解并修复这个 Bug。故事中的每一步现在由测试或外部调用者通过低层 Command 和 `TurnTaskRunner` 驱动；阶段 1 实现并验证的是这些步骤背后的状态、排队、提交、取消和恢复协议。

---

# 第一部分：先理解故事

## 1. 阶段 1 到底在做什么

用户最终想要的是：

```text
用户：登录按钮点了没有反应，请修好并补测试。

Nexora：
1. 读取代码；
2. 调用模型分析；
3. 修改文件；
4. 运行测试；
5. 给用户结果。
```

但阶段 1 **还没有实现模型、文件工具和命令工具**。

阶段 1 先解决的是更底层的问题：

> 当未来模型和工具真的开始工作时，Nexora 怎么保证任务状态不会因为并发、取消、重试或崩溃而混乱？

换句话说，阶段 1 不是在实现“会修 Bug 的大脑”，而是在实现：

- 任务档案；
- 状态机；
- 单线程办事员；
- 排队系统；
- 事实账本；
- 可重放的恢复语义（阶段 1 仍是内存存储，不是生产级跨进程恢复）；
- 取消和续办机制。

可以先用下面的类比建立印象：

| Nexora 概念 | 现实类比 |
| --- | --- |
| Thread | 一个长期项目档案夹 |
| Turn | 用户这一次具体委托 |
| SamplingStep | 为完成委托进行的一次模型思考 |
| ModelItem | 给模型看的对话内容，例如用户原话 |
| AgentItem | 给产品界面展示的消息投影 |
| Command | 一张“请做这件事”的申请单 |
| DurableRecord | 已经盖章入账、可用于恢复的事实 |
| CoreEvent | 告诉实时界面“刚刚发生了什么”的通知 |
| Reducer | 根据全部账本重建当前进度的会计员 |
| ThreadActor | 这个档案唯一的办事员 |
| Mailbox | 办事员桌上的有界收件箱 |
| Journal | 事实账本；阶段 1 用内存实现验证接口，未来才落盘 |
| ProjectionStore | 为查询准备的进度看板 |
| Supervisor | 管理多个档案办事员的主管 |

接下来我们让这些角色进入同一个真实故事。

---

## 2. 故事开始：用户要修登录 Bug

用户输入：

```text
登录按钮点了没有反应，请修复，并补一个回归测试。
```

对用户来说，这只是一句话。

对 Agent 内核来说，需要先回答三个问题：

1. 这句话属于哪个长期会话？
2. 它是不是一个新的用户任务？
3. 如果程序崩溃，重启后怎么知道已经走到了哪里？

因此 Nexora 把任务分成三层。

```text
Thread: 用户与 Nexora 的长期会话
└── Turn: “修复登录 Bug”这一次用户意图
    └── SamplingStep: 第一次请求模型分析代码
```

### 2.1 Thread 为什么不是 Turn

假设用户修完登录 Bug 后又说：

```text
顺便把注册页面也检查一下。
```

这应该是同一个会话里的第二个 Turn，而不是重新创建整个会话。

```text
Thread: 项目维护会话
├── Turn 1: 修复登录 Bug
└── Turn 2: 检查注册页面
```

所以：

- Thread 是长期档案；
- Turn 是一次完整用户意图；
- SamplingStep 是一次模型请求。

对应类型：

- `Thread`：`packages/nexora/src/domain/model.ts:36`
- `Turn`：`packages/nexora/src/domain/model.ts:46`
- `SamplingStep`：`packages/nexora/src/domain/model.ts:57`

---

## 3. 第一个关键决定：不直接修改状态，只记录事实

一种最直接的写法是：

```ts
thread.activeTurnId = turnId;
turn.status = "sampling";
```

问题是，程序一旦崩溃，这些内存变量就没了。

重启后 Nexora 无法回答：

- Thread 创建过吗？
- Turn 开始了吗？
- 模型请求开始了吗？
- 用户消息有没有保存？
- Turn 是完成、失败还是被打断？

阶段 1 选择的做法是：**先记录发生过的事实，再由事实推导状态。**

阶段 1 没有一个高层 `startTurn("修复登录 Bug")` 自动完成所有动作。当前必须由测试或外部调用者分别提交低层 Command。一个更完整的账本顺序是：

```text
Record 1: thread.created
Record 2: turn.queued
Record 3: modelItem.appended(user_message = 用户原话)
Record 4: agentItem.appended(userMessage = 产品展示消息)
Record 5: turn.phaseChanged queued → preparing
Record 6: turn.phaseChanged preparing → sampling
Record 7: samplingStep.started
```

其中：

- `ModelItem` 是将来构造模型上下文时使用的 transcript；
- `AgentItem` 是给 UI 或产品层展示的投影；
- `DurableRecord` 是能够用于 replay 的事实；
- `CoreEvent` 是实时通知，不是恢复事实。

用户原话不会因为 `turn.queued` 自动保存。当前调用者必须另外提交 `modelItem.append` 和 `agentItem.append` 低层 Command，分别产生上面的 Record 3 和 Record 4。

这些 Record 不是“希望发生什么”，而是“系统已经接受并确认发生了什么”。

### 3.1 Command 和 Record 的区别

用户或系统先提交 Command：

```text
Command: 请创建 Thread
Command: 请 Queue 一个 Turn
Command: 请把 Turn 从 preparing 改到 sampling
```

Command 可能被拒绝。

例如，在 Thread 尚未创建时提交：

```text
Command: turn.queue
```

这是非法请求，不能写入历史。

只有被接受的 Command 才会产生 DurableRecord：

```text
Command: turn.queue
    │
    ├── 合法 → Record: turn.queued
    └── 非法 → 返回 DomainRecordError，不写 Record
```

这就是为什么 Command 不能直接用于恢复：Command 只表示请求，不表示请求成功。

Command 定义：`packages/nexora/src/application/actor/thread-command.ts:42`

Record 定义：`packages/nexora/src/domain/records.ts:41`

Command 到 Record 的显式转换：

`packages/nexora/src/application/actor/thread-command.ts:118`

### 3.2 为什么一条低层 Command 只产生一条 Record

现在没有实现一个高层 `turn.start`，一次自动产生：

```text
turn.queued
modelItem.appended
agentItem.appended
turn.phaseChanged
```

原因是阶段 1 尚未定义多 Record 的原子事务。

如果四条 Record 写到第二条时崩溃，系统必须知道剩下两条怎么办。为了先把边界做正确，阶段 1 保持：

```text
一条低层 Command → 一条 DurableRecord
```

这不是最终产品 API，而是当前可靠内核的基础。

---

## 4. Reducer：用账本重建现在

现在已有下面的历史：

```text
1 thread.created
2 turn.queued
3 modelItem.appended(user_message)
4 agentItem.appended(userMessage)
5 turn.phaseChanged queued → preparing
6 turn.phaseChanged preparing → sampling
7 samplingStep.started
```

Reducer 会按顺序读取这些事实：

```text
初始：没有状态

应用 Record 1
→ 创建 active Thread

应用 Record 2
→ 创建 queued Turn
→ Thread.activeTurnId = 当前 Turn

应用 Record 3
→ 保存用户原话的 ModelItem

应用 Record 4
→ 保存产品展示用的 AgentItem

应用 Record 5
→ Turn.status = preparing

应用 Record 6
→ Turn.status = sampling

应用 Record 7
→ 创建 active SamplingStep
```

最终得到 ThreadState。

```text
ThreadState
├── Thread(active, activeTurnId = turn-1)
├── Turn(turn-1, sampling)
├── SamplingStep(step-1, active)
├── ModelItems[]
├── AgentItems[]
└── PendingSteers[]
```

Reducer 实现：`packages/nexora/src/domain/reducer.ts:44`

完整重放入口：`packages/nexora/src/domain/reducer.ts:559`

### 4.1 为什么 Replay 必须是确定性的

假设今天和明天都使用相同的 Record：

```ts
replayThread(records)
```

必须得到完全相同的 ThreadState。

所以 Reducer 不能：

- 读取当前时间；
- 生成随机 ID；
- 访问网络；
- 调用模型；
- 读取环境变量；
- 执行工具。

时间、ID 和顺序必须已经写在 Record 里。

### 4.2 Record Sequence 为什么严格连续

每个 Thread 的 Record 顺序必须是：

```text
1, 2, 3, 4, 5
```

下面都非法：

```text
1, 2, 4      缺少 3
1, 2, 2      重复
1, 3, 2      回退
0, 1, 2      从 0 开始
```

如果允许空洞，重放时无法知道：

- Record 3 还没加载；
- Record 3 已损坏；
- Record 3 从来不存在。

Reducer 在 `packages/nexora/src/domain/reducer.ts:73` 检查顺序。

公共安全整数校验在 `packages/nexora/src/domain/envelopes.ts:50`。

### 4.3 如果没有 Reducer 会怎样

系统会出现两套事实：

- Actor 自己修改一套状态；
- 重启时恢复逻辑再修改另一套状态。

时间久了，两套规则必然不同。

阶段 1 强制：

> 在线执行和崩溃恢复都使用同一个 Reducer。

---

## 5. Actor：一个 Thread 只有一个办事员

用户操作、模型结果、工具结果、interrupt 都可能同时到来。

如果这些代码都直接写状态：

```text
用户追加输入 ───────┐
模型完成 ──────────┼── 同时修改 Thread
工具完成 ──────────┤
用户 interrupt ────┘
```

就会产生竞态：

- 两个 Command 分配相同 sequence；
- Turn 已完成后又写入 Item；
- interrupt 和 completion 都写 terminal Record；
- journal 已写入但内存状态没更新；
- 内存状态已更新但 journal 写失败。

阶段 1 在**单个 ThreadSupervisor 实例内**为每个 Thread 设置一个 ThreadActor，相当于唯一办事员。

这只是进程内所有权约定：当前仍可以绕过 Supervisor 直接创建 Actor，也没有接入跨进程 lock/fencing。因此“一个 Thread 只有一个 Actor”在阶段 1 还不是全局、跨进程强制保证。

```text
所有输入
   │
   ▼
有界 Mailbox
   │
   ▼
ThreadActor 单线程处理
   │
   ├── 分配 sequence
   ├── 调用 reducer 验证
   ├── append journal
   └── 发布新状态
```

ThreadActor：`packages/nexora/src/application/actor/thread-actor.ts:254`

Actor loop：`packages/nexora/src/application/actor/thread-actor.ts:526`

### 5.1 Actor Runtime 与 Thread Lifecycle 不是一回事

Thread 的持久状态只有：

```text
active | archived
```

Actor 的进程内状态是：

```text
loading | idle | running | stopped | faulted
```

例如：

- Thread 可以是 active，但 Actor 尚未加载；
- Actor 可以 stopped，但 Thread 仍是 active；
- Actor faulted 不会自动把 Thread archived；
- archived Thread 加载后，Actor 可以是 idle。

这是为了防止“进程状态污染业务事实”。

对应 ADR：`docs/adr/ADR-0002-thread-actor-and-lifecycle.md:25`

### 5.2 为什么 Actor Reload 后是 Idle

假设一段仍然存在的 journal 历史显示：

```text
Turn.status = sampling
```

重新创建 Actor 后，不能因为看到 sampling 就自动再次调用模型或执行工具，因为旧请求的结果可能未知。当前 InMemoryThreadJournal 不提供真正的跨进程保存；这里只说明 Actor 对既有历史的加载语义。

所以新 Actor 会：

```text
loading
→ replay journal
→ idle
```

即使 DurableRecord 里还有 active Turn，也不声称存在 live task。

必须由上层显式决定：

- 继续启动新 task；
- interrupt 旧 Turn；
- 标记 recoverable；
- 创建 recovery Turn。

---

## 6. Mailbox：不是普通数组，而是有界收件箱

ThreadActor 只能串行处理，因此所有消息先进入 Mailbox。

如果 Mailbox 无限增长：

```text
生产速度 > 消费速度
→ 内存持续增长
→ 最终 OOM
```

因此 BoundedMailbox 有固定容量。

实现：`packages/nexora/src/application/actor/bounded-mailbox.ts:19`

### 6.1 外部消息使用 offer

外部 Command 使用：

```ts
mailbox.offer(command)
```

结果：

```text
accepted
full
closed
```

满了就立即告诉调用方，不在内部偷偷建立无限等待队列。

### 6.2 内部 Completion 使用 put

模型或工具的 terminal completion 不能因为 Mailbox 暂满就丢掉。

因此内部消息使用：

```ts
await mailbox.put(completion, signal)
```

它会在容量暂时不足时等待，而不是像 `offer()` 一样立即返回 full。但这不是无限期、无条件的可靠投递：

- 等待 producer 的数量本身也有硬上限，达到上限时 `put()` 会 reject；
- AbortSignal 取消时 `put()` 会 reject；
- Mailbox close 时尚未被接受的 `put()` 返回 closed；
- Mailbox fault abort 时等待中的 producer 会被拒绝。

ThreadActor 把无法投递 terminal completion 视为无法继续保证状态一致性的运行时故障，并进入 faulted。这样系统保持有界和 fail closed，而不是承诺绝不会失败。

### 6.3 close 和 abort

Graceful close：

```text
拒绝新消息
→ 处理已经接受的消息
→ 队列耗尽
→ closed
```

Fault abort：

```text
立即拒绝 consumer、producer 和 buffered messages
```

---

## 7. Journal：已经发生的事实账本

Actor 接受 Command 后构造 Record：

```text
recordId
recordSequence
threadId
recordedAt
causationId
correlationId
payload
```

其中：

- `causationId` 回答“谁直接导致了这条 Record”，例如某个 Command；
- `correlationId` 回答“这些 Command、Record、Event 是否属于同一条用户任务处理链”。

例如用户的登录 Bug 请求可能产生多条 Record，它们有不同 recordId，但共享同一个 correlationId。

然后写入 ThreadJournal。

Port：`packages/nexora/src/ports/thread-journal.ts:6`

内存实现：`packages/nexora/src/adapters/persistence/in-memory-thread-journal.ts:5`

### 7.1 为什么 Journal 还要按 Command ID 查询

用户提交 Command 后网络断开，不知道服务端是否成功。

他用相同 Command ID 重试：

```text
Command ID = command-123
```

Actor 会依次检查：

1. 这个 Command 是否仍 pending；
2. 是否在近期完成缓存中；
3. journal 是否已有由 command-123 产生的 Record。

如果已有，就根据原 Record 重建 committed 结果，不再写第二条 Record。`recordId` 和 `recordSequence` 与首次提交一致；原 `activitySequence` 没有持久化，因此 journal 回查结果中的该字段为 `null`，不能依赖重试结果与首次返回逐字段完全相同。

这使幂等在下面场景仍有效：

- 同一 Actor 内并发重试；
- completed cache 被淘汰；
- Actor 重启；
- journal 已写入但 append 返回错误。

### 7.2 Command ID Collision

如果相同 Command ID 对应不同内容：

```text
command-123: thread.create
command-123: turn.complete
```

系统不会猜哪个正确，而是返回 `CommandIdCollisionError`。

逻辑命令身份比较：

```text
commandId + correlationId + command payload
```

### 7.3 现在的 Journal 不是什么

InMemoryThreadJournal 只验证进程内语义。

它没有：

- 文件写入；
- fsync；
- durability barrier；
- segment/manifest；
- checksum；
- 跨进程 lock/fencing；
- OS crash 和断电保证。

所以阶段 1 的 Journal 是**内存语义实现**，不是生产持久化。

---

## 8. 用户中途追加要求：Steer

任务正在进行时，用户突然说：

```text
另外，回归测试要覆盖 token 过期的情况。
```

这不是一个全新的 Turn。用户希望当前任务吸收这个要求。

这就是 steer。

### 8.1 为什么不能直接塞进当前模型请求

当前模型请求已经发送，它使用的上下文必须保持不变。

如果请求发送后偷偷修改上下文：

- 无法知道模型到底看到了哪些内容；
- replay 无法重建当时请求；
- 在未来持久 Journal 中发生 crash/replay 时，steer 可能重复消费或丢失。

所以 steer 先进入 pending queue：

```text
Record: turn.steerQueued
→ 创建普通 user_message ModelItem
→ PendingSteers 追加 item ID
```

Record 定义：`packages/nexora/src/domain/records.ts:41`

Reducer 处理：`packages/nexora/src/domain/reducer.ts:242`

### 8.2 为什么 Steer 必须 Durable

如果只放内存：

```text
用户提交 steer
→ UI 显示成功
→ 进程崩溃
→ steer 消失
```

这是不可接受的。

只有写成 DurableRecord，才能在仍保存该历史的情况下通过 replay 恢复 pending steer。阶段 1 用内存 Journal 验证这一语义；跨进程保存要等生产 Journal adapter。

### 8.3 为什么 Steer 还是 user_message

`steer` 是应用层的排队语义，不是模型协议的新角色。

模型最终看到的仍然是一条用户消息：

```text
ModelItem.type = user_message
```

### 8.4 Steer 容量

Steer 可能长期 pending，因此不能只依赖 Mailbox 容量。

ThreadActor 单独限制：

- pending item 数量；
- 单条 UTF-8 字节数；
- pending 总 UTF-8 字节数。

检查位于 `packages/nexora/src/application/actor/thread-actor.ts:1080`。

使用 UTF-8 字节而不是 `string.length`，因为：

```text
"a"    一个 UTF-8 字节
"你"   三个 UTF-8 字节
```

### 8.5 在下一个 SamplingStep 原子消费

当前 Step 完成后，Turn task 开始下一个 Step：

```ts
const consumed = await context.startSamplingStep(stepId, ordinal);
```

Actor 收到消息时读取**此刻**全部 pending steer，然后写一条 Record：

```text
samplingStep.started
consumedSteerItemIds = [steer-1, steer-2]
```

Reducer 在同一次 apply 中：

1. 检查 IDs 与 pending queue 完全一致；
2. 检查 FIFO 顺序；
3. 创建 SamplingStep；
4. 把 IDs 保存到 Step；
5. 清空 pending queue。

因此不会出现：

```text
steer 已标记消费
但 SamplingStep 还没创建
```

### 8.6 Late Steer

假设 task 即将完成时，用户的 steer 已先写入 journal。

此时不能静默完成 Turn，否则用户输入会丢失。

Reducer 会拒绝：

```text
turn.complete
原因：还有 pending steer
```

Actor 把它理解为正常业务仲裁，而不是基础设施故障：

- 当前 task 结束；
- Actor 回到 idle；
- Turn 仍 active；
- pending steer 保留；
- 上层可以再启动一个 task 继续处理。

---

## 9. 用户点击停止：Interrupt

任务正在运行，用户点击停止。

一种错误实现是立即写：

```text
Record: turn.interrupted
```

但此时底层模型或工具可能仍在运行。

如果工具其实没有停止，历史却写“已中断”，事实就错了。

阶段 1 使用两阶段流程。

### 9.1 第一步：请求取消

```text
interruptTurn(request)
→ Actor 保留 interrupt command ID/correlation
→ Abort 当前 Turn scope
```

### 9.2 第二步：等待任务确认结果

Turn task 最终可能返回：

```text
cancelled    TurnTaskRunner 声明底层工作已确认停止
uncertain    TurnTaskRunner 声明无法确认是否停止
completed    自然完成抢先发生
failed       自然失败抢先发生
```

映射：

```text
cancelled → turn.interrupted
uncertain → turn.recoverable
completed → turn.completed，并拒绝 interrupt
failed    → turn.failed，并拒绝 interrupt
```

只有 `turn.interrupted` 或 `turn.recoverable` Record 提交成功后，interrupt Promise 才 resolve。

这里的“已确认停止”是 `TurnTaskRunner`/具体 adapter 的语义责任，不是 ThreadActor 自己探测出来的事实。阶段 1 没有真实进程或工具 adapter，因此只验证 Runner 如何把 `cancelled` 与 `uncertain` 结果交给 Actor。未来进程工具必须在确认进程树已停止后才能返回 cancelled；如果无法确认，必须返回 uncertain。

当前还有一个保守行为：如果 Turn scope 已 aborted，而 Runner 直接抛异常，Actor 会把它归类为 cancelled。这个约定适用于遵守取消协议的阶段 1 fake task；真实副作用 adapter 必须提供更严格的终止确认，不能只依赖 Promise 因 AbortSignal 而 reject。

### 9.3 Interrupt Command ID 为什么要一直保留

从 interrupt 被 Actor 接受到 terminal Record 写入，Command ID 不能被其他 Command 抢占。

否则会发生：

```text
interrupt 使用 command-X
另一个 Command 也使用 command-X 并先入账
task cancelled 后无法写 interrupt Record
```

阶段 1 对这个竞态有专门保护和测试。

### 9.4 Interrupted 与 Recoverable 的区别

Interrupted：

```text
确认工作已经停止
→ 可以安全开始普通新 Turn
```

Recoverable：

```text
结果不确定
→ 不能自动重试原工作
→ 上层应该显式创建 recovery Turn，以保留恢复关系
```

当前 reducer 会校验 `turn.recoveryQueued` 只能引用 recoverable Turn，但它还没有禁止上层随后创建一个不带恢复关系的普通 Turn；“recoverable 后必须使用 recovery Turn”目前是上层产品策略，不是领域层强制不变量。

---

## 10. 保存下来的历史如何恢复 Actor 状态

下面先假设 DurableRecord 历史仍然存在，并被提供给一个新 Actor。阶段 1 的默认实现是 `InMemoryThreadJournal`，真实进程退出后数据会消失，因此这里验证的是 **replay 和重新创建 Actor 的恢复语义**，不是已经具备生产级跨进程持久恢复。

假设旧 Actor 终止前，保留下来的历史对应下面状态：

```text
Thread active
Turn sampling
SamplingStep active
```

重新创建 Actor，并给它提供这段仍存在的 Record 历史：

```text
new ThreadActor
→ runtime = loading
→ journal.readAll()
→ replayThread(records)
→ 恢复 ThreadState
→ runtime = idle
```

为什么不是 running？

因为内存中的旧任务已经不存在，系统不能假装仍在监督模型或工具。

接下来由上层显式决定：

- interrupt orphaned Turn；
- 标记 recoverable；
- 创建 recovery Turn；
- 在安全条件下启动新的 task。

### 10.1 Recovery Turn

如果旧任务结果不确定：

```text
Turn 1 → recoverable
Turn 2 → queued, recoveredFromTurnId = Turn 1
```

旧 Turn 的历史不会被重写。

这让审计能回答：

- 哪个任务出问题；
- 哪个新任务是恢复任务；
- 是否可能存在 uncertain side effect。

---

## 11. Supervisor：同时管理多个 Thread

用户可能同时打开多个会话：

```text
Thread A: 修复登录 Bug
Thread B: 优化搜索性能
Thread C: 更新依赖
```

每个 Thread 有自己的 Actor，ThreadSupervisor 负责管理它们。

实现：`packages/nexora/src/application/actor/thread-supervisor.ts:38`

### 11.1 同 Thread 并发 Load

两个调用同时 load Thread A 时，只创建一个 Actor，共享同一个 start Promise。

### 11.2 最大加载数量

Supervisor 有 `maxLoadedThreads` 硬上限。

达到容量后不会：

- 自动淘汰 idle Actor；
- 自动 interrupt running Actor；
- 偷偷覆盖旧 entry。

而是明确返回容量错误。

### 11.3 Fault Isolation

Thread A faulted，不会让 Thread B、C 或 Supervisor 自动 fault。

Faulted Actor 保留，直到显式：

- unload；
- restartFaulted。

### 11.4 为什么 Faulted Actor 仍占容量

如果 Supervisor 自动删除 faulted entry，另一个调用可能立即创建第二个 Actor，而旧 Actor 仍有外部引用。

保留 entry 可以防止同一 Thread 出现两个 live Actor。

---

## 12. ProjectionStore：查询看板，不是事实源

Journal 适合顺序写入和恢复，但不适合所有查询。

例如 UI 想快速获取：

```text
当前 Turn 状态
最后一条 Record sequence
当前 ModelItems
```

ProjectionStore 保存从 Journal 推导出的快照。

Port：`packages/nexora/src/ports/projection-store.ts:11`

内存实现：`packages/nexora/src/adapters/persistence/in-memory-projection-store.ts:14`

### 12.1 Watermark

Watermark 表示：

```text
Projection 已经处理到 recordSequence N
```

如果 watermark = 5，则 Projection 不能包含 Record 6 的数据。

### 12.2 applyConfirmed

ProjectionStore 只接受：

- 同一 Thread；
- 从 watermark + 1 开始；
- sequence 连续；
- 不超过 confirmedThrough。

然后：

1. 合并历史；
2. replay；
3. 全部成功后一次替换 state + watermark。

失败时旧快照不变。

### 12.3 为什么目前没接入 Actor

当前 Journal 没有 production durability barrier。

如果现在强绑定：

```text
journal append
→ projection update
```

还无法定义：

- Projection 失败时 Command 是否算成功；
- 如何 catch up；
- watermark 对应哪个 durability barrier；
- Actor 是否应该因查询投影失败而 fault。

所以阶段 1 只实现独立契约和内存 adapter。

---

# 第二部分：把故事映射到源码

## 13. 先沿着源码走一遍登录 Bug 故事

这一节不按文件分类，而是按真实调用顺序把第一部分的故事连接到代码。

### 13.1 上层取得 ThreadActor

未来的 AgentClient 或应用层会先调用：

```text
ThreadSupervisor.load(threadId)
```

Supervisor 创建或复用 Actor：

```text
ThreadSupervisor.load
→ createActor(threadId)
→ ThreadActor.start
→ journal.readAll
→ reducer replay
→ actor loop 开始等待 mailbox
```

对应：

- `ThreadSupervisor.load()`：`packages/nexora/src/application/actor/thread-supervisor.ts:64`
- `ThreadActor.start()`：`packages/nexora/src/application/actor/thread-actor.ts:327`
- `#loadAndStartLoop()`：`packages/nexora/src/application/actor/thread-actor.ts:499`

当前没有 AgentClient 自动调用这条链，测试直接调用 Supervisor/Actor。

### 13.2 外部调用者逐条建立登录 Bug Turn

当前低层协议需要分别提交：

```text
actor.submit(thread.create)
actor.submit(turn.queue)
actor.submit(modelItem.append(user_message))
actor.submit(agentItem.append(userMessage))
actor.submit(turn.changePhase queued → preparing)
actor.submit(turn.changePhase preparing → sampling)
```

每次 `submit()` 的内部调用链相同：

```text
ThreadActor.submit
→ mailbox.offer
→ #runLoop 取出 QueuedCommand
→ #processCommand
→ journal.findByCommandId
→ threadCommandToRecordPayload
→ reducer.apply
→ journal.append
→ resolve CommittedCommandResult
```

对应：

- `submit()`：`packages/nexora/src/application/actor/thread-actor.ts:341`
- `#runLoop()`：`packages/nexora/src/application/actor/thread-actor.ts:526`
- `#processCommand()`：`packages/nexora/src/application/actor/thread-actor.ts:940`
- Command → Record：`packages/nexora/src/application/actor/thread-command.ts:118`
- Reducer：`packages/nexora/src/domain/reducer.ts:44`

### 13.3 外部调用者启动阶段 1 Fake Turn Task

```text
actor.startTurnTask(turnId, correlationId, runner)
```

Actor 处理消息后创建 CancellationScope，然后异步调用 Runner：

```text
startTurnTask
→ mailbox
→ #handleStartTurnTask
→ 创建 ActiveTurnTask + CancellationScope
→ #runTurnTask（不阻塞 actor loop）
```

对应：

- `startTurnTask()`：`packages/nexora/src/application/actor/thread-actor.ts:395`
- `#handleStartTurnTask()`：`packages/nexora/src/application/actor/thread-actor.ts:573`
- `#runTurnTask()`：`packages/nexora/src/application/actor/thread-actor.ts:609`

### 13.4 Runner 开始一次 SamplingStep

Runner 调用：

```ts
const steerIds = await context.startSamplingStep(stepId, ordinal);
```

实际链路：

```text
TurnTaskContext.startSamplingStep
→ mailbox.put(captureSamplingStep)
→ actor loop
→ #handleCaptureSamplingStep
→ 读取最新 pendingSteers
→ internal samplingStep.start Command
→ #processCommand
→ Record: samplingStep.started
→ 返回 consumedSteerItemIds
```

对应：

- `#captureSamplingStep()`：`packages/nexora/src/application/actor/thread-actor.ts:654`
- `#handleCaptureSamplingStep()`：`packages/nexora/src/application/actor/thread-actor.ts:684`

### 13.5 用户在任务中提交 Steer

外部调用者提交：

```text
actor.submit(turn.steer)
```

Actor 仍然走统一 Command 链，Reducer 在同一条 `turn.steerQueued` Record 中：

```text
追加 user_message ModelItem
+ 添加 PendingSteer
```

对应：

- steer Command：`packages/nexora/src/application/actor/thread-command.ts:42`
- 容量检查：`packages/nexora/src/application/actor/thread-actor.ts:1080`
- Reducer `#queueSteer()`：`packages/nexora/src/domain/reducer.ts:242`

它不会直接调用 Turn task，也不会 abort 当前 Step。

### 13.6 Runner 结束 Step 和 Turn

Runner 调用：

```text
context.completeSamplingStep(stepId)
return { type: completed }
```

两次结果都通过 mailbox 回投：

```text
completeSamplingStep
→ finishSamplingStep message
→ internal samplingStep.complete Command
→ DurableRecord

TurnTaskOutcome.completed
→ turnTaskCompletion message
→ internal turn.complete Command
→ DurableRecord
```

对应：

- `#finishSamplingStep()`：`packages/nexora/src/application/actor/thread-actor.ts:708`
- `#handleFinishSamplingStep()`：`packages/nexora/src/application/actor/thread-actor.ts:738`
- `#handleTurnTaskCompletion()`：`packages/nexora/src/application/actor/thread-actor.ts:831`
- `#commitInternalCommand()`：`packages/nexora/src/application/actor/thread-actor.ts:903`

### 13.7 用户 Interrupt

```text
actor.interruptTurn(request)
→ interrupt message 进入 mailbox
→ Actor 查询 command ID 是否冲突/已提交
→ 绑定到当前 ActiveTurnTask
→ Abort Turn scope
→ Runner 返回 cancelled 或 uncertain
→ terminal completion 回投
→ turn.interrupted 或 turn.recoverable Record
→ interrupt Promise resolve
```

对应：

- `interruptTurn()`：`packages/nexora/src/application/actor/thread-actor.ts:431`
- `#handleInterruptTurn()`：`packages/nexora/src/application/actor/thread-actor.ts:764`
- completion 仲裁：`packages/nexora/src/application/actor/thread-actor.ts:831`

### 13.8 重建 Actor

```text
new ThreadActor(...same retained records...)
→ start
→ journal.readAll
→ ThreadRecordReducer.apply(record...)
→ assertValid
→ runtime idle
```

这验证的是“同一历史可以恢复同一领域状态”。阶段 1 的默认内存 Journal 不会跨真实进程保存数据。

下面的逐文件章节是参考索引。第一次阅读时，如果这一节的调用链已经清楚，可以只在需要定位实现时查阅。

## 14. 文件地图

```text
packages/nexora/src/
├── domain/
│   ├── model.ts              故事里的名词和状态
│   ├── envelopes.ts          Command/Event/Record 外壳
│   ├── records.ts            可以写入账本的事实
│   ├── reducer.ts            从事实重建状态
│   ├── invariants.ts         状态体检器
│   └── core-events.ts        把事实投影成实时通知
├── application/actor/
│   ├── bounded-mailbox.ts    有界收件箱
│   ├── cancellation-scope.ts 父子取消树
│   ├── thread-command.ts     请求及 Command→Record 映射
│   ├── turn-task.ts          后台任务协议
│   ├── thread-actor.ts       每个 Thread 的唯一办事员
│   └── thread-supervisor.ts  多 Actor 主管
├── ports/
│   ├── clock.ts
│   ├── id-source.ts
│   ├── thread-journal.ts
│   └── projection-store.ts
└── adapters/persistence/
    ├── in-memory-thread-journal.ts
    └── in-memory-projection-store.ts
```

---

## 15. `domain/model.ts`：系统有哪些东西

文件：`packages/nexora/src/domain/model.ts`

### 15.1 ID 类型

`BrandedId` 和各 ID：`packages/nexora/src/domain/model.ts:3`

作用：编译期阻止把 TurnId 当 ThreadId 使用。

### 15.2 ActivityRef

`packages/nexora/src/domain/model.ts:13`

让 JSON 中保留 command/event/record 类别。

### 15.3 DomainFailure

`packages/nexora/src/domain/model.ts:19`

持久化错误的最小结构：code + message。

### 15.4 状态类型

- ThreadLifecycle：`packages/nexora/src/domain/model.ts:24`
- ActiveTurnStatus：`packages/nexora/src/domain/model.ts:25`
- TurnStatus：`packages/nexora/src/domain/model.ts:32`
- SamplingStepStatus：`packages/nexora/src/domain/model.ts:33`

### 15.5 聚合对象

- Thread：`packages/nexora/src/domain/model.ts:36`
- Turn：`packages/nexora/src/domain/model.ts:46`
- SamplingStep：`packages/nexora/src/domain/model.ts:57`
- ModelItem：`packages/nexora/src/domain/model.ts:71`
- AgentItem：`packages/nexora/src/domain/model.ts:99`
- PendingSteer：`packages/nexora/src/domain/model.ts:128`
- ThreadState：`packages/nexora/src/domain/model.ts:134`

### 15.6 辅助函数

- 各 ID 构造函数：`packages/nexora/src/domain/model.ts:157`
- commandRef/eventRef/recordRef：`packages/nexora/src/domain/model.ts:166`
- isTerminalTurnStatus：`packages/nexora/src/domain/model.ts:170`

---

## 16. `domain/records.ts`：哪些事情可以写进历史

文件：`packages/nexora/src/domain/records.ts`

### 16.1 Record Data

- ModelItemRecordData：`packages/nexora/src/domain/records.ts:15`
- AgentItemRecordData：`packages/nexora/src/domain/records.ts:32`

它们故意不直接复用内存对象类型。

### 16.2 ThreadRecordPayload

`packages/nexora/src/domain/records.ts:41`

定义全部阶段 1 持久事实。

### 16.3 ThreadRecord

`packages/nexora/src/domain/records.ts:99`

```ts
DurableEnvelope<ThreadRecordPayload>
```

### 16.4 转换函数

- toModelItemRecordData：`packages/nexora/src/domain/records.ts:101`
- toAgentItemRecordData：`packages/nexora/src/domain/records.ts:121`

作用：白名单式复制可持久化字段。

---

## 17. `domain/reducer.ts`：每条事实如何改变状态

文件：`packages/nexora/src/domain/reducer.ts`

### 17.1 公开 API

- ThreadRecordReducer：`packages/nexora/src/domain/reducer.ts:44`
- apply：应用一条 Record；
- state：返回 detached snapshot；
- assertValid：运行完整 invariant；
- replayThread：`packages/nexora/src/domain/reducer.ts:559`

### 17.2 统一入口

`#applyRecord`：`packages/nexora/src/domain/reducer.ts:73`

检查 sequence、Thread 归属和 archived 状态。

### 17.3 首记录

`#createThread`：`packages/nexora/src/domain/reducer.ts:96`

要求 sequence 1 + thread.created。

### 17.4 Payload 分发

`#applyPayload`：`packages/nexora/src/domain/reducer.ts:124`

穷尽处理每个 Record type。

### 17.5 主要状态变更函数

- archive Thread：`packages/nexora/src/domain/reducer.ts:204`
- queue Turn/recovery Turn：`packages/nexora/src/domain/reducer.ts:212`
- queue steer：`packages/nexora/src/domain/reducer.ts:242`
- change phase：`packages/nexora/src/domain/reducer.ts:259`
- complete Turn：`packages/nexora/src/domain/reducer.ts:276`
- fail Turn：`packages/nexora/src/domain/reducer.ts:288`
- interrupt Turn：`packages/nexora/src/domain/reducer.ts:305`
- mark recoverable：`packages/nexora/src/domain/reducer.ts:322`
- interrupt active Step：`packages/nexora/src/domain/reducer.ts:341`
- fail active Step：`packages/nexora/src/domain/reducer.ts:357`
- start SamplingStep：`packages/nexora/src/domain/reducer.ts:378`
- end SamplingStep：`packages/nexora/src/domain/reducer.ts:425`
- append ModelItem：`packages/nexora/src/domain/reducer.ts:457`
- append AgentItem：`packages/nexora/src/domain/reducer.ts:479`
- terminal Turn 清理：`packages/nexora/src/domain/reducer.ts:543`

---

## 18. `domain/invariants.ts`：完整状态有没有自相矛盾

文件：`packages/nexora/src/domain/invariants.ts`

- InvariantViolation：`packages/nexora/src/domain/invariants.ts:10`
- checkThreadInvariants：`packages/nexora/src/domain/invariants.ts:15`
- assertThreadInvariants：`packages/nexora/src/domain/invariants.ts:224`

Reducer 检查历史转换；Invariant checker 检查最终快照。

两者职责不同，不能互相替代。

---

## 19. `domain/core-events.ts`：告诉外界发生了什么

文件：`packages/nexora/src/domain/core-events.ts`

### 19.1 类型

- CoreEventPayload：`packages/nexora/src/domain/core-events.ts:18`
- DurableCoreEventPayload：`packages/nexora/src/domain/core-events.ts:20`
- EphemeralCoreEventPayload：`packages/nexora/src/domain/core-events.ts:112`
- CoreEvent：`packages/nexora/src/domain/core-events.ts:137`

### 19.2 投影函数

`projectThreadRecordToCoreEvent`：`packages/nexora/src/domain/core-events.ts:155`

当前只实现纯投影，没有 EventHub。

### 19.3 当前因果限制

外部 Command → Record 和 Record → CoreEvent 已保留直接 causation。

后台 completion 创建的内部 Command 目前 `causationId = null`，只继承 correlation；completion signal 身份将在后续事件管线中补齐。

---

## 20. `thread-command.ts`：请求如何变成事实

文件：`packages/nexora/src/application/actor/thread-command.ts`

- ModelItemCommandData：`packages/nexora/src/application/actor/thread-command.ts:16`
- AgentItemCommandData：`packages/nexora/src/application/actor/thread-command.ts:33`
- ThreadCommand：`packages/nexora/src/application/actor/thread-command.ts:42`
- ThreadCommandSubmission：`packages/nexora/src/application/actor/thread-command.ts:88`
- threadCommandTurnId：`packages/nexora/src/application/actor/thread-command.ts:95`
- threadCommandToRecordPayload：`packages/nexora/src/application/actor/thread-command.ts:118`

---

## 21. `thread-actor.ts`：最复杂的协调者

文件：`packages/nexora/src/application/actor/thread-actor.ts`

### 21.1 公开 API

- start：`packages/nexora/src/application/actor/thread-actor.ts:327`
- submit：`packages/nexora/src/application/actor/thread-actor.ts:341`
- startTurnTask：`packages/nexora/src/application/actor/thread-actor.ts:395`
- interruptTurn：`packages/nexora/src/application/actor/thread-actor.ts:431`
- waitForTurnTask：`packages/nexora/src/application/actor/thread-actor.ts:481`
- stop：`packages/nexora/src/application/actor/thread-actor.ts:485`
- abort：`packages/nexora/src/application/actor/thread-actor.ts:492`

### 21.2 主要私有流程

- load + replay：`packages/nexora/src/application/actor/thread-actor.ts:499`
- actor loop：`packages/nexora/src/application/actor/thread-actor.ts:526`
- start task：`packages/nexora/src/application/actor/thread-actor.ts:573`
- run task：`packages/nexora/src/application/actor/thread-actor.ts:609`
- capture SamplingStep：`packages/nexora/src/application/actor/thread-actor.ts:654`
- Actor 处理 Step capture：`packages/nexora/src/application/actor/thread-actor.ts:684`
- finish SamplingStep：`packages/nexora/src/application/actor/thread-actor.ts:708`
- Actor 处理 Step finish：`packages/nexora/src/application/actor/thread-actor.ts:738`
- Actor 处理 interrupt：`packages/nexora/src/application/actor/thread-actor.ts:764`
- Actor 处理 task terminal outcome：`packages/nexora/src/application/actor/thread-actor.ts:831`
- internal Command：`packages/nexora/src/application/actor/thread-actor.ts:903`
- 统一 Command 提交：`packages/nexora/src/application/actor/thread-actor.ts:940`
- steer 容量：`packages/nexora/src/application/actor/thread-actor.ts:1080`
- sticky fault：`packages/nexora/src/application/actor/thread-actor.ts:1124`
- graceful stop：`packages/nexora/src/application/actor/thread-actor.ts:1221`

阅读这个文件时，先抓住一条规则：

> 任何可能改变 Thread 状态的异步结果，最终都要回到 actor loop。

---

## 22. 其他 Actor 文件

### 22.1 bounded-mailbox.ts

`BoundedMailbox`：`packages/nexora/src/application/actor/bounded-mailbox.ts:19`

- offer：外部快速背压；
- put：内部可靠等待；
- take：单 consumer；
- close：graceful drain；
- abort：fault cleanup。

### 22.2 cancellation-scope.ts

`CancellationScope`：`packages/nexora/src/application/actor/cancellation-scope.ts:1`

父子取消传播和 listener 清理。

### 22.3 turn-task.ts

- TurnTaskContext：`packages/nexora/src/application/actor/turn-task.ts:8`
- TurnTaskOutcome：`packages/nexora/src/application/actor/turn-task.ts:19`
- TurnTaskRunner：`packages/nexora/src/application/actor/turn-task.ts:25`

### 22.4 thread-supervisor.ts

- ThreadSupervisor：`packages/nexora/src/application/actor/thread-supervisor.ts:38`
- 负责 load、capacity、unload、restart、stop、abort。

---

## 23. Ports 与 Adapter

### 23.1 Clock

`packages/nexora/src/ports/clock.ts:1`

### 23.2 IdSource

`packages/nexora/src/ports/id-source.ts:1`

### 23.3 ThreadJournal

`packages/nexora/src/ports/thread-journal.ts:6`

### 23.4 ProjectionStore

`packages/nexora/src/ports/projection-store.ts:11`

### 23.5 InMemoryThreadJournal

`packages/nexora/src/adapters/persistence/in-memory-thread-journal.ts:5`

### 23.6 InMemoryProjectionStore

`packages/nexora/src/adapters/persistence/in-memory-projection-store.ts:14`

---

## 24. Testkit

### 24.1 DeterministicIdSource

`packages/testkit/src/deterministic-id-source.ts:3`

相同 namespace + 起点，产生相同 ID 序列。

### 24.2 FakeClock

`packages/testkit/src/fake-clock.ts:11`

测试主动推进时间，不依赖真实墙钟。

### 24.3 Generic InMemoryJournal

`packages/testkit/src/in-memory-journal.ts:1`

用于测试 sequence 和引用隔离，不替代领域专用 Journal。

---

# 第三部分：如何判断阶段 1 真的完成

## 25. 退出条件

### 25.1 相同 Record 序列得到相同状态

通过固定历史、clone replay、增量/full replay 和 fast-check 验证。

### 25.2 运行时 Thread 状态变化都由 Actor 驱动

后台 task 不接触 reducer/journal，只能回投 mailbox。

领域测试直接调用 reducer只是测试纯函数，不是生产旁路。

### 25.3 非法历史被拒绝

覆盖：

- sequence gap/duplicate/rollback；
- 重复 Record/Turn/Step/Item ID；
- 非法 Turn transition；
- terminal 后继续写 Item；
- active Step 下非法 terminal；
- 错误 steer 消费顺序；
- recovery source 非 recoverable。

### 25.4 Domain 不依赖外部实现

Domain 不依赖 Provider、工具、TUI、SQLite 或日志。

### 25.5 最终验证

阶段 1 候选必须在只包含该阶段文件的干净工作树中通过：

- `pnpm typecheck`：验证生产代码和测试类型；
- `pnpm test`：执行干净构建和完整测试；
- `pnpm check`：执行类型检查、测试、阶段 0 技术验证和 npm pack 验证；
- `git diff --cached --check`：检查提交内容的空白错误。

验证结果应由提交记录和 CI 保存，本文不记录临时工作树、暂存区或评审会话状态。

---

## 26. 阶段 1 没有实现什么

### 26.1 没有模型和工具闭环

未实现：

- Provider port；
- OpenAI adapter；
- fake model；
- fake tool；
- ToolRegistry/ToolRouter；
- model → tool → model。

这些从阶段 2 开始。

### 26.2 没有正式 StepSnapshot 和 ContextManager

尚无：

- model/tool/config/context/policy revision 快照；
- Context 预算；
- compaction；
- provider opaque state。

### 26.3 没有运行时 EventHub

已有 Record → CoreEvent 纯投影，但没有：

- subscribe/unsubscribe；
- Actor commit 后自动发布；
- delta 合并；
- backpressure/resync。

### 26.4 没有生产持久化

没有：

- JSONL segment；
- manifest/checksum；
- fsync/barrier；
- 尾部恢复；
- lock/fencing 接入；
- SQLite projection worker。

### 26.5 没有真实 Approval 和副作用协议

状态名已经存在，但没有：

- approval records/broker；
- tool lifecycle；
- executionStarted/barrier；
- process tree；
- patch；
- uncertain side-effect reconciliation。

### 26.6 没有产品入口

CLI 仍只有 help/version，尚未连接：

- TUI；
- headless exec；
- JSONL；
- app-server；
- AgentClient。

### 26.7 内部 Completion 直接因果边未补全

内部 completion Command 有独立 command ID 并继承 correlation，但当前 causationId 为 null。未来需要给 completion signal/event 分配身份。

### 26.8 没有高层多 Record 事务

当前仍是：

```text
一条低层 Command → 一条 DurableRecord
```

---

## 27. 推荐阅读方式

不要一次读完整个 ThreadActor。

### 第一遍：只看故事

先读本文第 1～12 节，回答：

- Record 为什么存在？
- Actor 为什么存在？
- Steer 为什么要 durable？
- Interrupt 为什么不能立刻写 interrupted？
- Replay 为什么不能自动恢复旧 task？

### 第二遍：领域代码

1. `domain/model.ts`
2. `domain/records.ts`
3. `test/domain/reducer.test.ts`
4. `domain/reducer.ts`
5. `domain/invariants.ts`

### 第三遍：Actor

1. `application/actor/bounded-mailbox.ts`
2. `application/actor/thread-command.ts`
3. `application/actor/turn-task.ts`
4. `application/actor/thread-actor.ts`
5. `test/application/actor/thread-actor.test.ts`

### 第四遍：存储和 Supervisor

1. `ports/thread-journal.ts`
2. `adapters/persistence/in-memory-thread-journal.ts`
3. `ports/projection-store.ts`
4. `adapters/persistence/in-memory-projection-store.ts`
5. `application/actor/thread-supervisor.ts`

### 第五遍：ADR

1. `docs/adr/ADR-0002-thread-actor-and-lifecycle.md`
2. `docs/adr/ADR-0003-four-data-kinds.md`
3. `docs/adr/ADR-0004-identities-causation-and-sequences.md`
4. `docs/adr/ADR-0012-abort-controller-cancellation-tree.md`

---

# 最后用一句话总结

阶段 1 没有让 Nexora 学会修登录 Bug。

阶段 1 让 Nexora 在未来真正开始修 Bug 时，能够可靠地回答：

> 现在是哪一个任务、进行到哪一步、哪些事实已经确认、哪些输入还没消费、取消是否真的生效、崩溃后应该恢复什么，以及谁有权写下一条状态。
