# ADR-0002：Thread Actor 与生命周期层次

## 状态

Accepted

Accepted 表示领域边界和生命周期不变量已经确定。纯领域 reducer、基础 Thread actor、有界 mailbox、串行提交、已提交命令幂等、supervisor 与后台任务回投已经落地。

## 背景

Nexora 需要让一个长期 Thread 承载多次用户交互，并在每次交互中进行一次或多次模型采样。领域状态必须能够只依赖持久记录确定性恢复，而模型调用、工具执行、进程取消和事件推送又具有独立的运行时生命周期。

如果把 Thread 的持久业务状态和 actor 进程状态放在同一个枚举中，会产生以下问题：

- actor 暂未加载或进程重启会被误记为 Thread 已停止；
- runtime fault 可能污染可重放的领域事实；
- 归档 Thread 与未运行 actor 无法区分；
- reducer 被迫依赖 mailbox、Promise、时钟或其他运行时设施；
- Thread、Turn 和一次模型请求的边界混淆，难以表达中断、恢复和多轮工具调用。

阶段 1 先固定可确定性重放的领域内核，并在不改变 reducer 规则的前提下实现并发定序和基础运行时调度。

## 决策

### 生命周期分为持久状态与运行时状态

Thread 的持久状态只有：

- `active`：允许继续接收新的领域活动；
- `archived`：已归档，不允许启动新的 Turn，但历史仍可读取和重放。

actor runtime 的状态独立建模为：

- `loading`：正在读取并重放 DurableRecord；
- `idle`：已加载，当前没有运行中的 Turn；
- `running`：正在监督一个 active Turn；
- `stopped`：actor 已停止，不再处理命令；
- `faulted`：actor 因运行时故障退出，需要显式处置或重新加载。

两组状态不互相映射，也不得共用同一字段或枚举。一个持久状态为 `active` 的 Thread，其 actor 可以是 `loading`、`idle`、`running`、`stopped` 或 `faulted`；停止或故障 actor 不会自动归档 Thread。`archived` 是持久领域决定，不是 runtime shutdown 的别名。

runtime 状态不由领域 reducer 持久化为 Thread 状态。actor 重新创建时从 `loading` 开始，完成 DurableRecord 重放后，根据恢复出的领域状态进入可用的运行时状态；不得仅因上一次进程处于 `running` 或 `faulted` 就自动继续未确认的副作用。

### Thread、Turn 与 Sampling Step 分层

- **Thread** 是长期会话和持久事实的聚合边界。
- **Turn** 表示一次完整用户意图；同一 Thread 同时至多有一个 active Turn。
- **Sampling Step** 表示 Turn 内的一次模型请求及其结果处理阶段；一个 Turn 可以包含多个 Sampling Step。

Turn 或 Sampling Step 的完成不会自动归档 Thread。Sampling Step 的运行时失败也不得直接改写 Thread 的持久生命周期，必须通过明确的 DurableRecord 表达对应领域结果。

### 纯领域 reducer 保持独立

领域状态转换必须满足：

- reducer 是纯函数，只消费按顺序提供的 `DurableRecord`；
- 相同初始状态和相同 DurableRecord 序列必须得到完全相同的结果；
- reducer 不读取时钟、不生成 ID、不执行 I/O，也不依赖 Provider、工具、数据库、CLI、TUI 或日志实现；
- reducer 检查 Thread、Turn、Sampling Step 的合法转换，以及同一 Thread 至多一个 active Turn 等不变量；
- runtime 状态、mailbox 内容和未提交的异步结果不进入领域状态重放输入。

### 基础 Thread actor

每个已加载 Thread 使用单 actor 串行拥有可变状态和提交权。阶段 1 已实现：

- bounded mailbox、显式背压、graceful close 和 fault abort；
- `loading`、`idle`、`running`、`stopped`、`faulted` runtime 状态；
- 一条低层 Command 显式转换为一条 DurableRecord；
- journal identity lookup 支持已提交命令在缓存淘汰和 actor 重建后的幂等恢复；
- journal append 未确认时进入 sticky fault，重新创建 actor 后以 journal 为准恢复；
- actor 始终调用同一个纯 reducer，不建立第二套领域状态转换规则。

当前已实现 durable steer 入队及 SamplingStep 边界原子消费；仍不实现 approval response、Provider 和工具编排。领域拒绝表示命令未被接受，不写 DurableRecord，也不进入已提交命令幂等缓存。

## 替代方案

### 阶段 1 同时实现完整 Agent 运行时

未采用。阶段 1 先固定 reducer 输入、状态层次和不变量，再在稳定内核上实现基础 actor、幂等、mailbox 和任务监督；Provider、工具、审批与生产持久化留给后续阶段，以便把领域错误与外部副作用错误分开。

### 将持久状态和 runtime 状态合并

例如使用 `active | archived | loading | idle | running | stopped | faulted` 作为一个 Thread 状态。未采用，因为进程状态会污染持久业务事实，重启、归档和故障语义无法独立演进。

### 一个 Turn 或 Sampling Step 一个 actor

未采用。Thread 才是串行提交和 record sequence 的聚合边界；拆成多个 actor 会引入额外协调，并削弱“同一 Thread 至多一个 active Turn”的单写者约束。

### reducer 直接消费 Command 或 CoreEvent

未采用。Command 可能被拒绝或尚未持久化，CoreEvent 还包含 ephemeral delta；二者都不能作为确定性恢复的事实输入。

## 后果

### 正面影响

- 领域恢复不依赖 actor 是否曾经运行或如何退出。
- Thread 归档与进程停止、故障具有清晰且可独立测试的语义。
- Thread、Turn、Sampling Step 的职责和生命周期边界明确。
- actor 专注于串行性、背压和已提交命令幂等，并复用已验证的 reducer。
- reducer 可以通过固定记录和属性测试进行完全确定性的 replay 验证。

### 代价

- 需要分别维护持久状态和 runtime 状态，并在 API 中避免混用。
- actor 加载完成后的 runtime 状态必须根据恢复结果显式决定。
- 基础 actor 已补齐 mailbox、串行提交、已提交命令幂等、supervision、异步回投、取消树和 shutdown/fault 测试。

## 验证

阶段 1 验证：

1. 同一 DurableRecord 序列重复 replay 得到完全相同的 Thread 聚合状态；
2. reducer 不接受 Command、CoreEvent 或 runtime state 作为输入；
3. 非法 Thread、Turn、Sampling Step 转换被拒绝；
4. 任意可接受记录前缀都满足同一 Thread 至多一个 active Turn；
5. `active`/`archived` 不与 `loading`/`idle`/`running`/`stopped`/`faulted` 共用类型或字段；
6. domain 模块不依赖 Provider、工具、持久化实现、CLI、TUI 和日志；
7. 随机合法 DurableRecord 序列 replay 通过确定性与不变量检查。

actor 测试覆盖串行性、已提交 command ID 的幂等结果、有界 mailbox 背压、停止与故障恢复、后台结果回投、supervisor、取消树，以及 interrupt/recoverable/recovery。

## 复审条件

满足以下任一条件时复审：

- 产品需要同一 Thread 并行运行多个 active Turn；
- Thread 不再是 journal、提交权或 record sequence 的聚合边界；
- 引入多进程或远程 actor，使单 actor 所有权模型无法成立；
- runtime 状态必须跨进程持久化才能满足明确的恢复协议；
- replay 无法只依赖 DurableRecord 重建领域状态；
- 后续 Agent loop、Provider 或工具实现证明当前生命周期分层无法表达必要的停止、故障或恢复语义。
