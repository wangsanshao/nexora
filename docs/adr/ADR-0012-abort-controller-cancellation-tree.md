# ADR-0012：AbortController 取消树与受监督 Turn 任务

## 状态

Accepted

## 背景

Thread actor 必须在模型、工具或审批任务运行期间继续处理命令，并能区分用户 interrupt、graceful shutdown 和不可恢复的 actor fault。后台任务不能直接修改 reducer 或 journal，其 terminal outcome 必须重新进入 actor mailbox 定序。

## 决策

### 取消作用域形成父子树

每个作用域拥有独立 `AbortController`。父作用域取消向所有后代传播相同 reason；子作用域取消不影响父级和 sibling。任务结束后必须 dispose 与父 signal 的监听关系。

当前基础层次为：

```text
Thread actor operation scope
└── active Turn task scope
```

后续 Provider、approval、tool、MCP 和 retry scope 必须创建为 Turn scope 的子级。

### interrupt 与 actor abort 分离

- `interruptTurn` 只取消指定 active Turn task，不取消 Thread actor。
- `abort` 表示强制终止或内部 fault，会取消 actor operation scope、拒绝 mailbox 中未处理工作并进入 sticky `faulted`。
- `stop` 表示 graceful shutdown：停止接受新工作，取消 active Turn，等待 terminal completion 经 mailbox 提交后再关闭 mailbox。

### Turn terminal outcome

`interrupted` 和 `recoverable` 是两个互斥终态：

- `interrupted`：任务已确认停止，可安全开始普通新 Turn。
- `recoverable`：任务结果存在不确定性，不得自动重试；显式创建 recovery Turn 时，必须通过 `recoveredFromTurnId` 引用该 recoverable Turn。

阶段 1 reducer 负责验证显式 recovery 引用，但尚未禁止 recoverable Turn 之后创建普通新 Turn。产品层应优先要求用户显式选择恢复或开始独立任务；如果未来需要强制 recovery-only 流程，应通过高层命令或新增领域不变量实现。

若 Turn 终止时仍有 active SamplingStep，同一 terminal DurableRecord 会把该 Step 标记为 `interrupted`，避免 terminal Turn 残留 active Step。

### 后台任务回投

受监督 Turn task 只能持有不可变上下文、`AbortSignal` 和 actor-owned 的 SamplingStep 操作，不能直接写 journal 或 reducer。`startSamplingStep` 在 actor mailbox 中原子捕获并消费当前 pending steer；`completeSamplingStep`/`failSamplingStep` 通过同一路径提交 Step 终态。任务完成、失败、确认取消或结果不确定后，通过 mailbox 的可等待 `put` 路径回投 Turn terminal outcome。外部提交继续使用非阻塞 `offer`；内部 Step/Turn completion 不得因 mailbox 暂满而丢失。

`put` 的等待 producer 数量也有硬上限。actor 每次只监督一个 Turn task，因此当前每个 actor 最多产生一个 terminal completion waiter。

### resume 不自动恢复工作

actor 从 journal 重新加载后进入 `idle`，即使 DurableRecord 中仍有 active Turn，也不声称存在 live task，更不会自动恢复模型、工具或其他副作用。调用方必须显式 interrupt orphaned Turn、启动新的受监督任务，或先标记 recoverable 再创建 recovery Turn。

### Command 与 record

基础 actor 保持一条低层 Command 对应一条 DurableRecord。后台 terminal outcome 使用独立 internal command ID 回投。已提交命令通过 journal identity lookup 幂等恢复；领域拒绝表示命令未被接受，不进入持久幂等集合。

## 后果

- actor loop 不会被长期 Turn task 阻塞。
- interrupt 只有在 terminal record 提交后才完成确认。
- graceful stop 可以等待受监督任务完成取消；强制 abort 仍可让 actor 侧 Promise 收敛。
- 忽略 AbortSignal 的底层 Promise 可能继续占用资源，但其结果不能再改变已 faulted actor；具体 adapter 仍必须主动遵守 signal。
- 当前只实现一个 Turn task 层级，Provider/tool 子作用域和真实进程终止属于后续阶段。

## 验证

1. 父取消传播到全部后代，子取消不影响父或 sibling。
2. 长期 Turn task 不阻塞 actor 处理其他 mailbox 消息。
3. interrupt 取消 Turn signal，但不使 actor faulted。
4. confirmed cancellation 持久化 `turn.interrupted`。
5. uncertain cancellation 持久化 `turn.recoverable`。
6. terminal completion 在 mailbox 满时等待而不丢失。
7. graceful stop 先取消 active Turn 并等待 terminal record，再进入 stopped。
8. force abort 会 settle 当前、排队及加载中的 actor 请求。
9. actor reload 不自动恢复 active Turn task。
10. 显式 recovery Turn 必须引用一个不同的 recoverable Turn；Stage 1 不把普通新 Turn 强制改写为 recovery Turn。

## 复审条件

出现以下情况时复审：

- 一个 Thread 需要并行运行多个 Turn task；
- Provider 或工具无法可靠响应 AbortSignal；
- terminal completion 需要跨进程投递；
- graceful shutdown 需要强制 deadline；
- uncertain side effect 的恢复协议需要比 `recoverable` 更细的状态；
- high-level command 需要原子产生多条 DurableRecord。
