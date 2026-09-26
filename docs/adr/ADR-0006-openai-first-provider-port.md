# ADR-0006：OpenAI-first Provider Port

## 状态

Accepted

GitHub Actions run `33180866893` 已在 macOS、Linux、Windows × Node 22.13.1/24.20.0 通过 fake SSE 矩阵；真实 live smoke 不作为阶段 0 默认门槛。

## 背景

Nexora 首发需要完整支持 OpenAI Responses，同时保持核心领域模型不依赖某个 SDK。流式协议包含 text、reasoning summary、function arguments、usage、request ID、错误和 Provider opaque state；partial response 还直接影响副作用安全。

证据见 [OpenAI Responses Spike](../spikes/openai-responses.md)。

## 决策

- 首发实现 OpenAI Responses adapter，并允许 SDK 只存在于 adapter 边界。
- Core 只接触 Provider-neutral request/event/error/usage/opaque-state 类型。
- 首版只在每个 function call 收到 `response.output_item.done` 且整个响应收到 `response.completed` 后形成可执行 tool calls；delta 仅用于展示和 pending accumulation。
- Partial stream、abort、429、5xx 与协议错误必须分类；`response.completed/failed/incomplete/error` 是不可逆 terminal 边界，任何后续事件均 fail closed；retry policy 不得重复工具副作用。
- 可展示 reasoning summary 与敏感 Provider opaque state 分离。Opaque state 只用于同 Provider continuation，服从 ADR-0032 retention/delete，默认不进入公开协议、日志或诊断包。
- OpenAI adapter 对 unknown raw SDK event 按版本兼容策略计数并忽略，除非它破坏完成性或安全不变量；adapter 输出的 Provider-neutral `ModelStreamEvent` 是封闭协议，unknown variant 由 core collector fail closed。
- 默认测试全部使用 loopback fake SSE；live smoke 必须显式 opt-in、凭据与数据出站确认。

## 替代方案

### SDK 类型贯穿 Core

未采用。它会把领域状态机、持久化和公共协议绑定到 SDK release cadence，并扩大 breaking-change 面。

### Tool arguments 完整前提前执行

未采用。Partial stream、重连和 malformed delta 会造成错误或重复副作用。

### 默认 CI 调用真实 OpenAI

未采用。它引入凭据、数据出站、计费、限流和不确定性，不能作为普通回归路径。

### 立即实现多 Provider

未采用。第二 Provider 放在 1.x，用真实实现验证抽象；阶段 0 不为假想兼容性过度设计。

## 后果

- OpenAI 能力可以完整实现，核心仍保持受控边界；
- 需要维护脱敏 fake fixtures 和 SDK contract tests；
- SDK 升级必须复验事件、错误、request ID 和 opaque state；
- partial response 延迟工具执行，但换取明确的安全边界。

## 验证

接受前：

1. 六格矩阵通过 fake SSE；
2. text/reasoning/parallel tools/structured output/usage/request ID 通过；
3. partial stream，以及 response completed 但 tool item 未 done 的场景，都不返回可执行工具；
4. abort、流内 failed/incomplete/error、429、5xx 和 unknown event 通过；
5. fixture 无真实 key、raw live response 或敏感 opaque content 输出；
6. 默认测试无公网与计费。

阶段 2/6 继续覆盖完整 SDK event fixture、retry budget、image、cached tokens、service tier、真实 request ID 和受保护 live smoke。

## 复审条件

- SDK 停止支持最低 Node；
- Responses event 或 error contract 发生 breaking change；
- WebSocket 成为必要 transport；
- 第二 Provider 暴露当前 port 的错误假设；
- opaque state 或 reasoning 的隐私语义变化；
- retry 导致重复模型 item 或副作用风险。
