# ADR-0014：Public JSONL v1 与 Internal Journal 分离

## 状态

Accepted

`jsonl/v1` DTO/encoder、`InProcessTransport` 与 `nexora exec --jsonl` 已接入；golden fixture、allowlist、backpressure fault 与 CLI 流式输出均已测试，六格 CI 通过（run `41023837759`）。

## 背景

阶段 2 的 machine-readable 输出是显式 draft（`nexora.public.draft` v0），只用于开发版预览，不承诺兼容。阶段 5 需要一条可长期消费的 headless 通道：外部脚本、CI 和后续 app-server 都要能稳定解析事件流，同时不能把 journal record、CoreEvent 或任何未脱敏内容直接写进 stdout。

同时，如果每个 surface 直接从 `AgentClient.onEvent` 取事件，会出现三种不一致的缓冲、顺序和过载语义：TUI 可能丢帧，headless 可能截断，app-server 可能乱序。需要一个共享的传输边界，把"事件来自 durable commit""顺序不可变""过载必须显式失败"固定下来。

## 决策

### 独立版本空间

- 稳定候选协议标识是 `protocol: "nexora.jsonl"` + `v: 1`，与 draft 的 `nexora.public.draft` / `version: 0` 完全独立，不共享版本号，也不承诺跨版本兼容。
- `seq` 是**输出流的行号**，从 1 开始严格连续，由写出行的一方分配；transport 自身的 sequence 只用于进程内消费，不泄漏到 v1。
- 流以一行 `type: "result"` 结束。它承载 turn 的终态与 exit code 映射，不是 transport 事件；没有 `result` 行即表示流被截断。

### Allowlist DTO

`jsonl/v1` 只允许：

- `type`、`seq`、`protocol`、`v`；
- Thread/Turn/Step/Item/Call ID、`callIndex`、工具名；
- turn/item/tool status；
- 已计算的 `argumentsHash`、`outputHash`、`textHash`。

不写入：prompt 与 assistant 正文、reasoning 正文、tool arguments、tool output、provider opaque state、credential、文件内容。投影是穷尽 switch + 字段 allowlist，未知内部形态直接丢弃，不做字段透传。

### 事件来源固定为 durable commit

`jsonl/v1` 只能由 `PublicDraftEvent` 派生，而后者只由已提交的 `DurableRecord` 投影得到。禁止从 reducer 内存状态、ephemeral delta 或 journal record 直接生成 v1 行。

### InProcessTransport 边界

- 一个 transport 包一个 `AgentClient`，支持**单消费者**的异步事件流；第二个 `events()` 调用立即报错。
- durable 事件进入有界缓冲（默认 256）。消费者落后超过上限时，缓冲停止接收，流在已交付事件之后给出一个 `type: "fault"`（`code: "backpressure_overflow"`、`resyncRequired: true`）并结束；surface 必须从存储重同步，而不是假设流完整。
- 关闭顺序由 transport 固定：退订 → 结束流 → `AgentClient.close()`（actor → journal lock → projection）。
- 首版不做 delta 合并或重传：v1 事件全部是 durable 语义，没有可丢弃的 ephemeral delta。

### CLI 行为

`nexora exec --jsonl <prompt>` 输出 `jsonl/v1` 行，最后一行是 `result`；不加该 flag 时，stdout 仍是既有的 draft turn 摘要。两者的 stdout 都只有协议行，诊断和错误只走 stderr，退出码语义不变。发生 fault 时退出码为 1，stderr 明确要求 resync。

## 替代方案

### 直接把 draft v0 提升为稳定协议

未采用。draft 的字段形状是为预览设计的（`type` 混用、agent/model item 不分、无 seq），一旦承诺兼容就难以收紧；独立版本空间允许 v1 现在就做正确的分类。

### 直接序列化 CoreEvent 或 journal record

未采用。二者包含 prompt、tool output、opaque state 等恢复所需内容，违反 ADR-0032/0034 的默认脱敏规则。

### 无界缓冲或静默丢弃慢消费者事件

未采用。前者在长会话下必然内存失控，后者让消费者无法判断流是否完整；显式 fault + 要求 resync 是唯一可验证的语义。

### 用 transport 的 sequence 作为输出 seq

未采用。allowlist 丢弃未知事件时会在 stdout 留下空洞，破坏"流 seq 连续"这一最基础的消费假设。

## 后果

- 外部消费者可以只依赖 `jsonl/v1` 与 exit code，不接触内部类型；
- TUI 与后续 app-server 可以复用同一 transport，获得一致的顺序与过载语义；
- 慢消费者不会拖垮核心：过载时主动断开并要求 resync，需要消费方实现重同步路径；
- 新增内部事件类型默认不会出现在 v1，必须显式扩展 allowlist 并更新 golden fixture；
- steer 输入会额外产生一条 `model_item`（`itemType: user_message`，只含 id 与 turnId，不含正文），订阅者无需快照即可重建对话骨架；`started` 阶段是 surface 提示，不会进入 v1，避免同一 item 重复；
- `nexora/jsonl/v1` 已作为唯一公开 npm export path 发布（`packages/nexora/package.json` 的 `exports`），内部模块路径仍被 `ERR_PACKAGE_PATH_NOT_EXPORTED` 阻断，`verify-pack` 在空缓存离线安装后断言该入口的导出符号集合。

## 验证

- golden fixture 逐字节锁定 7 行完整流（queued → item/tool 事件 → completed → result）；
- 每个事件类型的字段集合被 allowlist 断言，编码结果不含 `text`/`output`/`arguments`；
- 未知 status/itemType 被丢弃而不是透传；
- transport 的 sequence 连续、顺序等于 commit 顺序、单消费者限制、关闭后排空；
- 缓冲区设为 1 时，慢消费者恰好收到 1 条事件加一条 `fault`，且 fault 是流的最后一项；
- `exec --jsonl` 的 stdout 每行都是合法 v1 行，seq 从 1 连续，末行是 `result`，且不含 prompt 明文。

## 复审条件

- 需要 delta 级流式输出或可合并事件；
- 需要重传、断点续传或带 offset 的订阅；
- app-server 复用 v1 时出现需要协商能力或传输级错误码的需求；
- 需要把 `nexora/jsonl/v1` 作为公开 npm export path 发布；
- 消费者需要 approval/compaction 等领域事件进入稳定流。
