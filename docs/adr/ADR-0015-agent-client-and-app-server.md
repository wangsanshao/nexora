# ADR-0015：AgentClient 与 stdio app-server

## 状态

Accepted

`AgentClient` 已实现并有测试，CLI `exec` 已改为复用该门面（含 interrupt、artifact commit 与 projection 降级）；`InProcessTransport` 与 `jsonl/v1` 已落地，headless 通过 `exec --jsonl` 输出稳定候选协议行；Ink TUI（transcript/composer/两阶段 Ctrl+C/token delta/approval modal/diff cards/resume picker/usage 面板/delta 合并）已接到同一 transport；stdio app-server 的 11 个方法、12 种通知、approval 桥接与 `fault` 重同步均已测试，并有独立 golden fixture。macOS/Linux/Windows × Node 22.13.1/24.20.0 六格 CI 通过（run `41405656358`）。

## 背景

阶段 5 需要 TUI、headless JSONL 与 stdio app-server 三种产品面。如果每个 surface 各自组装 storage、ThreadActor、AgentTurnRunner、policy、approval 与 projection，会形成三套行为、三套错误语义和重复的取消/关闭逻辑。阶段 3/4 已经把领域、actor 与持久化边界固定下来，产品面需要一个共享的运行时门面。

## 决策

### 单一 AgentClient 门面

`application/client/agent-client.ts` 暴露：

```ts
AgentClient.open(options): Promise<AgentClient>
client.threadId
client.snapshot(): ThreadState | null
client.onEvent(listener): () => void          // PublicDraftEvent
client.runTurn(prompt, options?): Promise<{ threadId, turnId, status, failure }>
client.interrupt(reason?): Promise<void>
client.close(): Promise<void>
```

- surface（TUI / headless / app-server）只依赖 `InProcessTransport` 与 PublicDraftEvent（或其协议投影），不得直接访问 journal、SQLite、ThreadActor 或 AgentTurnRunner。
- `open` 负责 state 目录隐私校验、storage（fenced journal + artifact store）、可选 projection、ThreadActor 启动与 projection 追平。
- `runTurn` 负责 `thread.create`（仅首次）、`turn.queue`、`turn.steer`、phase 迁移、`startTurnTask` 与等待完成；同一 client 同时只允许一个 active Turn。
- `interrupt` 走 `ThreadActor.interruptTurn`，保持"中断当前 Turn、资源收敛与 terminal record"的既有语义；不使用 `abort()` 直接 fault actor 作为常规取消路径。
- `close` 顺序固定：actor.stop → journal.close（释放 lock）→ projection.close。
- projection 不可用时降级为 journal-only；journal 始终是事实源。

### 事件面

- `onEvent` 只发送 **PublicDraftEvent**：由 `projectThreadRecordToCoreEvent` + `projectCoreEventToPublicDraft` 从已 durable commit 的 record 派生，因此事件不会领先 journal。
- 观察者抛错不影响 commit；事件监听是 advisory，不是持久化路径。
- **durable 通道**只发送 PublicDraftEvent，由 `projectThreadRecordToCoreEvent` + `projectCoreEventToPublicDraft` 从已 durable commit 的 record 派生，因此事件不会领先 journal。
- **delta 通道**（`onDelta`）只承载 advisory 的 `text` / `reasoning` 文本：由 `AgentTurnRunner` 在 collector 的 `onDelta` 回调里注入 `turnId`/`stepId` 后直接交给 surface，不写入 journal、不进入 reducer、不占 activitySequence，也不进入 `jsonl/v1`。
- 只有 collector 的三个 delta 类型中的 `output_text.delta` 与 `reasoning_summary.delta` 会转成 `AgentStreamDelta`；`tool_call.arguments_delta` 被丢弃，因为它在审批前就可能包含文件路径与内容。
- delta 回调同步执行、必须 O(1)，异常被吞掉；surface 自行按 item 累积文本（TUI 每个 step 最多一条 pending 条目、8000 字上限），durable item 一到就丢弃对应 partial。因此慢 UI 不会反压核心，delta 允许丢失，最终内容始终以 durable item 为准。
- 这里有意不经过 actor mailbox：token 流没有 durable 语义、不可重放，也不需要 activitySequence；走 actor 会为纯展示数据增加提交路径负载。

### ID 与多实例

- 每个 client 实例生成独立 instance id，record/command/turn/model item id 前缀都带该后缀，保证同一 Thread 被多个 client 顺序打开时不会复用 command/turn id。
- 一个 client 只承载一个 Thread；多 Thread 调度由后续 `ThreadSupervisor` 集成层负责。

### stdio app-server（未实现）

- 首版仅 stdio JSON-RPC，不开放 TCP；协议版本与能力协商在实现批次定义。
- app-server 复用 AgentClient 与 PublicDraftEvent，不复制领域逻辑。
- 退出、EOF、Ctrl+C 与 client.close 的映射在实现批次固定。

## 替代方案

### 每个 surface 各自组装 pipeline

未采用。行为、错误码和关闭顺序会漂移，测试成本随 surface 数量线性增长。

### app-server 直接持有 ThreadActor 与 journal

未采用。会把协议层与持久化细节耦合，无法保证事件只来自 durable commit。

### 事件直接从 reducer 或内存状态推送

未采用。内存事件可能领先 durable commit，崩溃后无法复现，也破坏"journal 是唯一事实源"。

## 后果

- 三种 surface 共享一套运行时、错误与关闭语义；
- AgentClient 成为阶段 5 的稳定边界，后续多 Thread 调度需要在其上再加 supervisor，而不是修改 surface；
- 事件仅覆盖 durable 语义，token 级流式输出需要独立通道；
- app-server 协议面仍需单独设计与测试。

## 实现进度

- `AgentClient.open/runTurn/onEvent/interrupt/interruptTarget/close` 已实现；`runTurn` 支持调用方指定 turnId 与 correlationId，便于 CLI 保留确定性 ID。
- CLI `exec` 已切换到 AgentClient：tool registry、policy/approval、production side-effect gate（经 durability 工厂注入）与 projection 诊断都由调用方提供，AgentClient 负责 storage/actor/turn loop/artifact commit/关闭顺序。
- 已移除 CLI 内部重复的 storage/actor/runner 组装与 `createMaterialSource`。
- `InProcessTransport`（`transports/in-process`）作为 surface 入口：单消费者异步事件流、有界缓冲、过载时显式 `fault` 并要求 resync，关闭时统一走 `AgentClient.close()`。
- headless 以 `nexora exec --jsonl <prompt>` 落地：transport 事件经 `jsonl/v1` allowlist 投影逐行写入 stdout，末行为 `result`；stderr 只承载诊断与错误。事件顺序即 durable commit 顺序，退出码沿用 exec 语义。
- `--jsonl` 是 flag，不是新命令；与 `--fake`、`--workspace`/`--state-dir` 等现有参数可组合。
- `nexora tui` 通过 `TuiSession` 消费同一 transport：transcript 从 `ThreadState` 派生（不读协议 payload 的正文），提交与中断都走 transport，关闭顺序一致；Ink/React 动态加载，缺依赖时 `tui_runtime_missing` fail closed。
- approval 由 surface 提供 `ApprovalResolver`（`InProcessApprovalController`）：队列化、abort 优先、关闭时结算为 cancelled；modal 只展示 allowlist 摘要，不展示原始工具参数。审批队列已下沉到 `application/approval/approval-queue.ts`，TUI 与 app-server 共用同一实现。
- stdio app-server 首批落地（`nexora app-server`，`app-server/experimental` export path）：JSON-RPC 2.0 over NDJSON；方法 `initialize`、`thread/create|resume|list|read`、`turn/start|interrupt`、`approval/respond`、`config/read`、`model/list`、`shutdown`；通知 `thread/started`、`turn/started`、`item/started|completed`、`item/agentMessage/delta`、`item/reasoningSummary/delta`、`approval/requested`、`turn/completed|failed|interrupted`、`fault`。单行上限 1 MiB、pending 请求上限 8、通知队列上限 256；队列溢出时发 `fault` 并要求 `thread/read` 重同步，terminal 事件不静默丢弃。`turn/steer` 明确返回 `unsupported_method`。
- app-server 与 TUI、headless 共用同一 `AgentClient`；协议只承载 id/status/name/hash，原始工具参数与输出不进入协议。
- 用户经 `turn/steer` 写入的输入由 `turn.steerQueued` 投影为 `item/started` + `item/completed`（`itemType: user_message`，不含正文），两条通知相邻发出，app-server 因此给出统一的生命周期对；`jsonl/v1` 只记录 `completed` 阶段，避免同一 item 出现两行。
- app-server 拥有独立于 `jsonl/v1` 的 golden fixture：`test/fixtures/app-server-session-input.ndjson` 记录请求集合，`test/fixtures/app-server-stream.ndjson` 逐字节记录响应与通知流。确定性来自固定 Thread id、固定 `idPrefix` 与新增的显式 `AgentClient` `instanceId`（仅 fixture/replay 使用，生产调用省略），因此 id、hash 与 seq 跨平台稳定。

未落地：真实 PTY 快照（当前由伪 TTY 驱动宽度与 resize 契约，见 ADR-0019）；`turn/steer` 需要内核级 steer 入口。

## 验证

- 同一 Thread 重新打开后 `runTurn` 追加新 Turn，不重复 `thread.created`；
- 并发 `runTurn` 被拒绝；`close` 后调用报错且 lock 已释放；
- `onEvent` 只收到 durable record 派生的事件，且 observer 抛错不影响提交；
- 第二次 Turn 的模型请求包含第一次的 user/assistant 历史；
- AgentClient 的 CLI/headless 接入不绕过 policy、approval 与 side-effect gate；
- `exec --jsonl` 的 stdout 每行都是合法 `jsonl/v1` 行、seq 从 1 连续、末行为 `result`，且不包含 prompt 明文；
- 阶段 5 补充：TUI、headless 与 app-server 在同一 `AgentClient` 上完成 initialize/thread/turn/approval/interrupt 闭环；app-server 通知 seq 单调、队列溢出发 `fault` 并可由 `thread/read` 重同步、`turn/steer` 返回 `unsupported_method`；CLI stdio 往返测试断言 stdout 每行可解析且 stderr 保持为空；
- app-server 的请求集合与响应流由 golden fixture 逐字节锁定，`instanceId` 提供确定性的 id 序列；
- 慢消费者不会阻塞 Turn：`InProcessTransport` 在缓冲上限内排队、溢出时显式 `fault`，而 `runTurn` 与 durable 状态在消费者未追平时已经完成。

接受记录：macOS/Linux/Windows × Node 22.13.1/24.20.0 六格 CI 通过（run `41405656358`），本 ADR 由 Proposed 转为 Accepted。

## 复审条件

- 需要多 Thread 并发、跨进程 app-server 或 TCP/WebSocket 传输；
- TUI 需要 token 级流式输出与中断语义的新约束；
- AgentClient 与 ThreadSupervisor 的职责边界需要调整；
- 事件协议需要版本化或引入 ephemeral 事件。
