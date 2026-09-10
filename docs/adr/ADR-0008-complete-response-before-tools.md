# ADR-0008：完整模型响应后才执行工具

## 状态

Proposed

## 实施状态

本提交已实现 `JsonValue`、`StepSnapshot`、`ModelRequest`、Provider-neutral event/error 与 scripted fake 的基础合同；当前只定义了 stream events、稳定 failure 分类和 scripted fixture。response collector/completion gate、OpenAI adapter、actor/model-tool loop、ToolRegistry/scheduler、canonical tool/opaque records、Snapshot DurableRecord/replay、hash producer/verification 与 machine-readable public DTO projector 均未实现；本 ADR 保持 Proposed，阶段 2 未完成。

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

Delta 不能创建 executable tool plan，也不能授权工具 handler。

### 可执行响应必须满足全部完成条件

只有同时满足以下条件时，collector 才返回 `CompletedModelResponse`：

1. response terminal 状态是成功的 `completed`；
2. 每个 function call 都已经收到 item-level done；
3. done item 的最终 arguments 可解析，并与已累计 delta 完成 reconciliation；
4. item ID、call ID、call index 和生命周期没有重复或冲突；
5. terminal 后没有任何额外事件；
6. stream 合法结束；
7. 所有 event、item、delta 和累计 response 均未超过硬上限。

成功 collector 的合同是只返回 `CompletedModelResponse`，不返回带 `completed` 布尔值的结果；failed、incomplete、unexpected EOF、abort 以及下列协议错误都抛出带稳定 `ModelProviderFailure` 的 `ModelProviderError`，统一 fail closed 且不执行工具：

- response completed 但 call item 未 done；
- duplicate item/call ID；
- done 后继续收到 delta；
- terminal 后继续收到事件；
- malformed arguments 或协议字段冲突。

当前提交只定义了这些 event/failure 类型及 scripted fixture；collector 和 completion gate 尚未实现。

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

阶段 2 接受本 ADR 前必须验证：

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
