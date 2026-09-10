# ADR-0033：Provider Reasoning Summary 与 Opaque State

## 状态

Proposed

## 实施状态

本提交已实现 `JsonValue`、`StepSnapshot`、`ModelRequest`、Provider-neutral event/error 与 scripted fake 的基础合同，包括 request/event 层的受限 opaque envelope。尚未实现 actor capture、Snapshot DurableRecord/replay、canonical hash producer/verification、collector、OpenAI adapter、ToolRegistry/scheduler、canonical tool/opaque ModelItem 与 replay、machine-readable public DTO projector 和 model-tool loop；本 ADR 保持 Proposed，阶段 2 未完成。

## 背景

Provider 可能返回两类容易混淆的数据：

1. Provider 明确允许向用户展示的 reasoning summary；
2. 仅供同一 Provider 续接工具回合使用的加密或不透明状态。

如果二者共用类型或通用序列化路径，opaque state 可能泄漏到 UI、public event、日志、诊断包或另一个 Provider；反过来，若完全丢弃 opaque state，工具回合续接又可能失效。

Nexora 不请求、保存或公开原始 chain-of-thought。

## 决策

### Reasoning Summary 是可展示 ModelItem

`reasoning_summary` 只保存 Provider 明确标记为可展示的摘要文本。它可以显式投影为 AgentItem/CoreEvent，但仍受内容大小、retention 和 public audience 规则约束。

### Opaque State 使用独立敏感 Envelope

当前 request/event 基础合同中的 `provider_opaque_state` 使用独立敏感 envelope，除 Nexora stable `itemId` 外明确包含：

- `providerItemId`；
- `provider`；
- `compatibilityKey`；
- `payloadVersion`；
- JSON-safe `payload`。

单项字节、item 数量和总字节都受 `ModelRequestLimits` 硬上限约束；`serializedBytes` 只在验证时计算，不作为 envelope 字段持久化。它不与 reasoning summary 共享字段，不允许通过字符串转换隐式展示。Canonical opaque `ModelItem`、DurableRecord 与 replay 尚未实现。

### Opaque State 只在兼容 Provider 续接中使用

ContextManager 仅在以下条件都满足时把 opaque state 发送给 Provider adapter：

- 当前 Provider ID 相同；
- compatibility key 匹配；
- item 属于当前 Thread 的选定 context window；
- 未超过单项、数量和总字节上限。

切换 Provider 或不兼容 model 时，未来的 canonical opaque item 继续保留到 Thread retention/delete，不能因一次 Provider 切换而删除或改写；actor 捕获 request-visible context 时排除该 item，因此 `StepSnapshot.context.itemIds` 和 `ModelRequest.input` 都不包含它，并产生不含 payload 的能力降级诊断。该 canonical capture/replay 路径当前尚未实现。

### Opaque State 是敏感 canonical 会话数据

允许它进入 canonical journal，以便同 Provider continuation，但必须：

- 跟随 Thread retention 和 delete；
- 不进入 AgentItem；
- 不进入 machine-readable public DTO/exec output；
- 不进入日志、telemetry、doctor 或诊断包；
- 不复制到跨 Provider ModelRequest；
- 不进入错误 message 或 snapshot debug dump；
- 在 state directory 权限/ACL 未确认前拒绝写入。

只有对应 Provider adapter 能按明确版本协议创建或读取 continuation payload。Nexora 管理的 API key、Authorization、cookie、password 和 OAuth token 必须在形成 opaque envelope 前排除。当前已知 credential field 拒绝只是 fail-closed guard，不是任意 secret scanner；未来若需 credential reference，必须使用不能承载 secret value 的专用类型。通用 canonical/log redactor 将 opaque payload 视为不可解释的受保护值：不得遍历、改写或把内容记录到诊断，否则可能破坏 continuation。

### Fixture 只能使用合成 Opaque State

默认测试使用短小、合成、无真实密钥或真实 response 内容的 fixture。Live smoke 不保存 raw response 为 fixture。

## 替代方案

### reasoning 与 opaque state 共用一个 reasoning item

未采用。展示边界无法通过类型系统和显式 projector 保证。

### 完全不保存 opaque state

未采用。会破坏 OpenAI 工具回合等同 Provider continuation 的能力。

### 保存完整 SDK response item

未采用。SDK 类型和未来字段会渗透 canonical schema，并可能包含未审计敏感数据。

### 默认将 opaque state 输出到内部 CoreEvent

未采用。内部事件也可能被多个受众消费，canonical storage 与 event audience 必须分离。

## 后果

- ContextManager 和 Provider adapter 需要显式兼容性判断。
- Journal 必须保护一类不可读但敏感的数据。
- Machine-readable public DTO projector 必须对该 variant 做穷尽拒绝/脱敏。
- Provider/model switch 可能降低续接质量，但不会泄漏不兼容状态。

## 验证

阶段 2 接受本 ADR 前必须验证：

1. reasoning summary 可投影，opaque state 不产生 AgentItem；
2. opaque state replay 后仍保持 provider/compatibility 绑定；
3. 相同兼容 Provider replay 后 payload 保持原样并可续接；不兼容 Provider request 中不包含 opaque payload，但 canonical item 仍存在；
4. machine-readable public DTO、exec output、日志和诊断 fixture 不包含 opaque payload；
5. Thread delete 同时删除 opaque state；
6. 单项、数量和总字节超限时 fail closed；
7. Snapshot 不包含 API key 或 Provider SDK client；
8. fixture 不包含真实 key、raw live response 或真实敏感内容；
9. OpenAI SDK 类型不进入 ModelItem/Record envelope。

## 复审条件

- Provider 改变 opaque continuation 语义；
- Opaque state 需要跨 Provider 转换；
- state 不能安全持久化；
- Context compaction 需要重写 opaque items；
- Provider 要求保存非 JSON-safe 二进制状态。
