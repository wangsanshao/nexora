# ADR-0034：按受众分离 Event Projection

## 状态

Accepted

## 实施状态

当前已实现 `JsonValue`、`StepSnapshot`、actor 原子 capture 与 replay revalidation、canonical hash producer/verification、`ModelRequest`、Provider-neutral event/error、scripted fake、bounded response collector、OpenAI fixture adapter、ToolRegistry/scheduler、canonical tool/opaque records、machine-readable public draft DTO projector 和 fake-only model-tool loop；本 ADR 在阶段 2 验证范围内 Accepted。

阶段 5 追加 `model_item.phase`（`started` | `completed`）：一个 CoreEvent 现在可以投影零到多条 draft event（steer 输入相邻产生 started + completed），app-server 据此发出 `item/started` / `item/completed`，而 `jsonl/v1` 只取 `completed`，稳定流不重复。

## 背景

同一个领域事实会被不同受众消费：

- canonical journal 需要恢复所需完整事实；
- Thread 内部运行时需要 durable 生命周期和 ephemeral delta；
- 开发版 `nexora exec` 需要用户可读输出；
- 未来 public JSONL 需要稳定、版本化、默认脱敏 DTO；
- 日志、telemetry 和诊断包只需要最小元数据。

如果直接序列化 DurableRecord、ModelItem 或 internal CoreEvent 给所有受众，prompt、文件内容、工具参数/输出、credential 或 Provider opaque state 可能泄漏。反过来，若 canonical storage 只保存公开 DTO，又无法完整恢复。

## 决策

### 每个受众使用独立显式 Projector

数据流是单向且职责分离的：

```text
DurableRecord → reducer → ThreadState / AgentItem
DurableRecord → 独立 CoreEvent projector → internal CoreEvent
Runtime delta → internal CoreEvent
internal CoreEvent / ThreadState / AgentItem → 显式 audience projector → audience DTO
```

Reducer 不以 CoreEvent 作为输出；durable CoreEvent projector 与 reducer 分开消费已提交事实。CoreEvent 始终是 internal 类型，每个 machine-readable surface 都得到自己的 DTO。

禁止：

- 直接把 DurableRecord 作为 machine-readable public DTO；
- 直接 `JSON.stringify()` internal CoreEvent 输出到 stdout；
- 把 public DTO 用作 crash recovery input；
- 使用通用反射式 serializer 自动复制新增字段。

每个 projector 使用穷尽 switch 和字段 allowlist。

### 阶段 2 只定义 Machine-readable Public Draft

阶段 2 的 machine-readable public DTO 使用显式 draft version，不占用未来稳定 `jsonl/v1` 命名空间，也不承诺长期兼容。它与 internal CoreEvent、local plain exec 都是独立类型。稳定 public JSONL 属阶段 5。

### Audience 默认内容规则

#### Canonical storage

保存恢复所需内容，包括受保护的 transcript 和兼容 Provider opaque state，但不保存 managed credentials。

#### Internal CoreEvent

可包含 durable 状态、对象 ID、受控产品文本和有界 ephemeral delta。它仍不是 public DTO，也不能包含 Provider opaque payload。

#### Local Plain Exec

本地前台用户显式运行的 plain exec 可以把最终 assistant message 和明确用户可见 reasoning summary 写到 stdout，因为这就是用户请求的直接结果。该内容仍属于敏感会话数据：不得自动复制到日志、telemetry、诊断包或 machine-readable public draft，也不得被 shell/错误通道重复打印。

#### Machine-readable Exec/Public Draft

默认允许：

- Thread/Turn/Step/item ID；
- 生命周期、工具名、terminal status；
- usage/request ID 等非敏感元数据；
- 已明确标记为可公开的诊断和安全摘要。

默认排除：

- assistant/reasoning 完整正文；
- system/developer/user prompt；
- 文件正文、完整 tool arguments/output；
- credential、Authorization、cookie、password、token；
- Provider opaque state；
- internal policy、handler/backend identity；
- raw SDK event/response。

未来若 machine-readable surface 允许包含完整会话内容，必须使用独立显式 flag、逐次用户确认和机器可读 sensitive-content 标记；阶段 2 默认不启用该路径。

#### Logs/Telemetry/Diagnostics

默认只保存 ID、类型、状态、大小、时长、错误 code 和 redacted metadata，不保存 prompt、正文、工具参数/输出或 opaque state。

### Ephemeral Delta 可以降级，但 Terminal 内容必须可恢复

Delta 队列必须有硬上限。慢消费者场景下允许：

- 合并相邻 delta；
- 丢弃可由 terminal item 重建的 delta；
- 产生 resync-required 诊断。

Durable/terminal event 不得静默丢弃。队列拥塞时必须显式使订阅 fault、断开连接并要求 resync，或通过等价的可观测失败传播；不能承诺慢消费者、连接断开或进程崩溃下绝对无损。最终 assistant/reasoning/tool status 必须来自已提交事实或安全投影，而不是依赖收到每个 delta。

### Projector 不改变 Canonical 数据

脱敏和 audience filtering 只影响输出副本，不回写 journal，不修改 ModelItem，也不影响 Provider continuation。

## 替代方案

### 一个 CoreEvent DTO 服务全部受众

未采用。不同受众的隐私、稳定性和粒度要求不同。

### 直接输出 DurableRecord

未采用。会暴露内部 schema、敏感恢复内容和未来迁移细节。

### 在日志层统一字符串 redaction

未采用。自由文本 redaction 只能 best effort，首要防线必须是类型和 projector allowlist。

### 阶段 2 直接冻结 public JSONL v1

未采用。Agent loop、工具和错误模型仍在快速演进，稳定协议属于阶段 5/8。

## 后果

- 同一事实需要维护多个 DTO/projector，存在字段重复。
- 新增敏感字段默认不会进入其他受众，必须显式评审。
- Exec 与未来 TUI 可以复用相同 audience policy，但不必复用 wire DTO。
- Golden fixture 和敏感字段负向测试成为协议变更门槛。

## 验证

阶段 2 接受本 ADR 前必须验证：

1. 每种新增 DurableRecord 都有明确 internal projection 或显式不投影决定；
2. Provider opaque state 在 internal CoreEvent、machine-readable public DTO 和 log projector 中均不可见；
3. credential fixture 不出现在 machine-readable public DTO、stderr、日志或诊断内容；local plain stdout 只包含用户直接请求的最终结果，测试 fixture 不含 credential；
4. tool arguments/output 默认只显示安全摘要；
5. ModelItem 私有文本不会因通用对象展开进入 machine-readable public DTO；
6. delta 丢弃/合并不改变 journal replay 和 terminal state；
7. terminal/durable event 在拥塞时不会静默丢失，而是触发可观察的 fault/断开/resync；
8. public draft 带独立版本标记，不使用稳定 v1 命名空间；
9. public DTO 不能赋给 DurableRecord/replay input；
10. projector 结果是 detached snapshot，修改输出不影响 canonical state。

## 复审条件

- Public JSONL v1 开始冻结；
- TUI、app-server 或远程 client 需要不同内容合同；
- 用户选择导出完整会话内容；
- Tool output artifact 化改变摘要策略；
- 新 Provider 带来新的敏感状态类型。
