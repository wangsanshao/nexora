# ADR-0008：完整模型响应后才执行工具

## 状态

Accepted

## 实施状态

当前已实现 `JsonValue`、`StepSnapshot`、actor 原子 capture 与 replay revalidation、canonical hash producer/verification、`ModelRequest`、Provider-neutral event/error、scripted fake、bounded response collector/completion gate、OpenAI fixture adapter、response normalizer、collector 的 Actor/TurnTask fake-only model-tool loop 接入、模型事实持久化、ToolRegistry/scheduler、fake tool execution、canonical tool/opaque records 和 machine-readable public draft DTO projector；本 ADR 在阶段 2 验证范围内 Accepted。

## 背景

本 ADR 细化已 Accepted 的 [ADR-0006](./ADR-0006-openai-first-provider-port.md) 所确定的 OpenAI-first Provider Port 与“完整 response 后形成可执行 tool calls”边界，而不改变 ADR-0006 的状态。

Responses 流会分段返回文本、reasoning summary、function call item 和 arguments delta。流可能中途断开、被取消、返回 failed/incomplete/error，或者在某个 function call 尚未完成时就出现 response terminal event。

如果在 arguments delta 尚未完整、response 尚未确认完成时执行工具，重连、retry 或协议错误可能导致错误参数、重复执行或无法配对的 tool output。阶段 2 虽然只执行无真实副作用的 fake tool，也必须固定后续阶段沿用的安全门槛。

## 决策

### Provider adapter 只产生 Provider-neutral 事件

OpenAI SDK event 只能存在于 `adapters/model/openai`。Adapter 将其映射为 Provider-neutral `ModelStreamEvent`；Agent loop、domain、records 和 ToolRouter 不依赖 SDK 类型。

### Delta 永远不可执行

text、reasoning 和 function arguments delta 只能用于：

- 有界 pending accumulation；
- 有界 ephemeral display event；
- 协议一致性校验。

Delta 不能创建 executable tool plan，也不能授权工具 handler。Collector 只有在 event 完成严格解析、ownership copy、字节预算、capability 和状态机校验后才按顺序 `await onDelta`；父级取消可以打断阻塞 callback。Callback 自身失败时，collector abort Provider 子 scope，发起一次 best-effort `iterator.return()` 但不等待不合作的 cleanup，并原样抛出 callback error。Text/reasoning 的 delta-only item 可在 `response.completed` 时收口，tool call 则必须显式收到 `tool_call.done`。

### Collector 成功必须满足全部完成条件

只有同时满足以下条件时，collector 才返回 noncanonical `CompletedModelResponse`：

1. response terminal 状态是成功的 `completed`；
2. 每个 function call 都已经收到 `tool_call.done`；
3. done item 的最终 arguments 可解析，并与已累计 delta 完成 reconciliation；
4. item ID、call ID、`outputIndex` 和生命周期没有重复或冲突；
5. terminal 后没有任何额外事件；
6. stream 合法结束；
7. 所有 event、item、delta 和累计 response 均未超过硬上限。

`response.started` 必须唯一且先于普通输出事件；唯一例外是尚无 response ID 时可直接收到 `response.failed(responseId: null)`，此时保留已解析的稳定 Provider failure。后续 response ID 必须与 started response ID 一致；started 与 failure 同时提供非空 request ID 时也必须一致。Neutral event 使用 exact-key 封闭解析，unknown variant fail closed。Usage 可以缺失；缺失时成功结果的 `usage` 为 `null`，出现时只能出现一次且 token 总数必须一致。成功只发生在 `response.completed`、所有 tool call 已收到 `tool_call.done` 且 stream 合法 EOF 之后；text/reasoning item 可以仅靠 delta 在该成功边界收口，tool call 不可以。成功 terminal 后 collector 仍继续读取并要求合法 EOF，因此会拒绝 terminal 后 event。

硬上限由 `ModelRequestLimits` 显式给出：`maxEvents` 统计所有已经 materialize 的 Provider-neutral events；`maxEventBytes` 限制单个 neutral event 的 JSON UTF-8 字节，该精确计数使用可按上限提前终止的 walker，不构造完整 event JSON 字符串或同等大小 byte array；`maxResponseBytes` 累计所有 neutral event JSON 的 UTF-8 传输字节，因此同一内容的 delta 与 done 都计入。另按语义内容累计 text/reasoning/tool：匹配的 text/reasoning done 不重复计算已经累计的 delta 内容，tool arguments 的 done 也不重复计算已对账的 delta 内容；同时限制 tool-call 数量与每个 call 的 arguments 字节。Opaque 同时按完整 neutral event envelope 施加单项、数量和累计预算，并用 `outputJson` 限制 payload 的深度、数组项、对象字段、字符串 UTF-8 字节、节点和总序列化字节。Collector 的这些限制只作用于 application 已经 materialize 的 neutral events；未来 OpenAI adapter 仍必须在分配或 materialize 原始 frame/raw event 前施加独立硬上限，不能把 collector 当作 raw transport 的内存保护。

成功 collector 的合同是只返回 owned、deep-frozen、noncanonical 的 `CompletedModelResponse`，不返回带 `completed` 布尔值的结果，也不授权工具执行；failed、incomplete、unexpected EOF、abort 以及下列协议错误都抛出带稳定 `ModelProviderFailure` 的 `ModelProviderError`，统一 fail closed 且不执行工具：

- response completed 但 call item 未 done；
- duplicate item/call ID；
- done 后继续收到 delta；
- terminal 后继续收到事件；
- malformed arguments 或协议字段冲突。

上述 bounded collector/completion gate 已实现并由 contract 测试覆盖；response 到 canonical facts/executable plan 的转换、Actor/TurnTask fake-only model-tool loop 集成、持久化提交及 fake tool-handler gate 也已实现。父级 abort 或 collector 失败会 abort Provider 子 scope，并发起一次 best-effort `iterator.return()`；collector 不等待不合作的 cleanup 阻塞主错误，cleanup 失败也不得覆盖主错误。该 best-effort cleanup 只对符合 `ModelProvider` port 契约的可信实现作保证：Provider 注册在 `signal` 上的 abort listener 必须 no-throw，并在 abort 后执行有界 cooperative teardown；Node `EventTarget` 对 listener 异常的异步上抛无法由 collector 的局部 `try/catch` 隔离。每个 adapter 的 contract tests 必须覆盖这两项约束；这里不声称 collector 能防御任意恶意 Provider，也不声称已经确认 Provider、transport 或 iterator 资源释放。

### 工具执行前必须先提交模型事实

完整 response 规范化后，Agent loop 必须依次：

```text
assistant/reasoning/opaque/tool-call facts 写入
→ 阶段 2 process-flush acknowledgment
→ tool.executionStarted 写入
→ 阶段 2 process-flush acknowledgment
→ 执行无副作用 fake tool
```

阶段 2 的 process flush 仅确认 writer 队列中的先前 append 已按顺序完成并对同一进程的后续读取可见；它不要求也不承诺 `fsync`/`datasync`、目录同步、process-crash recovery 或 power-loss durability。它不等同 ADR-0031 的 production durability barrier，也不能授权任何真实文件、进程或网络副作用。

### 阶段 2 默认不做不透明 Provider retry

OpenAI SDK 自动 retry 默认关闭。Provider 请求一旦产生任何 delta/item，Agent loop 不整体重试该 SamplingStep。完整 retry budget、cached token、image 和 service-tier 策略留阶段 6。

## 替代方案

### 收到完整 arguments 就立即执行

未采用。其他 item 或整个 response 仍可能失败，无法保证请求的最终含义。

### 依赖 SDK 自动 retry

未采用。SDK 无法理解 Nexora 是否已持久化 item 或开始工具执行，可能造成重复事实或副作用。

### 阶段 2 不记录 executionStarted

未采用。即使 fake tool 无副作用，也需要验证 call/start/output 的记录模型和未来恢复不变量。

## 后果

- 工具启动延迟到完整 response 后，牺牲少量延迟换取明确边界。
- Collector 必须维护严格的流状态机和有界 accumulation；成功路径只产生 `CompletedModelResponse`。
- failed/incomplete/EOF/abort 与协议错误必须抛出带稳定 failure 分类的错误。
- 阶段 2 fake tool loop 可以证明顺序，但不能声称具备真实副作用 durability。

## 验证

Collector 层已经覆盖严格解析、状态机、reconciliation、所有响应预算边界、稳定失败、取消与 cleanup。阶段 2 已将这些保证接入 actor/model-tool loop，并验证 handler 与持久化顺序：

1. 单 text response 可以完成 Turn；
2. 单个和 parallel function calls 只有在所有 item done 且 response completed 后可执行；
3. partial arguments EOF 时 handler 调用次数为 0；
4. response completed 但 item 未 done 时 handler 调用次数为 0；
5. failed/incomplete/error/abort 时 handler 调用次数为 0；
6. duplicate item、done 后 delta、terminal 后 event 均失败；
7. tool-call facts 和 executionStarted 的 flush 早于 handler 调用；
8. tool-call facts 或 executionStarted acknowledgment 失败时 handler 调用次数为 0；terminal output acknowledgment 失败时已经完成的 handler 不可撤销，但不得启动尚未开始的 handler、不得进入下一次 sampling，actor 进入 sticky fault，缺失 output 留给后续恢复流程；
9. OpenAI SDK 类型和错误对象不离开 adapter；
10. 默认测试只使用 loopback fake SSE，无公网和计费。

## 复审条件

- Provider 新增允许安全提前执行的事务协议；
- WebSocket 或其他 transport 改变 terminal 语义；
- 阶段 3 启用真实副作用；
- 引入显式 Provider retry budget；
- function call 生命周期发生 breaking change。
