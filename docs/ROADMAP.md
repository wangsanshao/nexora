# Nexora 分阶段实施路线图

> 本路线图以生产级 Coding Agent CLI 为目标。阶段 2 的最小 Agent 闭环只是架构验证，不代表产品完成。

## 1. 阶段总览

| 阶段 | 名称 | 主要结果 | 发布状态 |
| --- | --- | --- | --- |
| 0 | 技术风险关闭与 ADR 基线 | 关键选型可行、架构边界固定 | 不发布 |
| 1 | 领域内核与 Thread Actor | 确定性状态机和事件内核 | 不发布 |
| 2 | 最小端到端闭环验证 | OpenAI → Tool → OpenAI 跑通 | 开发预览 |
| 3 | 生产工具、安全与取消 | 可受控地执行真实副作用 | 开发预览 |
| 4 | 持久化、恢复与 Context 治理 | 可长期运行和崩溃恢复 | Pre-Alpha |
| 5 | 产品 Surface | TUI、headless、JSONL、app-server | Pre-Alpha |
| 6 | OpenAI 完整化与运维 | 内部持续使用版本 | Alpha |
| 7 | MCP 扩展 | 外部工具生态 | Beta |
| 8 | 稳定化与正式发布 | 兼容面冻结、跨平台发布 | RC → 1.0 |
| 9 | 后续增强 | 第二 Provider、Skills、Plugins、原生 sandbox | 1.x |

## 2. 全阶段质量门槛

任何阶段都必须遵守：

1. 新的状态变化有 reducer 和状态机测试。
2. 新的副作用有 policy、approval、cancellation 和 durable output。
3. 新的外部输入有运行时 schema 校验和大小限制。
4. 新的后台任务有 owner、AbortSignal 和 shutdown。
5. 新的公共事件有版本化 Schema 和 golden fixture。
6. 新的上下文内容有硬上限。
7. 新的敏感数据经过中央 redaction。
8. 阶段退出条件未满足时，不以功能数量代替质量门槛。

---

## 阶段 0：技术风险关闭与 ADR 基线

> 状态：2026-08-28 按保守 fail-closed 范围完成。六格 process-crash contract 已通过；OS-crash/断电无支持组合，因此阶段 3 在新增证据前禁止全部真实副作用。详见 [阶段 0 状态矩阵](./STAGE_0_STATUS.md)。

### 目标

验证所有可能推翻 npm 分发、跨平台运行或核心架构的技术风险。

### 依赖

无。

### 交付

- Node.js 最低版本固定为 22.13.1，并同时确定当前 LTS 的验证矩阵；ESM、TypeScript、pnpm 版本固定。
- npm 包名检查，确定 package name 和 `nexora` bin。
- 初始 workspace 和 CI 方案，但不开始业务实现。
- SQLite、Ink、OpenAI、Execa、Thread exclusive lock/fencing、Patch 六个阻塞性 spike。
- 文件/目录同步、rename 和 artifact 引用顺序的 durability spike。
- OS keychain、tokenizer 和系统 `rg` 的 timeboxed spike。
- 首版 Threat Model，明确同机进程、文件系统、host process 和网络边界。
- 初始 ADR 结论。
- macOS、Linux、Windows CI 矩阵。
- sandbox 降级文案和安全承诺。

### Spike 内容

#### SQLite 与 npm pack

验证：

- 比较 `better-sqlite3` 与 Node 22.13.1、当前 LTS 中 `node:sqlite` 的稳定性、API 和分发成本。
- 若使用 better-sqlite3，验证 Node 22.13.1 和当前 LTS 的安装矩阵；安装失败时明确失败，不假设运行时降级。
- worker 独占连接。
- WAL、migration、transaction、shutdown。
- `npm pack` 后在干净目录安装。

#### Ink

验证：

- ESM/TypeScript 构建。
- resize、Ctrl+C、CJK、无颜色和非 TTY。
- 快照测试稳定性。

#### OpenAI Responses

验证：

- text/reasoning summary/tool delta 和 Provider opaque state。
- parallel tool calls。
- structured output。
- usage、request ID。
- abort、429、5xx、partial stream。
- fixture 录制和脱敏。

#### Execa

验证：

- timeout、AbortSignal。
- stdout/stderr 流式读取。
- POSIX/Windows process tree。
- shell 与结构化 argv 的差异。

#### Thread exclusive lock 与 fencing

验证：

- 两进程不能同时写同一 Thread。
- 原子 exclusive lock acquisition。
- owner token、heartbeat 和单调 fencing generation；heartbeat 只用于诊断，不能单独授权 takeover。
- 阶段 0 验证 append/barrier ownership 与 sticky failure；manifest publication 的不可穿越 mutation critical section作为阶段 3/4 production 实现门槛固定在 ADR-0029/0031。
- 策略上旧 owner 不得与新 owner 并发 append/barrier/publication；阶段 0 通过取消自动 takeover 保证前两者，production publication 仍须后续集成测试。
- 无可靠跨平台实现时取消自动 stale takeover，改为 fail closed 的人工 repair。

#### Durability

验证：

- `barrier` 使用文件级同步而不是 stream flush。
- 阶段 0 验证首次创建、artifact/manifest rename 与父目录 sync 的 process-crash/fail-closed 策略；完整 segment rotation fault matrix 是阶段 4 production 实现门槛。
- `artifact durable → journal reference → journal barrier` 顺序。
- 进程崩溃、OS 崩溃与断电故障模型的承诺边界。
- 不支持可靠目录同步、rename 或 fencing 语义的文件系统如何对真实副作用 fail closed，并只允许明确的无副作用 ephemeral 降级。

#### Patch

验证：

- 编码、换行、symlink、preimage hash。
- 临时写入、fsync、rename。
- 多文件失败和 best-effort rollback。

### 测试

- pack/install smoke。
- 三平台运行 smoke。
- fake SSE server。
- child process cancellation。
- 双进程 lock/fencing 测试。
- 文件与目录 durability 测试。
- patch property test 原型。

### 退出条件

- 不存在会推翻整体架构的未决 native dependency。
- SQLite、Ink、OpenAI、Execa 在目标矩阵可行。
- TypeScript 版本和生态兼容性确认。
- 纯 Node sandbox 能力边界已明确，不存在虚假安全承诺。
- Threat Model 在第一次真实副作用前完成。
- journal/artifact durability contract 和 lock/fencing 策略已验证。
- 阻塞 ADR 已批准。

---

## 阶段 1：领域内核与 Thread Actor

> 状态：2026-09-01 完成。已交付纯领域 reducer、CoreEvent 投影、内存 Journal/ProjectionStore、bounded mailbox、Thread actor/supervisor、串行提交、已提交命令幂等、取消树、后台任务回投、durable steer 及 interrupt/recoverable/recovery 语义。阶段 1 使用 fake Turn task 验证异步边界；fake model → fake tool → fake model 闭环从阶段 2 开始。

### 目标

建立不依赖真实模型、工具、数据库和 UI 的确定性 Agent kernel。

### 依赖

阶段 0。

### 交付

- Thread、Turn、Sampling Step、ModelItem、AgentItem。
- Command/Event/DurableRecord envelope。
- Thread actor、supervisor，以及作为 bounded AsyncQueue 实现的有界 mailbox。
- AbortController cancellation tree。
- 内存 Journal 和 ProjectionStore。
- 纯 reducer 和 invariant checker。
- fake Turn task、fake clock、deterministic IDs；fake model/tool 闭环从阶段 2 开始。
- interrupt、steer、resume、recover 的领域语义。

### 关键状态机

```text
Thread runtime:
loading → idle → running → idle
                    ├→ stopping → stopped
                    └→ faulted

Turn:
queued → preparing → sampling
                       ├→ executing_tools → sampling
                       ├→ awaiting_approval → executing_tools
                       ├→ compacting → sampling
                       ├→ completed
                       ├→ failed
                       └→ interrupted/recoverable
```

`stopping` 是 shutdown 过程概念；当前 Actor 以私有 stopping 标记表达该过程，不把它暴露为公共 runtime enum 成员。

### 测试

- actor 串行性。
- sequence 单调性。
- command causation/correlation。
- Turn 状态机合法转换。
- interrupt 和 steer 不混淆。
- 重复 command ID 的幂等处理。
- fast-check 随机事件序列 replay。
- completed Turn 不接收新 Item。

### 退出条件

- 同一 record 序列重复 replay 得到完全相同状态。
- 100% Thread 状态变化由 actor 驱动。
- 非法状态转换、sequence 空洞和重复 terminal event 被测试拦截。
- domain 不依赖 Provider、TUI、SQLite 和日志实现。

---

## 阶段 2：最小端到端闭环验证

> 当前实施状态：阶段 2 最小端到端闭环已完成：`StepSnapshot` actor 原子 capture/replay revalidation、canonical hash producer/verification、Provider-neutral request/event、bounded response collector/completion gate、canonical tool/opaque records、ContextManager、ToolRegistry/ToolRouter snapshot、Zod 工具输入校验、无副作用 fake `read_file`、deterministic scheduler、Actor/TurnTask model-tool loop、OpenAI Responses fixture adapter、最小 JSONL journal/state directory、machine-readable public draft DTO 与开发版 `nexora exec --fake` 均已实现。阶段 2 仍只是验证里程碑，不是 Alpha；真实文件/进程/网络副作用、production durability barrier、完整 recovery 与稳定 public JSONL 留后续阶段。

### 目标

证明 `用户 → 模型 → 工具 → 模型 → 最终回答` 的完整架构可行。

### 依赖

阶段 1。

### 交付

- OpenAI Responses 最小 adapter，含 reasoning summary 与同 Provider continuation 所需 opaque state 的安全类型隔离。
- 已实现 Provider-neutral `ModelRequest`/`ModelStreamEvent`、严格 `ModelRequestLimits`（含 `outputJson`），以及 bounded `CompletedModelResponse` collector/completion gate：严格 runtime-neutral event parsing、completion/protocol validation、稳定 `ModelProviderError` 分类、AbortSignal 转发与非阻塞 best-effort iterator cleanup；其 deep-frozen 结果仍是 noncanonical 中间值，不授权工具执行。
- StepSnapshot。
- ContextManager 基础实现。
- ToolRegistry 与 ToolRouter snapshot，以及只承载无副作用 fake tools 的最小 deterministic scheduler。
- Zod 工具输入校验。
- 内存虚拟文件系统上的 fake `read_file` 工具。
- 完全无真实文件、进程、网络副作用的 fake tool。
- 最小 JSONL journal 仅用于验证记录模型，不作为真实副作用的 durability 基础。
- 首次落盘前创建当前用户独享的 state 目录，设置 Windows ACL、拒绝路径 symlink，并对已知 credential 字段执行 canonical-storage redaction。
- 开发预览提供 Thread 删除和最小 retention 行为。
- 开发版 `nexora exec`。
- 从 internal CoreEvent 显式投影的 machine-readable public DTO 草案；local plain exec 使用独立受众。

### 一致性要求

```text
完整 response
→ tool-call facts 写入并获得阶段 2 process-flush acknowledgment
→ 对每个 scheduler batch：
   → 按 callIndex 提交本批 executionStarted 并获得 acknowledgment
   → 执行本批无副作用 fake tools
   → 按 callIndex 提交本批 terminal outputs 并获得 acknowledgment
   → 再进入下一批
→ 全部批次成功后才进入下一次 sampling

观察到 cancellation 后不得启动任何新 handler。任意合法 durable prefix 中每个 accepted call 至多一个 terminal output；writer 健康且批次成功收敛时恰好一个。

阶段 2 process flush 只验证有序写入与进程内 acknowledgment，不等于 ADR-0031 的 production durability barrier，也不得授权真实副作用。
```

### 测试

- Collector 已覆盖 started/completed 顺序与 ID 一致性、strict event parsing、delta/done reconciliation、capability gate、未完成 call/EOF、可缺失 usage、malformed tool JSON、`outputJson`、各响应预算边界、abort 转发与非阻塞 best-effort iterator cleanup；OpenAI fixture adapter、normalizer、records、registry/scheduler、public DTO 与端到端 fake-only loop 已补充测试。
- 单次和多次 sampling。
- 单 tool 和 parallel tool call。
- 并发执行、按 call index 提交结果。
- 未知工具和合法 JSON 但 schema invalid 的参数产生匹配 output；malformed JSON 由 collector fail closed，不形成 accepted call。
- partial stream 不执行工具。
- Provider abort。
- tool-call facts 或 executionStarted acknowledgment 失败时无 handler 执行；terminal output acknowledgment 失败时不撤销已完成 handler，但停止未开始的 handler、无下一次 sampling、actor sticky fault，缺失 output 留给后续恢复。
- OpenAI fixture contract tests 主要通过本地 fake SSE 执行。
- 可选 live OpenAI smoke 必须显式提供凭据和数据出站确认，不作为普通测试默认路径。
- 模型最终无工具时正常结束 Turn。
- state 目录权限、ACL、symlink 和已知凭据脱敏。

### 退出条件

- model→tool→model 的端到端闭环稳定通过。
- 任意合法前缀中每个 tool call 至多一个 terminal output；writer 健康且工具批次成功收敛时恰好一个。
- Provider SDK 类型停留在 adapter。
- 模型 response 未完成时不会执行工具。
- 本阶段没有真实工具副作用；默认测试不访问真实文件、进程或外部系统。
- 可选 live OpenAI smoke 仅产生明确授权的模型 API 网络请求和计费，不执行任何模型提出的副作用工具。

### 阶段声明

此阶段只是验证里程碑，不是 Alpha，也不是可以大量使用的产品。

---

## 阶段 3：生产工具、安全与取消

### 目标

让 Nexora 可以受控地执行真实的文件和进程副作用。

### 依赖

阶段 2，以及阶段 0 已批准的 Threat Model、durability contract、exclusive lock/fencing 和 patch 安全结论。

### 阶段内强制顺序

真实副作用工具不能与安全基础并行上线。必须先通过“副作用安全基础门槛”，再启用 file/process 工具：

1. production journal writer、文件级 durability barrier 和 terminal failure 传播。
2. 最小可靠 Thread exclusive lock/fencing enforcement；没有可靠 stale takeover 时 fail closed。
3. `tool.executionStarted → barrier → execute → output → barrier` 协议。
4. 缺失 output 的 uncertain recovery。
5. 最小 artifact durable commit、单文件/全局容量保护和 orphan 启动扫描。
6. 在阶段 2 已于敏感 session data 首次落盘前建立的 secure state-directory/Windows ACL/symlink/已知凭据字段前置条件上，补齐 production writer、artifact 与真实副作用路径的持续 enforcement。
7. Policy、Approval、versioned canonical intent hash 和取消树。
8. 完成上述测试后，才启用真实 file/process 工具。

### 交付

- production journal writer 和经过阶段 0 验证的 durability barrier。
- 最小 Thread exclusive lock/fencing 的运行时 enforcement；完整 stale repair UX 留到阶段 4。
- `executionStarted`/terminal output 协议与 uncertain recovery 最小实现。
- 最小 durable artifact store；严格遵守 artifact 先 durable、journal 后引用，并具备单 artifact 上限、全局紧急配额、磁盘余量保护和启动 orphan 扫描。
- 将阶段 2 的 secure state-directory 前置条件扩展到 production journal writer、artifact store 和所有真实副作用相关 session data；不重复宣称首次实现。
- PolicyEngine。
- ApprovalBroker 和 approval lifecycle。
- versioned canonical intent protocol/hash，定义 key 顺序、UTF-8/Unicode、数字、Windows 路径/环境变量规范，绑定工具版本、参数、cwd/realpath、preimage、policy/backend revision。
- Permission profile 与 approval mode。
- `read_file`、`list_files`、`search_text`、`apply_patch`、`exec`。
- 将阶段 2 的最小 deterministic scheduler 升级为接入 policy、approval 和真实 backend 的 production parallel-safe/exclusive scheduler。
- Execa process backend。
- tool timeout、output cap。
- workspace root、realpath、symlink/junction、hard-link alias、文件类型与 metadata 检查；workspace-only 的内容读取和修改默认拒绝 `nlink > 1`。
- structured command 与 raw shell 分离。
- 所有 host process 均按 `dangerous-host-access` 处理。
- degraded sandbox 状态和提示。
- SIGINT：第一次 interrupt，第二次 shutdown。

### 测试

- path traversal、symlink/junction escape，以及 `read_file`、`search_text`、`apply_patch` 对 hard-link alias 的拒绝。
- approval 与 cancellation race。
- exclusive tool 屏障。
- 并发完成、稳定结果顺序。
- 超大 stdout/stderr 截断。
- timeout 和 process tree kill。
- patch preimage 冲突。
- patch rollback、metadata 保留和 partial apply。
- approval 后 intent/path/preimage 改变时重新审批。
- crash 位于 `executionStarted` 与 output 之间，恢复为 uncertain 且不自动重试。
- 子进程取消后只有确认整个受跟踪进程树退出才写 `cancelled`；无法确认时写 `uncertain`。
- artifact 写入与 journal 引用各 durability 窗口的 crash fault injection。
- 紧急配额、磁盘空间不足和 orphan 启动扫描。
- Windows shell 与 `.cmd/.bat` 行为。

### 退出条件

- 所有副作用统一经过 schema、policy、approval、backend、persistence。
- 所有副作用发生前，intent 和 `executionStarted` 已通过文件级 durability barrier。
- Thread exclusive lock/fencing 已在运行时强制执行，不能出现双 writer。
- 阶段 2 已建立的 state 目录权限、ACL、symlink 防护和已知凭据 guard 持续覆盖 production writer、artifact 与全部真实副作用相关 session data。
- crash 后 uncertain 副作用不会自动重放。
- approval wait、模型、工具和子进程均可被同一 Turn signal 取消。
- 不存在绕过 ToolRouter 的文件或命令修改入口。
- `workspace-write` 仅适用于自有 file backend；所有 host process 按完整主机权限提示和审批。
- UI 和文档没有把 host execution 描述成 sandbox。

---

## 阶段 4：持久化、恢复与 Context 治理

### 目标

从可运行原型升级为可以长期使用、崩溃恢复和管理长上下文的 Agent runtime。

### 依赖

阶段 3。

### 交付

- 将逻辑 per-thread journal 扩展为 manifest + 有界 segments。
- segment rotation、checksum、manifest 原子更新和归档。
- 单 writer、有界队列、persist/barrier/shutdown ack 的完整化。
- 完整化 Thread lock/fencing：heartbeat、stale takeover 或 fail-closed repair UX、诊断和崩溃清理。
- artifact 引用追踪、完整 GC、保留期、归档和长期容量配额。
- Thread/session data 的删除、导出和 retention；覆盖 journal、artifact、SQLite、WAL、SHM、migration/corruption backup。
- 阶段 0 选定的 SQLite projection worker。
- schema migration、watermark、rebuild。
- thread list/read/resume/archive。
- orphaned Turn 检测。
- uncertain tool output 和 recover 流程。
- token estimator 与 exact usage 分离。
- Context normalization。
- pre-turn/mid-turn compaction checkpoint。
- model switch/context limit 处理。

### 测试

- 每个 persistence barrier 前后 kill 子进程。
- JSONL 尾部半行恢复。
- JSONL 中间损坏 fail closed。
- 删除 SQLite 后完整重建。
- SQLite 不得领先 JSONL。
- migration golden fixtures。
- segment rotation、manifest 损坏、单 segment 损坏和归档恢复。
- artifact orphan/GC、配额和悬空引用检测。
- lock fencing：旧 owner 恢复后无法继续写。
- state 目录权限和 symlink 攻击。
- `executionStarted` 无 output 恢复为 uncertain。
- compact 前后 call/output invariant。
- mid-turn compact 后继续 sampling。
- compact 后退出并 resume。
- 超长 Thread、超大输出和模型 context exceeded。

### 退出条件

- 任意已 barrier-confirmed record 可在声明支持的故障模型内恢复。
- SQLite 可随时删除重建。
- 恢复不会自动重放 uncertain 副作用。
- segment/manifest 方案满足约定的启动和 rebuild 性能上限。
- artifact 无永久 orphan，并有引用、GC、保留和配额测试。
- context、item、tool output、artifact 和扫描均有硬上限。
- Compaction checkpoint 未完整持久化前不会被使用。

---

## 阶段 5：产品 Surface

> 当前实施状态：完成（2026-11-02）。`AgentClient` 门面、`InProcessTransport` 与 `jsonl/v1`（golden fixture、allowlist、backpressure fault、公开 export path）已完成，headless 通过 `nexora exec --jsonl` 输出稳定候选协议行；Ink TUI 已接入同一 transport（transcript/composer/两阶段 Ctrl+C/degraded sandbox 提示/token delta 预览、approval modal、diff/command cards、resume picker、usage/context/compaction 面板、按显示宽度约束并跟随 `resize` 的单行 chrome、16 ms delta 帧级合并），并以 esbuild 打成自足运行时 bundle（保持空依赖与离线安装，`verify-pack` 安装后 import smoke 断言）；`nexora/app-server/experimental` 提供 experimental JSON-RPC 2.0 over NDJSON（initialize、thread/create|resume|list|read、turn/start|interrupt、approval/respond、config/read、model/list、shutdown），通知带单调 seq，队列溢出时发 `fault` 并要求 `thread/read` 重同步，`turn/steer` 明确返回 `unsupported_method`；app-server 拥有独立的 golden fixture（请求集合 + 逐字节响应流，靠固定 Thread id / `idPrefix` / `instanceId` 保证跨平台确定性）；steer 输入会投影为相邻的 `item/started` + `item/completed`（`user_message`），订阅者无需快照即可重建对话骨架；`doctor`/`config`/`auth status` 命令骨架已接入（只读、单行 JSON；`config` 仅 defaults，凭据只报告环境变量是否存在，keychain 属阶段 6）。exit code 候选（0/1/2/130）已写入 `--help` 与 README，并有进程级 0/1/2 与 interrupt coordinator 级 130 覆盖；慢消费者不阻塞 Turn 有独立 transport 用例。真实 PTY 验收已覆盖 macOS/Linux/Windows 的 80/120 列、运行中 resize、raw 输入与 Ctrl+C 130/cursor 恢复（`test/tui/pty.test.ts`，六格 CI run `41449590436`），PTY 工具能力由 `spikes/pty` 独立验证（run `41428372384`）。遗留：Windows 生产级 ACL 与目录 durability 均已实现（ADR-0032、ADR-0031 补充；helper 为编译缓存的 C# exe，缺失 csc 时回退 PowerShell）。真实副作用仍在所有平台按阶段 3 门槛拒绝，这不是 Windows 特有项。ADR-0015 已随六格 CI（run `41405656358`）转为 Accepted。

### 目标

在同一 AgentClient 上建立交互、自动化和外部协议三种入口。

### 依赖

阶段 4。

### 交付

- AgentClient。
- InProcessTransport。
- 正式候选 `nexora exec`。
- stable-candidate public JSONL v1，使用独立 `jsonl/v1` 版本空间。
- Ink TUI。
- experimental stdio app-server，使用独立 experimental 版本空间，不共享 JSONL 的稳定承诺。
- threads/auth/config/doctor 命令骨架。
- JSONL 与 app-server 各自独立的 schema fixtures。
- 稳定 exit code 候选。
- stdout/stderr 隔离。
- event backpressure、delta coalescing，以及 terminal/durable event 拥塞时显式 fault/断开/resync；不承诺慢消费者、断连或进程崩溃下绝对无损。

### TUI 范围

- Composer。
- Thread history。
- 流式 Agent message/reasoning summary。
- command 和 file change cards。
- approval modal。
- usage/context/status。
- resume picker。
- degraded sandbox 提示。

不包括完整终端模拟器和 PTY pane。

### 测试

- TUI snapshot：80/120 列、CJK、无颜色、审批、diff、stream、resize、interrupt、resume。
- JSONL golden fixture。
- app-server initialize、request、notification ordering。
- queue overload。
- 慢订阅者和 delta 合并。
- sequence gap 后 resync。
- 非 TTY 行为。
- exit code。
- stdout 零污染。

### 退出条件

- TUI、exec、app-server 共用 AgentClient。
- TUI 不引用核心 Thread、ToolRouter、Provider 或 SQLite。
- JSONL stdout 只有合法协议行。
- 慢 UI 不阻塞核心 request/response 和 durable writer。

---

## 阶段 6：OpenAI 完整化、配置与运维

> 当前实施状态：进行中（2026-11-04）。第一批「OpenAI 真实传输」已落地：零依赖 `node:https` 流式 transport 与有界 SSE 分帧、`ModelRequest` → `/v1/responses` body 构造（含 fragments、opaque 回放、tool strict 判定）、真实事件名映射（`output_item.added/done`、`reasoning_summary_text`、`response.completed.response.usage`）、HTTP 错误分类与 `retry-after` 透传（尚未执行重试）、`AgentClient` 启动时解析 provider 能力、production request/steer 上限提升到真实大小；决策记录见 ADR-0039（Accepted）。受保护 live smoke 已接入 `test/live`，需显式出站确认。
>
> 第二批「usage 持久化」已落地：`ModelUsage` 增加 reasoning tokens，usage 事件增加 service tier；`samplingStep.completed` 记录 exact usage 与 provider request ID，reducer 在持久化边界重新校验，TUI 用独立 `tokens:` 行展示、app-server `thread/read` 按 Turn 暴露（provider 未报告时省略）。estimate 与 exact usage 始终分开（ADR-0037）。
>
> 第三批「retry budget」已落地：sampling 只在尚未产生内容事件时重试，`response.started` 不算内容；可重试失败限定为带 `retryable` 的 `http`/`transport` 与 `timeout`，`aborted`/`stream_failed`/`incomplete`/`unexpected_eof`/`protocol`/`output_validation` 一律不重试；等待优先服从 `retry-after`（超过上限则放弃），否则指数退避 + 只向下抖动；每次等待挂在 Turn signal 上，中断不会等完退避。工具副作用在结构上不可能重复，因为工具只在响应完整落盘后执行。
>
> 第四批「structured output」已落地：严格子集从 adapter 启发式升级为领域概念（`domain/json-schema.ts`），collector 在返回终态文本前按快照 schema 校验，失败报 `structured_output_invalid_json` / `structured_output_mismatch`；无法校验的关键字在请求构造阶段直接拒绝，不允许"表面 strict、实际不校验"；含工具调用的响应不算终态、不校验；OpenAI provider 默认声明 `structuredOutput: true`。
>
> 第五批「image input 核心」已落地：`AgentClient.runTurn(..., { images })` 在异步准备前拥有输入 bytes，仅接受有界的静态 PNG/JPEG/WebP，canonical 用户消息保存 metadata 与 artifact reference，不保存 base64；artifact 先提交，segmented journal 在图片记录 append 前 durable 升级 manifest v2，legacy JSONL 拒绝图片字段（包括空数组）。ContextManager 在发送前重新验证 artifact size/hash/结构，OpenAI 请求使用有序 inline `input_image` 与固定 `detail: low`，完整 HTTP body 有独立上限。单轮上传按有效请求图片限额预检；历史图片数量/raw bytes/encoded bytes 超限复用 durable compaction，保留当前图片与 call/output 配对，checkpoint 窗口和滚动摘要跨 sampling/Turn/reopen 延续；无 summarizer 时仍采用既有 head-drop，不生成视觉摘要。异步取 key 期间取消即时返回，迟到 key 不触发出站。
>
> 图片生命周期同时补齐：GC/export 从用户消息和 steer 提取图片引用；GC 在 Thread ownership 内扫描及删除 orphan，活动 writer 跳过，dry-run 不写源存储；export 使用只读 journal reader 捕获 manifested durable prefix，不修尾、不回写 manifest，不把未 barrier 的新图片当作已确认记录。测试覆盖真实 filesystem artifact、SQLite projection 开启后的 close/reopen、OpenAI adapter/HTTP 与 loopback fake SSE、图片省略占位，以及公开 JSONL/app-server 投影不泄露图片 bytes/metadata/path/hash。
>
> 本地验收（macOS，2026-11-04）：`pnpm typecheck`、完整普通 Vitest（107 个文件，1281 passed / 5 skipped）、`pnpm verify:pack`（空缓存离线安装与公开入口 smoke）及 `git diff --check` 通过；未执行 live API 或新的跨平台 CI，因此不据本地结果宣称支持矩阵验收完成。
>
> 第六批「配置分层与 CredentialProvider 安全基线」已落地（2026-11-04）：严格 JSONC/schemaVersion 1，defaults/user/trusted project/env/CLI/per-turn 六层、逐叶 origin 和有效配置 hash；用户/项目配置固定为 `~/.nexora/config.jsonc` 与 workspace `.nexora/config.jsonc`，同 HOME 文件不重复承担项目角色。项目 trust 通过显式 hash 确认绑定 realpath/内容，变化重新授权；项目不能修改存储位置、凭据、敏感 endpoint/命令或提权。只读 fd/UTF-8/路径与容量校验，以及带备份/独占锁/原子替换/未确认回滚 fail-closed 的 trust 存储均有回归。`config read/schema/trust/revoke`、CLI/TUI/app-server 的参数/预算/权限装配已接入；旧 Thread 保留创建 revision，新 SamplingStep 记录当前 invocation/per-turn revision，已有 provider-specific base 参数在 turn 覆写时保留。内部 per-turn 仅支持 modelParameters/retryPolicy，不扩展公共协议。
>
> CredentialProvider 首批支持显式进程注入和 `OPENAI_API_KEY`，无明文 fallback；status 不执行凭据回调或验证远端，available 仅表示本地配置/格式可用。resolve 有默认 5 秒 deadline、子 signal 超时/取消传播与迟到 promise 处理，秘密/原异常不进入固定错误；HTTP credential_* 失败不可重试，零出站回归覆盖。auth/doctor 共用元数据状态，doctor 不再打开/迁移/重建 SQLite。正式 OS keychain adapter 未纳入本批，运行时明确 unavailable，保留零运行依赖和空缓存离线安装合同。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、完整普通 Vitest（113 个文件，1518 passed / 5 skipped）、真实 PTY 配置生效、app-server config/read 与 sampling 一致性、空缓存离线 pack/install（含安装后 config schema）及 diff check 通过。独立复核发现的 HOME 配置角色冲突、首次 trust 未发布失败锁遗留、runtime provider 参数被文件 schema 误拒均已修正并回归；未访问真实凭据或外部模型 API，未执行新跨平台 CI。
>
> 第七批「OpenAI 产品入口统一」已落地（2026-11-04）：严格 `provider: scripted/openai`、`NEXORA_PROVIDER`/`--provider`，项目与 per-turn 禁止选择 provider；OpenAI 必须明确模型 ID 和本次 `--allow-model-network`。统一 factory 构造 OpenAI Responses transport/provider、凭据预检、只读工具、policy、模型参数与 context/retry 预算；CLI/TUI/app-server 共用该装配，modelName 与 opaque compatibility key 一致。缺许可/模型/凭据在 storage 前 fail closed，预检超时/取消可终止，HTTP 请求仍重新解析凭据。仅 read_file/list_files/search_text，OpenAI 拒绝 patch/scripted-call，不开放真实修改/进程/MCP。默认和 `--fake` 保持离线；OpenAI exec 解释位置参数为任务，plain 输出最终回答，JSONL/app-server 保持协议 stdout。
>
> 本地 loopback 回归覆盖 CLI 模型→真实读取→模型、usage/request ID、JSONL、TUI 流式显示/恢复、app-server 跨 Thread/config/read/model/list、缺许可/凭据/模型零 HTTP/存储以及三入口启动 SIGINT。独立复核补齐了 TUI 动态导入到 raw input 挂载的取消交接；HTTP header 不兼容凭据也在预检阶段拒绝，不留到创建会话后的第一请求。
>
> 第八批「图片输入产品入口」已落地（2026-11-04）：新增 `adapters/images/node-image-file-reader.ts`，对显式路径按描述符 fstat 判定 regular file、固定 size 读取并检测读取期间增长，count/单张/合计超限与非法路径均为固定错误码且不泄露路径。`nexora exec --image <path>`（可重复、仅 OpenAI）在创建 storage 与任何出站请求之前完成有界读取与结构校验，支持空 prompt + 图片，`--fake` 与 scripted 入口拒绝图片；plain 与 `--jsonl` 均转发同一批 bytes。app-server `turn/start` 接受 `images: [{ dataBase64 }]`，要求严格 canonical base64 与逐项/合计字节上限，NDJSON 单行上限提升到 2 MiB 以容纳完整图片预算；结构校验在创建 Turn 前完成，模型无图片能力返回 `image_input_not_supported`。TUI 新增 `/attach <path>`、`/detach` 与附件行，attach 时立即有界读取并校验，失败只更新 notice 并保留原集合，submit 后清空且只显示 basename。`AgentClient.modelCapabilities` 作为只读能力信号供 surface 预检。决策记录见 ADR-0040（Accepted）。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、完整普通 Vitest（120 个文件，1625 passed / 5 skipped）、loopback SSE 图片端到端与 app-server 超 1 MiB 行预算回归通过；未访问真实模型 API，未执行 live 或新的跨平台 CI。
>
> 第九批「本地结构化日志与受众脱敏」已落地（2026-11-04）：新增 `ports/logger.ts`、`domain/log-record.ts`、`application/observability/log-policy.ts` 与 `adapters/logging/{redaction,ndjson-file-logger}.ts`。日志默认关闭，仅由 `NEXORA_LOG_LEVEL` 开启（项目配置不能开启/关闭/重定向）；每次 invocation 一个 NDJSON 文件，目录 0700、文件 0600，单文件 1 MiB 后停止写入而不是轮转，目录内保留 20 个文件；目录不安全或写入失败只关闭日志并记录固定诊断码，不影响 Turn 与退出码。内容类键（prompt/text/output/patch/arguments/base64/images 等）在任意层级丢弃，凭据类键丢弃，普通字符串中的 Bearer/sk-/私钥/base64 data URL 被擦除；深度、条目、数组、字符串与整条记录均有上限，错误只保留 name 与固定 code。受众策略区分 `local-log`（id + 脱敏字段）、`otel`（无 id、白名单操作字段）、`doctor-bundle`（仅 invocationId、事件名、级别、白名单字段与 errorCode）；公开 JSONL 与 app-server 继续使用各自 DTO 投影。接入点为 invocation、Turn、model request、retry、tool execution 与 sampling failure；retry 观察者抛错不改变重试行为。决策记录见 ADR-0041（Accepted）。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、完整普通 Vitest（124 个文件，1650 passed / 5 skipped）与 verify-pack 零依赖断言通过；未执行 live API 或新的跨平台 CI。
>
> 第十批「完整 doctor 与可分享 bundle」已落地（2026-11-04）：`nexora doctor` 扩展为 17 项只读检查（node/platform/state-dir/storage/journal/thread-lock/projection/disk/config/credential/credential-source/keychain/logs/search/git/sandbox/tui-runtime）。journal 检查验证 manifest 结构、分段路径存在性并读取最后分段尾部，不重放记录；不打开/迁移 SQLite、不解析远端凭据、不获取 Thread lock、不 spawn `rg`/`git`、不写 state 目录。配置错误由 doctor 报告为 `config: fail`（exit 1）而不是解析阶段 exit 2；生效 stateDir 来自解析后的配置，`--state-dir` 可覆盖。输出默认保持单行 `nexora.public.draft`，新增 `--human` 可读排版与 `--json` 别名；`--bundle <path>` 写出 0600 的 `nexora.doctor.bundle`，environment 只含 node/platform/arch、configuration 只含 provider/model/revision/trust/layers、logs 用 `doctor-bundle` 投影二次过滤（200 条 / 256 KiB 上限，超出置 `logsTruncated`），bundle 写入失败只让该检查失败。决策记录见 ADR-0042（Accepted）。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、完整普通 Vitest（125 个文件，1658 passed / 5 skipped）与 verify-pack 零依赖断言通过；未执行 live API 或新的跨平台 CI。
>
> 第十一批「可选 OTLP 遥测」已落地（2026-11-04）：新增 `ports/telemetry.ts`、`ports/telemetry-exporter.ts`、`adapters/telemetry/{otlp-json,otlp-http-exporter}.ts` 与 `application/observability/telemetry-runtime.ts`。只由 `NEXORA_OTEL_EXPORTER_OTLP_ENDPOINT`（可选 `NEXORA_OTEL_SERVICE_NAME`）开启，项目配置不能开关或重定向；非法 endpoint（非 http/https、带凭据）进入 disabled 状态并记录 `otel_endpoint_invalid`。自带 OTLP/HTTP JSON 编码，不引入 SDK：资源属性仅 service.name/service.version，span 树为 `nexora.turn` → `nexora.model.request` / `nexora.tool.execute`，指标为 turn/model/tool duration（固定直方图边界）、model retries 与 tokens。属性与标签复用 `telemetryAttributeKeys` 白名单，Thread/Turn/Step/Call ID、路径、prompt、工具参数与输出在编码层再过滤。缓冲 512 span/128 series/每 series 1024 样本，分批 POST，单请求 512 KiB 与 2 秒超时，socket unref；错误/非 2xx/超时只计失败，不重试不抛出；CLI 退出最多等 1.5 秒 flush。决策记录见 ADR-0043（Accepted）。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、完整普通 Vitest（128 个文件，1674 passed / 5 skipped）、loopback collector 端到端与 verify-pack 零依赖断言通过；未连接真实 collector 或 live API，未执行新的跨平台 CI。
>
> 第十二批「配置版本契约与 ADR-0016」已落地（2026-11-04）：新增 `application/config/migrations.ts`（前向、连续的迁移规划与内存应用；产品注册表为空，因为从未发布过 v1 之前的格式）并把版本错误与文档错误分离——缺失或非整数 `schemaVersion` 报 `CONFIG_INVALID`，可读但不受支持的整数版本报 `CONFIG_SCHEMA_UNSUPPORTED`；`loadConfigFiles` 保留该版本码，其余文件级失败仍统一收敛为 `CONFIG_INVALID`。`config read` 输出增加 `schemaVersion: 1`。迁移只在加载时内存应用，不改写磁盘；未来写盘迁移必须先具备 durable backup、同目录原子替换与失败回滚，项目配置永不自动迁移。ADR-0016 转正并记录分层、trust、权限收紧与迁移规则。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、完整普通 Vitest（129 个文件，1682 passed / 5 skipped）与 verify-pack 零依赖断言通过；未执行新的跨平台 CI。
>
> 第十三批「公共协议 schema 与 ADR-0028」已落地（2026-11-04）：新增 `protocol/schema/jsonl-v1.ts`，从一张声明式表生成 JSON Schema 2020-12（7 种事件、`oneOf`、每个分支 `additionalProperties: false`、固定 `$id`），`jsonlV1EventTypes` 由覆盖表派生且与联合类型编译期对齐；新增 `nexora protocol schema [jsonl|all]`，`protocol` 未知子命令 exit 2。测试用最小 JSON Schema 校验器验证全部投影事件（含 JSON 往返）通过，并断言额外字段、未知枚举、缺失字段、`seq: 0`/`1.5` 与错误 `protocol` 常量被拒绝；CLI 测试覆盖默认输出、`jsonl` 别名与未知面。ADR-0028 转正：稳定 JSONL v1 与 experimental app-server 分离，v1 内只增不减，删除/重命名/语义变化进入 v2，app-server 不发布稳定 schema。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、完整普通 Vitest（130 个文件，1687 passed / 5 skipped）与 verify-pack 零依赖断言通过；未执行新的跨平台 CI。
>
> 第十四批「正式 Keychain adapter」已落地（2026-11-04）：新增 `adapters/credentials/keychain-credential-source.ts`，在 macOS 上通过固定的 `/usr/bin/security find-generic-password -s nexora -a openai -w` 读取，`execFile` + 参数数组（无 shell）、4 秒超时与 `SIGKILL`、16 KiB 输出上限、丢弃 stderr，退出码 `44`→`missing`、`51`→`denied`、其他→`unavailable`。只由 `NEXORA_KEYCHAIN=1` 显式开启，项目配置不能开启或选择来源；`status` 只检查开关/平台/helper 存在，不读取条目也不弹窗。`SafeCredentialProvider` 优先级为显式注入 → `OPENAI_API_KEY` → keychain，显式来源损坏不回退；5 秒 deadline 与取消同样作用于 helper。产品只读，不写入/轮换/删除条目；Linux/Windows 报 `unavailable`，不宣称跨平台支持。`provider-runtime` 在 preflight 使用同一来源，`doctor` 的 `keychain`/`credential-source` 报告真实 backend。决策记录见 ADR-0017（Accepted，含未完成的矩阵验证）。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、完整普通 Vitest（131 个文件，1701 passed / 5 skipped）与 verify-pack 零依赖断言通过；未在 Linux/Windows 验证 helper，未连接真实 keychain 条目。
>
> 第十五批「pack 元数据与 provenance 门槛」已落地（2026-11-04）：`packages/nexora/package.json` 补齐 repository（`directory: packages/nexora`）、homepage、bugs、keywords，并显式设置 `publishConfig.provenance: true`；新增包内 `README.md`，tarball 允许集扩大到 `package.json`/`README.md`/`LICENSE*`/`dist/**`。新增 `scripts/release-metadata.mjs`（含 `.d.mts`），`scripts/verify-pack.mjs` 在打包前后断言身份、发布意图、公开表面、空依赖与 tarball 内容；`--release` 档额外要求真实版本、SPDX license 与包内 README，当前**预期失败**（版本仍为 0.0.0、license 待法律决定）。每次验证生成 `.cache/release/<name>-<version>.sbom.cdx.json`（CycloneDX 1.5、零运行时组件、purl、tarball SHA-256，脚本内校验 hash）。ADR-0026 记录这些前置门槛，并新增 `docs/RELEASE.md` 说明人工决定、npm OIDC trusted publisher、发布 workflow（必须固定 action SHA）、SBOM 归档与发布后 smoke 的交接。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、完整普通 Vitest（132 个文件，1707 passed / 5 skipped）、`pnpm verify:pack`（含元数据断言与 SBOM）及 `--release` 预期失败路径通过；未在 Linux/Windows 重跑打包，未执行真实发布。
>
> 第十六批「Tier P 写工具」已落地（2026-11-04）：引入 `domain/durability.ts` 的三档模型（none/process-crash/os-crash）；probe 在文件/目录 sync 与原子 rename 通过后，再按挂载白名单（macOS APFS；Linux ext2/3/4、xfs、btrfs）声明 `process-crash`，其余保持 `none`。`ProductionSideEffectSafetyGate` 改为要求档位、写工具白名单、`duplicateExecutionGuard: "preimage"` 三者同时成立；只有 `apply_patch` 满足（`expectedSha256` 使重复执行变为可检测错误）。CLI/TUI/app-server 共享三个 per-invocation 开关：`--allow-apply-patch`、`--accept-process-crash-durability`、`--accept-metadata-loss`；项目配置与 per-turn 不能开启。`process`/`network` 仍拒绝；缺少开关时返回 `production_durability_unverified` / `durability_local_filesystem_unverified` / `write_tool_not_allowed` / `duplicate_guard_missing`。日志记录 `storage.durability`，TUI 显示档位，doctor 提示所需开关。决策与已知风险见 ADR-0031「Tier P 范围」。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、完整普通 Vitest（134 个文件，1722 passed / 5 skipped）、`verify-pack` 零依赖断言通过；未在 Linux/Windows 验证挂载白名单，未做 OS-crash/断电故障注入。
>
> 第十七批「MCP stdio 工具接入」已落地（2026-11-04）：引入 `@modelcontextprotocol/sdk@1.32.2` 作为唯一精确运行时依赖（ADR-0044）；`--mcp-config <path>` 提供严格 JSON 配置（8 服务器/32 参数/32 环境变量/64 KiB 上限），环境变量只透传白名单再加配置项（不把父进程秘密交给 server）。启动时握手、分页列全工具并快照进 `ToolRegistry`，名称 `mcp__<server>__<tool>`，每服务器最多 64 个工具、schema ≤16 KiB、描述 ≤1024 字符；`readOnly` 是操作者断言，不信任服务器 annotation，否则工具按 `process` 被 durability 门禁拒绝。调用受 Turn signal 与每服务器 timeout 约束，文本 ≤64 KiB、整体 ≤256 KiB、二进制只留大小；失败固定为 `mcp_tool_error` / `mcp_server_unavailable`，不重连不重试。CLI/TUI/app-server 共用该开关，`--fake` 与 scripted preview 明确拒绝。`verify-pack` 改为依赖 allowlist 断言 + 预取后离线重装，SBOM 列出运行时依赖。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、MCP 配置/适配器/CLI 测试（真实 SDK 对 fake stdio server）、`verify-pack` 与 SBOM 断言通过；未连接真实第三方 MCP server，未实现 HTTP transport。
>
> 第十八批「MCP Streamable HTTP transport」已落地（2026-11-04）：配置改为判别联合——`command`（stdio）或 `url`（HTTP）互斥；HTTP 端点必须是 `https:`，或仅对 loopback（`localhost`/`127.0.0.1`/`::1`）允许 `http:`，URL 不得带凭据或 fragment，`headers` 有名称/长度/CRLF 校验（≤16 条、值 ≤2048 字符）。适配器按 `kind` 选择 `StdioClientTransport` 或 `StreamableHTTPClientTransport`；HTTP 的 `fetch` 被包装为禁止重定向、不带 ambient credentials、按服务器 timeout 中止。含 HTTP 服务器的配置必须额外提供 `--allow-mcp-network`，缺失时 exit 2 + `mcp_network_not_allowed` 且不发出请求。stdio 与 HTTP 共用同一 catalog 快照、命名空间、`readOnly` 断言、输出上限与固定错误码。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、loopback fake MCP HTTP server 的握手/catalog/调用/header 透传、端点校验与同意门槛测试、`verify-pack` 通过；未连接真实远程 MCP server，未实现 OAuth 或 SSE resumption。
>
> 第十九批「MCP client-side 2020-12 校验」已落地（2026-11-04）：显式引入 `ajv@8.20.0`（不依赖 SDK 的传递依赖），用 `ajv/dist/2020.js` 在注册时为每个工具的 `inputSchema` 编译一次校验器；不启用类型强制、默认值、额外属性删除与 format 检查，避免改写模型实际写出的参数。schema 无法编译（不可解析 `$ref`、重复 `$id`、非法关键字）的工具**不注册**，而不是放行未经校验的调用；校验失败走既有 `tool_input_invalid`，不产生网络请求。`verify-pack` 依赖 allowlist 与 SBOM 同步增加 ajv。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、合法/缺字段/错类型/额外属性/无强制转换、坏 schema 跳过、HTTP 与 stdio 共用校验、`verify-pack` 与 SBOM 断言通过。
>
> 第二十批「MCP 工具白名单与只读 status」已落地（2026-11-04）：每个服务器可声明 `tools`（≤64 个名称、唯一、字符受限）；白名单外的工具不编译 schema、不注册，summary 增加 `skippedCount`。catalog 仍只在 invocation 打开时列一次，测试用请求日志断言 `tools/list` 恰好一次、多次调用不重新列举，因此同一 Thread 的后续 Turn 看到相同工具集合。新增 `nexora mcp status --config <path>`：不 spawn、不联网，只输出名称/kind/readOnly/timeout/白名单与 header/env 名称，绝不输出命令行、URL、环境值、header 值；`--config` 缺失 exit 2，未知子命令 exit 2，配置错误复用 `mcp_config_*` 固定码。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、白名单裁剪与跳过计数、单次 catalog 断言、status 输出不泄露命令/URL/机密、`verify-pack` 通过。
>
> 第二十一批「MCP policy 与 approval」已落地（2026-11-04）：MCP 工具声明 `backend: { kind: "mcp", revision: "mcp-<server>-v1" }`，canonical intent、approval 与 StepSnapshot 记录真实来源；CLI 非交互 resolver 从 `run-cli` 抽到 `cli/approval-policy.ts` 并可单测，只对内置只读工具与「backend 为 mcp 且 risk 为 read」自动批准，名字像 MCP 但 backend 不符的工具拿不到批准；非只读工具仍需 `dangerous-host-access` 且被 Tier P 门禁拒绝（approval 不能覆盖 durability）；`metadata-loss` 与 `apply_patch` 规则不变。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、approval resolver 全分支单测（内置读/MCP 读/伪 MCP/写与进程/apply_patch 后端/metadata-loss/取消）、MCP 工具 backend 断言、`verify-pack` 通过。
>
> 第二十二批「MCP 取消与故障隔离」已落地（2026-11-04）：Turn 的 `AbortSignal` 直接传给 `client.callTool`，SDK 因此向服务器发送 `notifications/cancelled` 并结束本地等待，客户端侧映射为 `mcp_request_cancelled`；取消不是故障，同一 server 的后续调用仍然成功。启动握手允许一次重试（间隔 200 ms，共两次），因为握手没有副作用；工具调用**不重试**——失败即把该 server 标记为本次 invocation 内不可用，后续调用直接返回 `mcp_server_unavailable`，避免重复执行可能已经产生的效果。fake server 增加 `die`/`sleep` 工具与一次性启动失败开关，测试用请求日志断言"启动两次、`tools/list` 一次"、"崩溃后 `call` 只出现一次"、"取消已送达服务器且会话仍可用"。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、重试/崩溃/取消三组 adapter 测试（真实 SDK 对 fake stdio server）、`verify-pack` 通过；未做 SSE resumption，未验证网络分区下的行为。
>
> 第二十三批「MCP SSE 断流恢复」已落地（2026-11-04）：Streamable HTTP 的响应流在结果到达前中断时，用 `Last-Event-ID` 发起同源 GET 续读，服务器重放的事件按原 request id 交给仍在等待的调用——是重放不是重发，请求体不会再发一次。重连预算写死为 2 次、250 ms 起、倍增、单次上限 1 s（SDK 默认 1 s 起、30 s 上限，对单次调用来说太长）。只有服务器已送出带 id 的事件才允许续读；没有 id 就既不续读也不重发，按超时失败。测试用本地 SSE 端点验证：续读后拿到重放结果且 `tools/call` 只出现一次；无 id 的流不会产生任何 GET；重试预算用尽时恢复次数恰为 2、调用以 `mcp_server_unavailable` 失败。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、三组续读测试（成功续读/不可续读/预算用尽）、`verify-pack` 通过；未对接真实支持 resumption 的第三方服务器。已知：SSE 规范只含 `id:` 的事件不会被派发，本 SDK 因此认不出纯 priming 事件（必须带 `data:`）；恢复失败时 SDK 不拒绝挂起请求，调用要等到自身超时才失败。
>
> 第二十四批「MCP 跨 invocation catalog 刷新」已落地（2026-11-04）：catalog 每个 invocation 重新列举、不缓存，服务器新增/删除/修改的工具在下一次运行生效。工具 `revision` 改为由契约派生（`mcp-<server>-<16 hex>`，输入是工具名与 `inputSchema`），不再固定为 `mcp-<server>-v1`——schema 变了就是另一个工具，canonical intent、approval 与 StepSnapshot 里记录的旧 revision 不再匹配，旧批准无法套用到新契约。每个 server 增加 `catalogRevision`（暴露工具 `[name, revision]` 集合的哈希，排序后计算，避免服务器重排 catalog 造成假变更），并在日志中按 server 记录。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、同一 catalog 的 revision 稳定性、schema 变化只影响该工具与 `catalogRevision`、新增工具在下一次 invocation 可见、白名单外工具不影响 `catalogRevision`、`verify-pack` 通过。未实现变更通知：变化不会打断进行中的 Step，只在下一个 invocation 以新 revision 出现。
>
> 第二十五批「MCP 配置迁入用户配置」已落地（2026-11-04）：配置契约升到 `schemaVersion: 2`，新增可选 `mcp.servers`，形状与 `--mcp-config` 文件相同、由同一个解析器校验；1 → 2 是只重述版本的迁移，版本 1 的文件在内存中迁移后照常读取，磁盘不被改写。`mcp` 只允许出现在用户层：项目层出现即 `CONFIG_POLICY_VIOLATION`（即使项目已信任），turn 层同样拒绝；`--mcp-config` 与用户配置同时存在时完全覆盖后者，不合并；`--allow-mcp-network` 仍只能来自命令行。`config read` 对 `mcp` 脱敏，只输出名称/kind/readOnly/timeout/白名单与环境变量、header 的**名称**；离线 `--fake` 路径根本不构建工具表，因此既不启动配置里的 server 也不因此报错。
>
> 本批本地验收（macOS，2026-11-04）：类型检查、v2 字段校验与幂等重解析、1→2 迁移、用户层生效/项目与 turn 层拒绝、`config read` 不泄露命令与值、用户配置启动 server、HTTP 仍需网络同意、显式文件覆盖、`--fake` 不启动、`verify-pack` 通过。
>
> 剩余：OS-crash 证据与发布门槛。
> 第二十六批「受控依赖集与多 Provider 地基」已落地（2026-11-05）：依赖政策从"零运行时依赖"改为**受控依赖集**（ADR-0026）：`package.json`、`scripts/release-metadata.mjs` 的 `runtimeDependencies` 与 ADR 三处必须逐项一致，新增 `openai@7.51.0` 与 `@anthropic-ai/sdk@1.5.0`（均 Apache-2.0）；`verify-pack` 新增**安装树逐包许可证断言**（104 个包，白名单 Apache-2.0/BSD-2/BSD-3/ISC/MIT/Unlicense），SBOM 与依赖集合一一对应。ADR-0039（零依赖 OpenAI Transport）标记 Superseded，新增 ADR-0045 记录 SDK 化的三种 transport kind、per-Turn 模型解析、配置 v3 与 TUI `/model` 选择器。实测代价：`node_modules` 242 MB → 307 MB（+65 MB）；我们自己的 tarball 仍是 671 KB，5 MiB / 20 MiB 门槛不受影响。
>
> 本批本地验收（macOS，2026-11-05）：类型检查、`verify:pack`（依赖 allowlist、许可证断言、SBOM、离线重装）通过；两个 SDK 可从包内解析并实例化。传输迁移、配置 v3、per-Turn 解析与 TUI 选择器尚未实现，按 ADR-0045 的批次表推进。

### 目标

补齐 OpenAI 能力和生产运维，进入 Alpha。

### 依赖

阶段 5。

### 交付

- OpenAI reasoning summary、Provider opaque state、image input、structured output。
- usage、cached tokens、service tier、request ID。
- retry budget 和错误分类。
- JSONC config layering、origin、trust、migration。
- CredentialProvider 和 OS keychain 结论。
- 本地结构化日志（自带 NDJSON，ADR-0041），以及覆盖日志、公开 JSONL、OTel 和 doctor bundle 的 audience-aware redaction；canonical storage 的已知凭据脱敏已在更早阶段启用。
- OTel traces/metrics opt-in。
- 完整 `nexora doctor`。
- npm pack、provenance 和 install smoke pipeline。
- config/protocol schema 生成。

### 测试

- 429、5xx、timeout、partial SSE。
- retry 不重复模型 Item 和工具副作用。
- config precedence property tests。
- untrusted project config 不提升权限。
- credential/log/doctor redaction。
- OTel exporter 不可用不影响 Agent。
- npm pack 三平台安装。
- 受保护的 live OpenAI smoke。

### Alpha 退出条件

- 内部团队可持续用于真实仓库。
- 无未解决的持久性、安全和协议 P0。
- OpenAI 主要 Agent 能力有 fixture contract tests。
- doctor 能定位常见安装、配置、凭据和存储问题。

---

## 阶段 7：MCP 与 Beta
> 第二十七批「Responses 传输迁移到 SDK」已落地（2026-11-05）：新增 `OpenAiResponsesSdkClient` 取代自实现传输，删除 `openai-responses-sse.ts` 与 `openai-responses-http-transport.ts`（约 730 行）。边界保持不变：请求体上限仍在 `JSON.stringify` 之前按节点计算，凭据每请求解析并校验 `Authorization` 值，`x-request-id` 与 `retry-after` 仍走白名单清洗，非 2xx 仍映射为 `http` 分类且 `maxRetries: 0`。三处实现随 SDK 换代：不跟随重定向改用 `fetch(redirect: "manual")`（`error` 会把 3xx 变成可重试失败）、原始帧上限改为事件上限、坏 JSON 帧从 `protocol/invalid_openai_event` 变为可重试的 `transport`（此时尚无 item 产出，重试安全）。
>
> 本批本地验收（macOS，2026-11-05）：类型检查、42 个客户端行为测试、16 个 wire 契约测试、`test/adapters/model` + `test/transports` + `test/cli` 共 268 个测试通过；事件映射的 42 个测试未改动即通过。未执行 live API。

### 目标

证明统一工具、安全、持久化和 Context 抽象可以承载外部工具生态。

### 依赖

阶段 6；ToolRouter、CoreEvent 和 approval API 已冻结候选。

### 交付

- 官方 MCP TypeScript SDK v2 adapter。
- stdio transport。
- Streamable HTTP。
- required/optional server。
- startup/tool timeout。
- catalog snapshot 和 revision。
- Ajv 2020 schema validation。
- namespace 和 collision policy。
- MCP policy/approval。
- output cap、cancel、故障隔离（不重连）与握手重试。
- MCP doctor/status。
- MCP OAuth（ADR-0048，Proposed）：**已在 loopback 假服务器上实现并通过测试，真实授权服务器与真实浏览器流程未验证**。HTTP 传输的授权码 + PKCE 授权，`nexora mcp login/logout <server>` 与运行时分离（`logout` 仅清除本地凭据，不撤销 token），token 文件 + 跨进程锁，固定码 `mcp_auth_required` / `mcp_scope_insufficient` / `mcp_oauth_failed`；`client_credentials`/`private_key_jwt` 与 Client ID Metadata Document 列为后续阶段。接受（Accepted）前需完成 ADR-0048「真实环境验收清单」并修订 ADR-0017 / TECHNICAL_DESIGN §14.2。
> 第二十八批「配置 v3 与 ProviderRegistry」已落地（2026-11-05）：配置契约升到 `schemaVersion: 3`，新增 `model: {provider, id}` 与 `providers`（kind/baseUrl/credential/models/discovery）；2 → 3 迁移把 `provider` + `modelName` 折叠成 `model`，残缺的一半保留不丢。`provider`/`modelName` 保留为 `model` 的投影，既有消费者零改动；origin 按选择的两半分别归属，`openai_model_required` 规则仍然有效。`providers` 只允许用户层，项目层即 `CONFIG_POLICY_VIOLATION`，`turn` 层只允许 `model`。新增 `application/model/provider-registry.ts`：按 kind 给能力预设，模型描述符只能收窄；未实现的 kind 报 `provider_kind_unavailable`，未知 provider 报 `provider_unknown`，不会静默退回 OpenAI。`config read` 不打印 baseUrl。
>
> 本批本地验收（macOS，2026-11-05）：类型检查、v3 校验与幂等重解析、2 → 3 迁移、origin 归属、项目/turn 层拒绝、registry 解析与能力收窄、运行期 kind/unknown 错误码、`config read` 脱敏、完整 `pnpm check`（144 文件，1777 passed）与 `verify:pack` 通过。per-Turn 解析、chat/anthropic 适配器与 TUI 选择器仍未实现。
> 第二十九批「per-Turn 模型解析」已落地（2026-11-05）：`AgentClient` 接受 `resolveModelProvider`，`configOverrides.model` 让单个 Turn 换模型；解析发生在任何能力判断之前，因此带图 Turn 用**将要运行**的模型检查 `imageInput`。快照与 `nexora.turn` span 改读该 Turn 的模型（此前会记录打开时的模型，这是个真实缺陷），既有的 `isModelSwitch` 与 `compactOnModelSwitch` 因此生效；sampling revision 也纳入所选模型。没有 resolver 时收到切换请求报 `model_switch_unavailable`。CLI 侧由 `ProviderRuntime.resolveModelProvider` 提供，复用同一份凭据与测试 seam。
>
> 本批本地验收（macOS，2026-11-05）：类型检查、切换后快照记录新模型、切换后按新模型拒绝图片、无 resolver 时的固定错误码、runtime resolver 的 `provider_unknown`、完整 `pnpm check`（144 文件）与 `verify:pack` 通过。未实现按模型重算 token 预算，未接 chat/anthropic 适配器与 TUI 选择器。
> 第三十批「openai-chat 适配器」已落地（2026-11-05）：新增 `OpenAiChatModelProvider`，把 `chat.completions` 的流式响应映射到同一套 neutral event（文本 delta/done、按 index 聚合的工具调用、usage、`finish_reason: length` → `incomplete`）；请求侧把 fragments 变 system/user 消息、工具调用变 `tool_calls`、工具结果变 `role: "tool"`、图片变 `image_url` 的 data URL、结构化输出变 `response_format.json_schema`。线协议无法表达的内容（reasoning summary、opaque state）被丢弃而非近似，适配器拒绝声明 `providerOpaqueState`。`OpenAiChatSdkClient` 与 Responses 一样固定 `maxRetries: 0`、`redirect: "manual"`、`credentials: "omit"`。
>
> 本批本地验收（macOS，2026-11-05）：类型检查、7 个映射测试（文本/工具分片/截断/错误分类/请求构造/能力开关）、2 个 loopback wire 测试（SSE 成功路径与 400 失败路径）、runtime 复用（ChatCompletions 进入 `resolveModelProvider` 与初始装配）、完整 `pnpm check`（146 文件，1790 passed）与 `verify:pack` 通过。未对接真实 DeepSeek 或 Ollama，未做 per-provider 凭据。
> 第三十一批「anthropic-messages 适配器」已落地（2026-11-05）：新增 `AnthropicMessagesModelProvider`，把 Messages 流式事件映射到同一套 neutral event；带 signature 的 thinking block 变成可重放的 `provider_opaque_state`（`anthropic:messages` / payloadVersion 1），无 signature 的丢弃；`structuredOutput` 默认 false 且拒绝开启；`baseUrl` 为站点根（SDK 自拼 `/v1/messages`）。同批把 Responses 的跨 provider opaque 处理从抛错改为丢弃——切模型后重放对方未签发的 payload 会被 API 拒绝，让 Turn 失败比丢续接提示更糟，ADR 原本写的就是丢弃。`createAnthropicMessagesStreamClient` 作为测试 seam 与 `resolveModelProvider` 共用。
>
> 本批本地验收（macOS，2026-11-05）：类型检查、7 个映射测试（文本/工具/thinking+signature/无 signature 丢弃/max_tokens/错误分类/请求构造）、1 个 loopback wire 测试（真实 SSE、`/v1/messages`、密钥随行）、runtime 装配与 per-Turn 复用、跨 provider opaque 丢弃、完整 `pnpm check`（148 文件，1798 passed）与 `verify:pack` 通过。未对接真实 Anthropic API。
> 第三十二批「TUI /model 选择器」已落地（2026-11-05）：`/model` 打开选择器（j/k、Enter、Esc），行内给出 `provider / model · kind · 能力提示 · 无凭据`；`/model <id>`、`/model @provider <id>`、`/provider` 为快捷形式。切换仅作用于之后提交的 Turn——`TuiSession` 保存选择并在 `submit` 时作为 `configOverrides.model` 交给 `AgentClient`，状态栏显示当前模型。选择器数据由 `buildTuiModels` 从配置展开，没有模型清单的 provider 也会贡献当前模型。
>
> 本批本地验收（macOS，2026-11-05）：类型检查、4 个 session 测试（打开/移动/确认、选择只作用于下一个 Turn、未知模型与无凭据行被拒、非命令文本按 prompt 处理）、1 个渲染测试（行内容与状态栏）、既有 67 个 TUI 测试与完整 `pnpm check`（148 文件，1803 passed）+ `verify:pack` 通过。无凭据行暂不可达（per-provider 凭据在 P8），TUI 交互未在真实终端手工验证。
> 第三十三批「per-provider 凭据」已落地（2026-11-05）：`CredentialRef` 从 `"openai"` 扩成 provider 名，`SafeCredentialProvider` 按 ref 读 `<PROVIDER>_API_KEY` 并接受配置里的变量名覆盖；keychain 条目改为 `-a <provider>`，切换 provider 不会读到别人的密钥（仍需 `NEXORA_KEYCHAIN=1`）。`provider-runtime` 在所有 kind 与 per-Turn resolver 上都用解析出的 provider 作为 ref。`nexora auth status` 按配置列出每个 provider 的状态与变量名；TUI 的 `/model` 行改用真实 status 判断可选性——只有确定缺失才标 `no credential`。
>
> 未做 `auth login/logout`：向 `security` 传密钥的唯一非交互方式是 argv（`ps` 可见），交互式提示又无法从 CLI 驱动；写入仍由用户用提示式 `security add-generic-password -U -s nexora -a <provider> -w` 完成。
>
> 本批本地验收（macOS，2026-11-05）：类型检查、per-ref 环境变量与配置名覆盖、keychain 按 provider 查条目、畸形 ref 拒绝、`auth status` 多 provider 输出、完整 `pnpm check`（148 文件，1805 passed）与 `verify:pack` 通过。未在真实 keychain 条目与真实厂商上验证。
> 第三十四批「可组合状态行」已落地（2026-11-05）：配置新增 `tui.statusLine`，按顺序列出底栏字段（`run-state`/`model`/`provider`/`context-used`/`context-window-size`/`used-tokens`/`input-tokens`/`output-tokens`/`status`/`durability`/`projection`/`thread-id`），默认仍是 `["run-state","model"]`；未知、重复或空列表一律 `CONFIG_INVALID`（与 Codex 忽略错名不同，这里选择拒绝，避免拼写错误静默消失）。取值未知的字段会**跳过**而不是显示 `n/a`，避免底栏被占位符填满；按键提示始终排在最后，模态状态（审批/选择器）仍独占底栏。
>
> 本批本地验收（macOS，2026-11-05）：类型检查、schema 接受/拒绝用例与幂等重解析、12 个字段的格式化结果、未知取值跳过、运行态 spinner、自定义顺序的渲染帧、完整 `pnpm check`（149 文件，1819 passed）与 `verify:pack` 通过。

> 第三十五批「DeepSeek thinking 续接与文件列举边界」已落地（2026-11-06）：真机复现并修掉 `list_files` 之后的下一次采样 400。根因有两条且报错文案都指向"reasoning_content 必须回传"：(1) 同一条响应被拆成"文本 assistant 消息 + 工具调用 assistant 消息"两条连续 assistant 消息；(2) 工具调用消息缺少厂商的 `reasoning_content`，而我们的工具调用 id 是 canonical id，服务端无法按 id 找回它缓存过的思维链。修法：chat 适配器把文本与工具调用合并成一条消息、把 `reasoning_content`（含空串）写成 `provider_opaque_state`（`openai-chat:<provider>:reasoning-content:v1`，payloadVersion 1）并在下一请求挂回承载工具调用的那条消息；`openai-chat` 因此改为声明 `providerOpaqueState`，跨 provider 的 opaque 项在 `AgentClient.#material` 构造快照窗口时就被排除。同时修文件工具：遍历中遇到的 symlink 条目跳过而不是让整次列举失败（pnpm/monorepo 工作区满是链接），条目/字节上限从"报错"改为"返回部分结果 + `truncated: true`"，`search_text` 仍要求完整覆盖。
>
> 本批本地验收（macOS，2026-11-06）：`pnpm check`（149 文件，1828 passed / 5 skipped）与 `verify:pack` 通过；用 DeepSeek 真机跑通 `exec` 的两步工具往返（usage 440 → 937 tokens，工具成功、最终文本正常），并确认顶层 `list_files` 在 `node_modules` 上返回 `truncated: true` 后模型自行收窄到 `maxDepth: 1`。未重跑 Linux/Windows，未做长会话下的 reasoning 体积压测。

### 测试

- 恶意/无效 schema。
- 巨大 catalog 和 output。
- server crash、hang、invalid JSON。
- cancellation。
- name collision。
- catalog 在 Step 中保持稳定。
- annotation 不被盲信。
- fake MCP server e2e。

### Beta 退出条件

- MCP 不绕过 ToolRouter、policy、approval、journal 和 redaction。
- MCP server 故障不破坏 Thread actor。
- catalog/schema/output 有硬上限。
- required/optional server 行为可预测。

---

## 阶段 8：RC 与 1.0

### 目标

冻结兼容面，完成安全、恢复、性能和发布验证。

### 依赖

阶段 7。若 MCP 未达到门槛，可从 1.0 stable 范围移除，但不能降低核心质量。

### 交付

- JSONL v1 stable。
- CLI flags 和 exit codes stable。
- app-server 继续保持 experimental，不纳入 1.0 稳定兼容面；后续通过独立 ADR 决定何时提升为 stable v1。
- storage/config migration 和 rollback。
- 对阶段 0 Threat Model 的 1.0 最终复审和安全评估。
- Sandbox boundary 文档。
- Recovery runbook。
- 发布和回滚流程。
- npm provenance、SBOM 和支持矩阵。
- benchmark baseline。
- known limitations。

### 测试

- macOS/Linux/Windows 的 Node 22.13.1 最低版本矩阵和当前 LTS 完整矩阵。
- 前两版本 storage/config fixture 升级。
- 长时间 soak。
- crash/fault matrix。
- 大型仓库和长 Thread。
- clean machine install。
- TUI/exec/app-server parity。
- dependency、license 和 security scan。
- RC 真实使用周期。

### 1.0 退出条件

- 零未解决 P0/P1 durability、安全和协议问题。
- migration 与 rollback 演练完成。
- package provenance 可验证。
- 所有公开兼容面有 golden fixture。
- 安装、运行、恢复、升级和卸载在支持平台可复现。

---

## 阶段 9：1.0 后增强

建议顺序：

1. 第二 Provider，用真实实现验证 Provider 抽象。
2. Skills，作为受限 Context 内容。
3. out-of-process Plugins。
4. native sandbox helper。
5. PTY 和长进程 session tool。
6. app-server daemon/HTTP。
7. 多 Agent。
8. 远程执行和云同步。

每项增强必须复用现有：

- Thread actor。
- Command/Event。
- StepSnapshot。
- ToolRouter。
- policy/approval。
- journal/reducer。
- ContextFragment。
- cancellation tree。
- observability。

## 3. 跨阶段测试矩阵

| 测试 | 每个 PR | Nightly | Release |
| --- | ---: | ---: | ---: |
| Unit/Property | 是 | 是 | 是 |
| OpenAI fixtures | 是 | 是 | 是 |
| JSONL replay/recovery | 是 | 是 | 是 |
| SQLite migration/rebuild | 是 | 是 | 是 |
| Process cancellation | 核心场景 | 全矩阵 | 全矩阵 |
| File/Patch security | 是 | 是 | 是 |
| TUI snapshots | 是 | 是 | 是 |
| JSONL/App-server contract | 是 | 是 | 是 |
| npm pack/install | Linux 主矩阵 | 三平台 | 三平台全矩阵 |
| Crash fault injection | 关键窗口 | 全窗口 | 全窗口 |
| Live OpenAI | 否 | 可选 | RC 受保护执行 |
| MCP malicious fixtures | 阶段 7 后 | 是 | 是 |
| Soak/Performance | 否 | 是 | 是 |

## 4. 风险处置优先级

任何阶段发现以下问题时，应停止新增功能并先修复：

1. durability barrier 后仍丢失记录。
2. 同一副作用被自动执行两次。
3. 自有 file backend 越过授权路径，或未经 policy/approval 执行命令。
4. secret 进入日志、公开 JSONL 或诊断包；已知凭据字段未经脱敏进入 canonical session storage。
5. cancellation 后仍有未知后台进程长期运行。
6. SQLite 投影领先 journal。
7. Context 或队列无界增长。
8. 公共 JSONL 输出被日志污染。
9. migration 破坏旧会话。
10. TUI 与 headless 使用不同业务路径。
