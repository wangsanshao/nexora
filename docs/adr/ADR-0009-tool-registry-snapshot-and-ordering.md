# ADR-0009：Tool Registry 快照与确定性结果顺序

## 状态

Accepted

## 实施状态

当前已实现 `JsonValue`、`StepSnapshot`、actor 原子 capture 与 replay revalidation、canonical hash producer/verification、`ModelRequest`、Provider-neutral event/error、scripted fake、bounded response collector/completion gate、OpenAI fixture adapter、response normalizer、ToolRegistry/scheduler、collector 的 Actor/TurnTask/loop 接入、canonical tool/opaque records、machine-readable public draft DTO projector 和 fake-only model-tool loop；本 ADR 在阶段 2 验证范围内 Accepted。

## 背景

模型需要看到工具名称、描述和输入 Schema；运行时还需要 handler、风险、并发策略和 backend。若两者共用一个可变 registry，模型请求发出后刷新工具可能改变同一次 SamplingStep 的执行含义。

Parallel tool calls 还会以不同顺序完成。如果 canonical output 顺序依赖调度时机，同一模型响应在不同机器上可能生成不同 journal 和下一轮 prompt。

## 决策

### Registry 与模型可见 Spec 分离

`ToolDefinition` 保存运行时信息：

- name、description；
- `ToolInputContract`；
- exposure；
- concurrency；
- sideEffect、risk、timeout；
- handler/backend identity。

模型只接收 allowlisted、JSON-safe 的 visible specs：

- name、description；
- input JSON Schema；
- 不含 handler、credential、backend client、policy object。

ToolRouter 本身依赖抽象 `ToolInputContract`，不直接依赖 `ZodType`。阶段 2 内置工具通过 Zod adapter 实现；未来 MCP Schema 通过 Ajv adapter 接入同一 contract。

### 每个 SamplingStep 使用不可变 ToolRouter Snapshot

持久化 `StepSnapshot.tools` 的基础 shape 已固定为：

- `catalogRevision`；
- `visibleSpecsHash`；
- 按稳定规则排序的 `entries`（resolved tool refs）；
- 本 Step 实际发送给模型的 bounded `visibleSpecs`。

Runtime ToolRouter snapshot 另持有 handler，不进入 StepSnapshot。Registry refresh 只影响未来 Step；已经发出的模型请求必须使用捕获时的 runtime snapshot 解释 tool calls。Parser 会验证结构、预算、entries/specs 名称与顺序等不变量，并用 canonical hash 验证 `visibleSpecsHash` 与内容匹配；ToolRegistry/handler snapshot 已实现。

### 每个 Tool Call 必须有唯一 Terminal Output

在 writer 健康且工具批次成功收敛的情况下，一个 accepted call 最终恰好产生一个 terminal output。状态包括：

```text
ok
error
denied
cancelled
unknown_tool
uncertain
```

Collector 会对 tool arguments 做 JSON 语法校验；malformed JSON 在形成 accepted call 前直接 fail closed，不进入 normalizer 或 ToolRouter，也不产生伪造的 matching tool output。阶段 2 中，只有已通过 collector、arguments 为合法 JSON 的 accepted call 才进入 ToolRouter；其中：

- unknown tool；
- JSON 合法但 schema validation failure；
- handler throw；
- cancellation；

都必须产生与原 call ID 配对的 terminal output，不能留下孤立 call。

合法 JSON 但 schema invalid 的 arguments 使用 `error` status 加稳定结构化 error code，阶段 2 不增加额外 wire status。

Terminal output 合同按合法 durable prefix 表述：任意 accepted call 在任意合法前缀中至多一个 terminal output；writer 健康且批次成功收敛时恰好一个。Writer/process-flush 失败是例外：actor 必须进入 sticky fault，工具批次不算结束，不得执行尚未开始的 handler，也不得进入下一次 sampling。此时 journal 可能暂时存在没有 terminal output 的 call；只能由后续安全恢复流程检查并补写 `uncertain` 或相应终态，不能在失效 writer 上伪造“恰好一个 output”。阶段 2 process-flush 只验证进程内有序 acknowledgment，不是 production durability。

### 并发执行，按 Call Index Canonical Commit

Collector 完成严格解析、合法 JSON 与 completion gate 后只返回 noncanonical `CompletedModelResponse`。后续 response normalizer 按完整响应中的已校验 `outputIndex` 顺序筛选 tool calls，然后才由 Nexora 分配稠密、从 0 开始的 canonical `callIndex`。OpenAI adapter 负责把 raw `output_index` 映射为 neutral `outputIndex`；collector 校验其唯一性和生命周期一致性。`callIndex` 绝不能由 adapter 或 collector 提前分配，也不能按首个 delta/item 到达顺序分配。Provider-specific output index 可另存为映射元数据。

`callIndex` 进入 canonical tool-call fact；terminal output 通过稳定 ToolCallId 引用 call，并可冗余保存 index 用于校验。

调度规则：

- `parallel-safe` 的连续调用组成可并发批次；`exclusive` 调用独占一个批次并形成前后屏障；
- 每批先按 call index 提交该批全部 `executionStarted` 并等待 acknowledgment；
- acknowledgment 成功后执行本批；
- 本批收敛后按 call index 提交 terminal outputs 并等待 acknowledgment；
- 只有本批 output acknowledgment 成功后才进入下一批；
- 一旦观察到 cancellation，不得启动任何新 handler；已启动工作按 cancellation outcome 收敛；
- handler 的真实完成顺序只用于非 canonical telemetry；
- 下一轮 ModelRequest 同样按 call index 加入 tool outputs。

因此 canonical record 和 prompt 不依赖 Promise 调度顺序。该 scheduler 已在阶段 2 fake-only 工具范围内实现。

### 阶段 2 只注册无真实副作用工具

模型可见工具仅包括内存 VFS 上的 `read_file` 和明确的无副作用 fake tool。不得注册 Node filesystem、shell、Execa、network 或外部系统工具。

## 替代方案

### 将 handler 直接放进 StepSnapshot

未采用。Handler 不可序列化，会让 domain 依赖 runtime 实现。

### 按真实完成顺序写 terminal output

未采用。会使 journal、replay 和下一轮 prompt 依赖调度时机。

### Unknown/invalid call 直接抛错终止 Turn

未采用。模型 transcript 会留下没有匹配 output 的 call，破坏续接协议。

### 内置和 MCP 工具都强制转成 Zod

未采用。外部 JSON Schema 转换可能丢失语义；Router 应依赖通用 contract。

## 后果

- Registry 需要维护 revision 和稳定 spec hash。
- Runtime snapshot 与可持久化 StepSnapshot 是配对但不同的对象。
- Parallel batch 必须缓冲已完成结果，等待前序 call 后再 canonical commit。
- 每个 call/output 配对会增加 reducer 和 invariant 复杂度。
- 阶段 2 能验证工具架构，但不证明真实 filesystem/process 工具安全。

## 验证

阶段 2 接受本 ADR 前必须验证：

1. registry refresh 不改变旧 snapshot 的 spec 或 handler；
2. model-visible spec 不含 handler、credential 或 backend object；
3. 相同 spec 集合生成稳定 revision/hash，不依赖注册顺序；
4. malformed tool JSON 由 collector fail closed 且不形成 accepted call；unknown tool、合法 JSON 的 schema failure、handler throw 和 cancellation 各产生唯一 matching output；
5. duplicate output、output without call 和 duplicate call ID 被 reducer/invariant 拒绝；
6. parallel handlers 反序完成时，journal 和下一轮 request 仍按 call index；
7. exclusive call 与其他 handler 不重叠；
8. Snapshot 捕获后 registry refresh 只影响下一 SamplingStep；
9. 阶段 2 bootstrap 不存在真实文件、进程或网络 tool adapter；
10. 每个 accepted call 在任意合法 replay 前缀中至多一个 terminal output，并在 writer 健康且工具批次成功收敛时恰好一个；
11. tool-call facts 或 executionStarted acknowledgment 失败时无 handler 启动；terminal output acknowledgment 失败时不撤销已完成 handler，但停止启动未开始的 handler、无下一次 sampling、actor sticky fault，缺失 output 留给后续恢复处理；
12. interleaved delta 的到达顺序不改变 normalized callIndex、journal 或下一轮 request。

## 复审条件

- 引入 streaming tool output；
- Tool call 需要动态 discovery/deferred exposure；
- MCP Schema 无法实现当前 ToolInputContract；
- 真实副作用要求 completion-order audit 成为 canonical 数据；
- 同一响应需要跨多个远程执行 backend 调度。
