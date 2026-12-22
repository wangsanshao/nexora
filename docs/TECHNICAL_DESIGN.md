# Nexora 生产级 Coding Agent CLI 技术方案

> 状态：规划阶段；阶段 2 最小闭环已完成
>
> 当前实施状态：`StepSnapshot` actor 原子 capture/replay revalidation、canonical hash producer/verification、Provider-neutral request/event、bounded response collector/completion gate、canonical tool/opaque records、ContextManager、ToolRegistry/ToolRouter snapshot、Zod 工具输入校验、无副作用 fake `read_file`、deterministic scheduler、Actor/TurnTask model-tool loop、OpenAI Responses fixture adapter、最小 JSONL journal/state directory、machine-readable public draft DTO 与开发版 `nexora exec --fake` 均已实现。阶段 2 仍不是 Alpha；真实文件/进程/网络副作用、production durability barrier、完整 recovery 与稳定 public JSONL 留后续阶段。
>
> 本文档描述 Nexora 的目标架构和 1.0 技术边界。实现阶段和退出条件见 [ROADMAP.md](./ROADMAP.md)，关键架构决策见 [ADR_INDEX.md](./ADR_INDEX.md)。

## 1. 背景与目标

Nexora 是一个面向开发者本地代码库的通用 Coding Agent CLI。它通过 npm 分发，使用 Node.js 和 TypeScript 实现，支持交互式终端和自动化执行。

Nexora 会参考 Codex 的整体 Agent 设计，包括 Thread/Turn/Item、模型—工具循环、上下文治理、工具路由、会话恢复、审批和扩展边界；但不会机械翻译 Rust 代码，也不会复制为其他官方客户端和历史兼容形成的复杂度。

### 1.1 产品目标

Nexora 1.0 应具备：

1. 理解、检索和修改本地代码库。
2. 执行命令、测试和构建，并流式展示过程。
3. 以可靠的多步循环完成 `模型 → 工具 → 模型` 任务。
4. 支持 Thread 持久化、恢复、归档和上下文压缩。
5. 对文件修改、命令和外部工具实施统一权限和审批。
6. 同时支持 Ink TUI、headless exec 和版本化 JSONL 输出。
7. 首发完整支持 OpenAI，同时保留可验证的 Provider 扩展边界。
8. 支持 macOS、Linux 和 Windows。
9. 具有可诊断、可测试、可迁移和可安全发布的工程体系。

### 1.2 非目标

以下能力不阻塞 1.0：

- 多 Agent 协作。
- 云端同步和远程执行。
- IDE 插件。
- 完整终端模拟器和 PTY pane。
- 第二个模型 Provider。
- 任意进程内 JavaScript 插件。
- 插件市场。
- 完整 Skills 生态。
- 自研 Node 原生 OS sandbox。
- 自动 git commit、push 或发布。
- 对外部副作用提供严格的 exactly-once 保证。

最小模型—工具循环只是验证核心架构的阶段性里程碑，不代表产品完成。

## 2. 质量属性

| 属性 | 目标 |
| --- | --- |
| 一致性 | 同一 Thread 的命令、状态和持久化记录由单 actor 定序 |
| 持久性 | 在声明支持的故障模型内，durability barrier 成功后不得丢失已确认记录 |
| 可恢复性 | 尾部半写 JSONL 可安全截断；中间损坏停止恢复并报告 |
| 工具配对 | 任意合法 durable prefix 中每个已接受 tool call 至多一个 terminal output；writer 健康且批次成功收敛时恰好一个 |
| 副作用安全 | 模型 response 未完整结束时不执行工具；call 未落盘时不执行副作用 |
| 取消 | interrupt 贯穿模型、审批、工具、子进程、MCP 和 retry |
| 有界资源 | 队列、工具输出、上下文 fragment、文件扫描和 MCP catalog 有硬上限 |
| 隐私 | 日志、遥测、公开 JSONL 和诊断包默认不记录 prompt、文件正文、工具参数/输出和凭据；会话存储按恢复需要保存受保护内容 |
| 跨平台 | 领域语义一致，平台执行差异集中在 adapter |
| 可演进 | 公共协议、配置和存储格式均版本化并有迁移策略 |

## 3. 架构红线

1. Provider SDK 类型不得进入核心领域模型。
2. TUI 不得直接调用 Thread、ToolRouter 或 Provider。
3. SQLite 不得成为事实源。
4. 工具不得自行写 journal 或直接向 UI 发事件。
5. 所有副作用必须经过 `schema → canonical intent → policy → approval → executionStarted append + durability barrier → backend execution → terminal output append + durability barrier`。
6. 模型流未完整完成时不得执行该 response 中的工具。
7. 状态未知的副作用不得自动重试。
8. 路径检查、命令分类和审批不得宣传为 OS sandbox。
9. 所有队列、输出和模型上下文必须有硬上限。
10. 不为架构形式提前拆出大量公共 npm 包。
11. JSONL 模式的 stdout 不得混入日志和人类提示。
12. 不允许任意插件代码加载到 Nexora 主进程。
13. 不建设通用 CQRS/event-sourcing 框架，只实现 Agent Thread 需要的具体 journal 和 reducer。

## 4. 技术选型

### 4.1 工程基线

| 领域 | 推荐方案 | 说明 |
| --- | --- | --- |
| Runtime | Node.js >= 22.13.1 | 以 22.13.1 为最低兼容版本，同时持续验证当前 LTS |
| 语言 | TypeScript strict | ESM-only、`NodeNext`、严格空值和索引检查 |
| TypeScript 版本 | 当前稳定 TypeScript 7 | 阶段 0 验证生态兼容；必要时临时回退 TS 6，不改变架构 |
| Workspace | pnpm 11 | 固定当前支持的 major 和精确版本，后续 major 按升级策略评估 |
| CLI 参数 | Commander | 只负责参数、帮助、校验和命令分发 |
| TUI | Ink + React | 适合流式事件、审批、diff 和组件化演进 |
| 内部 Schema | Zod 4 | 类型推导、运行时校验和 JSON Schema 生成 |
| 外部 Schema | Ajv 2020 | 验证 MCP 等外部 JSON Schema，避免强制转换为 Zod |
| 模型 | 官方 OpenAI SDK | 仅存在于 OpenAI adapter |
| 子进程 | Execa | 统一 AbortSignal、流式输出和跨平台行为 |
| 持久化 | JSONL + SQLite | JSONL 是事实源，SQLite 是可重建投影 |
| SQLite 驱动 | 阶段 0 六格比较后选择 `node:sqlite`，见 ADR-0018 | 同步连接由单 worker 独占；只使用 Node 22.13.1 已验证的窄 API |
| 配置 | JSONC | 注释、尾逗号、Schema 和来源诊断较自然 |
| 日志 | 自带 NDJSON（ADR-0041） | 本地结构化日志，保持零运行依赖；stdout 与协议输出隔离 |
| 遥测 | OpenTelemetry traces/metrics | opt-in；不以 OTel Logs 作为首发日志底座 |
| 测试 | Vitest + fast-check | 单元、集成、快照、性质和故障注入测试 |
| 构建 | `tsc -b` | 首版不 bundling，减少 worker/native addon/动态加载问题 |
| 发布 | npm OIDC + provenance | 不保存长期 npm token |

### 4.2 阶段 0 必须验证的选型

1. 比较 `better-sqlite3` 与最低支持版本可用的 `node:sqlite` 能力，验证 Node 22.13.1 和当前 LTS 下的 worker、`npm pack`、目标平台安装、迁移和关闭行为；若选择原生 addon，它是正式安装前置条件，安装失败时明确失败而非虚假宣称运行时降级。
2. Ink 在 Node 22.13.1 和当前 LTS 的 ESM、终端 resize、Ctrl+C、CJK 和非 TTY 下的表现。
3. OpenAI Responses 流式事件、工具调用、reasoning summary/opaque state、usage、abort 和 retry。
4. Execa 对 timeout、进程树和 Windows 的取消行为。
5. Thread 跨进程 exclusive lock、fencing generation、heartbeat 和 stale recovery。
6. Patch 的编码、换行、symlink、preimage hash 和回滚策略。
7. OS keychain 库在 Node 22.13.1 和当前 LTS 下的三平台兼容性。
8. npm 包名 `nexora` 是否可用；不可用时使用 scoped package，命令仍为 `nexora`。

## 5. 仓库和模块结构

首版只发布一个公开包，另设 private testkit：

```text
nexora/
├── packages/
│   ├── nexora/                  # 唯一公开 npm 包
│   └── testkit/                 # 私有 fake、fixture 和 fault injection
├── docs/
├── scripts/
└── .github/
```

`packages/nexora/src`：

```text
src/
├── bin/                         # 极薄 npm bin 入口
├── bootstrap/                   # 唯一 composition root
├── domain/                      # 稳定领域类型、状态机、纯 reducer
├── application/
│   ├── actor/                   # supervisor、mailbox、Thread actor
│   ├── agent/                   # 模型—工具循环
│   ├── context/
│   ├── tools/
│   ├── policy/
│   └── recovery/
├── ports/                       # Model、Journal、Projection、Execution 等接口
├── adapters/
│   ├── model/openai/
│   ├── persistence/jsonl/
│   ├── persistence/sqlite/
│   ├── process/execa/
│   ├── filesystem/node/
│   ├── telemetry/
│   └── mcp/
├── protocol/
│   ├── jsonl/v1/                # 稳定公开 JSONL DTO 与 Schema
│   └── app-server/experimental/ # 实验性 JSON-RPC DTO 与 Schema
├── client/                      # TUI/headless 共用 AgentClient
├── transports/
│   ├── in-process/
│   └── stdio-jsonrpc/
├── cli/
├── exec/
└── tui/
```

### 5.1 依赖方向

```text
domain ← ports ← application ← adapters/client/transports ← cli/exec/tui/bootstrap
```

约束：

- `domain` 不导入 OpenAI、Ink、SQLite、Commander 或任何日志实现。
- `application` 只依赖 domain 和 ports。
- adapters 之间不互相依赖。
- `tui` 只能依赖 `client` 和稳定的公共事件投影。
- 稳定 JSONL 与实验性 app-server 使用不同版本空间和 export path。
- 只有 `bootstrap/create-app.ts` 同时导入 application 和具体 adapters。
- 不引入 DI container，使用显式 factory 和构造参数。

### 5.2 公共 API

首版只公开：

```text
nexora                              # bin
nexora/jsonl/v1                     # 稳定 JSONL DTO 和 Schema
nexora/app-server/experimental      # 实验性 app-server DTO
nexora/client                       # 稳定 AgentClient
```

Thread actor、ToolRouter、journal、OpenAI adapter 和 persistence worker 均为内部实现。

## 6. 核心领域模型

### 6.1 Thread、Turn、Sampling Step、Item

- **Thread**：长期会话、配置基线和串行 actor。
- **Turn**：一次完整用户意图。同一 Thread 同时最多一个 active Turn。
- **Sampling Step**：一次模型请求，以及由该请求产生的工具执行阶段。一个 Turn 可以包含多个 Step。
- **Item**：用户消息、Agent 消息、reasoning summary、命令、文件变更、审批等产品对象。

```ts
interface Thread {
  id: string;
  lifecycle: "active" | "archived";
  activeTurnId: string | null;
  createdAt: string;
  archivedAt: string | null;
  configRevision: string;
  lastRecordSequence: number;
}

interface Turn {
  id: string;
  threadId: string;
  recoveredFromTurnId?: string;
  status:
    | "queued"
    | "preparing"
    | "sampling"
    | "executing_tools"
    | "awaiting_approval"
    | "compacting"
    | "completed"
    | "failed"
    | "interrupted"
    | "recoverable";
}
```

`active`/`archived` 是可重放的持久生命周期；`loading`/`idle`/`running`/`stopped`/`faulted` 是独立的 actor runtime 状态，不进入 Thread reducer，也不会因 actor 停止或故障而自动改变持久生命周期。详见 ADR-0002。

### 6.2 Thread Actor

每个已加载 Thread 拥有：

- 一个有界 command mailbox。
- 一个 actor loop。
- 至多一个 active Turn。
- 一个 event hub。
- 一个 journal writer handle。

所有 Thread 状态写入由 actor 串行执行。actor 收到 `turn.start` 后启动一个受监督的 Turn orchestration task，然后立即继续消费 mailbox，因此 interrupt、steer 和 approval response 不会被长时间模型或工具调用阻塞。orchestration task 不得直接修改 Thread 状态或写 journal；开始下一次 sampling 时，Turn task 只向 mailbox 提交 Step ID/ordinal，并等待 actor 返回已提交的 Snapshot。模型流、工具和持久化 worker 的完成结果也必须重新投递给 actor，由 actor 定序和提交。外部调用者不能伪造 sampling lifecycle command；actor 和 supervisor 都会拒绝这类命令。

只有 actor 拥有可变 Thread/Turn state、record sequence 和对 journal 的提交权。捕获时，actor 在单一 mailbox 定序点读取一次 detached/frozen state view 和 `Clock`，再同步调用注入的 `MaterialSource`。该 source 必须是无 I/O、无 `await` 的纯材料函数，只能提供非权威的 model、tools、environment、context 与 policy 材料；它不能提供最终 `StepSnapshot`、`configRevision` 或 consumed steer。ID、时间、配置 revision、consumed steer 及其顺序由 actor/state 权威注入，source 提供的 hash 现阶段只透传，不代表已完成 canonical hash 计算或校验。`MaterialSource` 是正式 ContextManager/ToolRegistry 落地前的过渡边界，不得将其描述为二者的正式实现。

后台 task 只持有不可变 StepSnapshot、AbortSignal 和 ports。Node.js 是单线程并不代表没有竞态；每个 `await` 都会允许其他任务进入，因此不能让 `runTurn()` 阻塞 actor loop，也不能让后台 Promise 绕过 actor 单写者原则。

### 6.3 StepSnapshot

一次 sampling 使用不可变快照：

```ts
interface StepSnapshot {
  id: string;
  capturedAt: string;
  model: {
    provider: string;
    model: string;
    capabilities: ModelCapabilities;
    opaqueStateCompatibilityKey: string | null;
    parameters: JsonObject;
    outputSchema: JsonObject | null;
  };
  tools: {
    catalogRevision: string;
    visibleSpecsHash: string;
    entries: readonly ResolvedToolRef[];
    visibleSpecs: readonly CapturedToolSpec[];
  };
  environment: {
    cwd: string;
    workspaceRoots: readonly string[];
    platform: NodeJS.Platform;
    shell: string;
    gitHead: string | null;
  };
  context: {
    windowId: string;
    itemIds: readonly string[];
    consumedSteerItemIds: readonly string[];
    fragments: readonly CapturedContextFragment[];
    estimatedTokens: number;
    compactionCheckpointId: string | null;
  };
  configRevision: string;
  policyRevision: string;
}
```

`context.itemIds` 是本次 request-visible 的有序 ModelItem IDs；正式的 provider/`opaqueStateCompatibilityKey` compatibility filtering 仍由后续 ContextManager/ToolRegistry 实现。未来 canonical history 仍保留不兼容 opaque item，但捕获本次 context 时必须排除。`consumedSteerItemIds` 与 `fragments` 是数组，checkpoint 使用显式 nullable 字段；`ModelRequest.input` 必须与 `itemIds` 完全同序。

Snapshot 中不保存 API key、handler、AbortController、数据库连接或 MCP client 对象。Thread actor 已在 sampling 边界捕获 Snapshot：它从同步 `MaterialSource` 获得非权威纯材料，注入 actor/state 权威字段，并用同一条 `samplingStep.started` DurableRecord 原子保存完整 Snapshot、SamplingStep 创建事实和 consumed steer；不另写 `stepCaptured` 记录。只有 append acknowledgment 成功后，actor 才向 Turn task 返回 detached、deep-frozen Snapshot。捕获失败或 append 失败都不会暴露一个已开始但未提交的 Step。

Snapshot 的 runtime capture limits 用于当前进程的捕获预算；storage schema v1 ceiling 则是稳定的 decode hard cap，replay 不得从当前 runtime 配置推导它。若要以 breaking 方式收紧已发布 v1 可接受范围，必须通过新的 storage schema 或显式 migration，而不能让相同持久化记录随本次运行配置不同而忽然无法解码。

Journal 的 raw clone 只保证存储隔离，不携带 validated identity。Reducer 对 `samplingStep.started` 调用 `parseStoredStepSnapshot`，重新验证并冻结 Snapshot，同时校验 Step ID、consumed steer、config revision、context refs 与顺序；`ThreadState` 和 `ProjectionStore` 的 clone 也会 rehydrate validated/frozen identity。因此 replay 恢复的是重新验证后的领域值，而不是信任反序列化对象或进程内 `WeakSet` 标记。CoreEvent 投影不包含完整 Snapshot。

ModelRequest 只能使用 Snapshot 内的 visible specs、captured fragments 和不可变 ModelItem 引用，不得重新读取最新配置、策略或 registry。`visibleSpecsHash` 与 fragment `contentHash` 由 canonical hash producer 生成并在 Snapshot parse/replay 时验证。已知 credential 字段 guard 不是任意 secret scanner；未来 credential reference 必须使用不能承载 secret value 的专用类型。详见 ADR-0007。

### 6.4 四类数据

#### ModelItem

Provider-neutral 的模型 transcript：

- `user_message`
- `assistant_message`
- `reasoning_summary`：Provider 允许面向用户展示的推理摘要。
- `provider_opaque_state`：为同一 Provider 续接工具回合所需的加密或不透明状态，只能由对应 adapter 解释。
- `tool_call`
- `tool_output`
- `compaction_summary`
- `context_fragment`

Nexora 自己生成稳定 `itemId`，Provider 的 ID 另存为映射字段。Nexora 不请求、持久化或公开原始 chain-of-thought。`reasoning_summary` 只表示 Provider 明确允许展示的摘要。

当前 request/event 基础合同中的 `provider_opaque_state` envelope 明确包含 `providerItemId`、`provider`、`compatibilityKey`、`payloadVersion` 和 JSON-safe `payload`。Bounded response collector 使用 `ModelRequestLimits.outputJson` 对 payload 的深度、数组项数、对象字段数、字符串 UTF-8 字节、节点数和总序列化字节执行严格校验，再复制并冻结；同时以按 `maxEventBytes` 提前终止的 walker 精确计算完整 opaque event envelope 的 JSON UTF-8 字节，并施加单项、数量和累计字节硬上限，不构造完整 event JSON 字符串或同等大小 byte array。`outputJson` 当前只约束 opaque payload，不代表未来完整 structured-output 产品面。Canonical opaque ModelItem、DurableRecord 与 replay 已实现；它作为敏感会话数据进入受保护存储，但不能进入日志、machine-readable public DTO、TUI 或跨 Provider request；切换 Provider 时 canonical item 保留到 Thread retention/delete，ContextManager 对不兼容 opaque item fail closed，后续 context selection 可在 request-visible context 中排除它并通过不含 payload 的能力降级事件说明。详见 ADR-0033。

#### AgentItem

面向产品展示：

- `userMessage`
- `agentMessage`
- `reasoningSummary`
- `commandExecution`
- `fileChange`
- `approval`
- `mcpToolCall`
- `diagnostic`

AgentItem 是 reducer 生成的当前投影，不直接作为事实源。

#### DurableRecord

记录：

- Thread/Turn/Step 生命周期。
- 接受的状态变更命令。
- ModelItem append。
- AgentItem 生命周期。
- approval requested/resolved。
- tool execution started/output。
- compaction checkpoint。
- usage、terminal error、recovery repair。

不会把每个 token delta 写入 canonical journal。

#### CoreEvent

实时事件既包括 durable 生命周期，也包括 ephemeral delta：

- `agentMessage.delta`
- `reasoningSummary.delta`
- `command.outputDelta`
- `item.started/updated/completed`
- `turn.started/completed/failed/interrupted`
- `approval.requested`
- `diagnostic.warning`

数据流必须分开：`DurableRecord → reducer → ThreadState/AgentItem`；`DurableRecord → 独立 CoreEvent projector`；`runtime delta → CoreEvent`；随后再由显式 audience projector 把 internal CoreEvent、ThreadState 或 AgentItem 投影为各 audience DTO。Reducer 不输出 CoreEvent；CoreEvent 始终是 internal 类型。开发版 machine-readable public DTO、未来稳定 public JSONL 以及日志/OTel 使用独立字段 allowlist；不得直接序列化 DurableRecord 或 internal CoreEvent。详见 ADR-0034。

### 6.5 Envelope 与顺序

```ts
type ActivityRef =
  | { type: "command"; id: string }
  | { type: "event"; id: string }
  | { type: "record"; id: string };

interface CommandEnvelope<C> {
  schemaVersion: 1;
  commandId: string;
  threadId: string;
  turnId?: string;
  activitySequence: number;
  issuedAt: string;
  causationId: ActivityRef | null;
  correlationId: string;
  command: C;
}

interface EventEnvelope<E> {
  schemaVersion: 1;
  eventId: string;
  threadId: string;
  turnId?: string;
  itemId?: string;
  activitySequence: number;
  occurredAt: string;
  causationId: ActivityRef;
  correlationId: string;
  event: E;
}

interface DurableEnvelope<R> {
  storageSchemaVersion: 1;
  recordId: string;
  recordSequence: number;
  threadId: string;
  recordedAt: string;
  causationId: ActivityRef;
  correlationId: string;
  payload: R;
}
```

`activitySequence` 和 `recordSequence` 分开：ephemeral delta 可以占 activity sequence，但每个 Thread 的 journal record sequence 必须从 1 开始严格连续。Command、Event、Record 使用独立 branded ID；causation 指向直接原因，correlation 贯穿整条活动链。详见 ADR-0004。

## 7. Agent 模型—工具循环

### 7.1 核心流程

```text
用户输入
→ Thread actor 接受 Turn
→ Turn task 只提交 Step ID/ordinal
→ actor 在 mailbox 定序点一次读取 detached/frozen state 与 Clock
→ 同步 MaterialSource 返回无 I/O/await 的非权威纯材料
→ actor 注入权威 ID/时间/config/consumed steer
→ samplingStep.started 同一 Record 原子提交完整 Snapshot、Step 与 consumed steer
→ append acknowledgment 后向 Turn task 返回 Snapshot
→ 后续正式 ContextManager 从 Snapshot 构建有界 prompt
→ Provider 流式返回 response
→ 对外发布临时 delta
→ response 完整完成后 normalize/validate
→ assistant/reasoning summary/provider opaque state/tool calls 持久化并通过 barrier
→ policy/approval
→ tool.executionStarted 持久化并通过 barrier
→ 执行工具
→ tool output 持久化并通过 barrier
→ 按模型 call 顺序加入下一次 prompt
→ 必要时压缩
→ 下一次 sampling 或完成 Turn
```

### 7.2 伪代码

以下伪代码描述 1.0 的 production 目标。`captureAndStartStep` 的 functional core 已实现为 actor mailbox 请求：Turn task 只提供 Step ID/ordinal，actor 同步捕获并原子 append `samplingStep.started`，获得 acknowledgment 后才返回 Snapshot。底层 `collectCompletedModelResponse` 已实现为严格、runtime-neutral 的 event parser/completion gate，并已通过 `AgentTurnRunner` 接入 Actor/TurnTask 的 fake-only model-tool loop；其 deep-frozen `CompletedModelResponse` 仍是 noncanonical 中间值，必须先经 normalizer 形成 canonical facts，再由 scheduler 在 `toolExecution.started` acknowledgment 后执行无副作用 fake tool。`appendAndBarrier` 等其余方法表示向 Thread actor mailbox 提交内部 commit command 并等待 ADR-0031 durability acknowledgment；它们不是 orchestration task 直接写 journal。阶段 2 使用明确命名的 process-flush acknowledgment 替代该 barrier，仅确认 writer 队列有序完成并对同进程后续读取可见，不承诺 `fsync`/`datasync`、process-crash recovery 或目录 durability，也不得授权真实副作用。`publishEphemeral` 同样只向 actor/event sequencer 投递有界内部 command，由 actor 分配 activity sequence。队列过载时可以合并或丢弃可重建 delta，但必须在 terminal Item 中提供完整内容；terminal/durable event 不得静默丢失，拥塞时必须显式 fault、断开并要求 resync，不能承诺慢消费者、断连或进程崩溃下绝对无损。actor 在 Turn task 运行期间持续处理 interrupt、steer、approval response 和内部 completion command。

```ts
async function runTurn(runtime: TurnRuntime): Promise<void> {
  await runtime.appendAndBarrier(turnStarted(runtime.turn));

  while (!runtime.signal.aborted) {
    const step = await runtime.captureAndStartStep();

    const prompt = await runtime.contextManager.buildFromSnapshot(step);
    const response = await runtime.model.collectCompletedResponse({
      prompt,
      step,
      signal: runtime.signal,
      onDelta: runtime.publishEphemeral,
    });

    // 成功 collector 只返回 deep-frozen、noncanonical CompletedModelResponse；它不授权工具。
    const normalized = runtime.normalizeResponse(response, step);
    await runtime.appendManyAndBarrier(normalized.modelItems);

    if (normalized.toolCalls.length === 0) {
      await runtime.completeOrCompact(step, normalized);
      return;
    }

    const plan = await runtime.policyAndApproval.plan(
      normalized.toolCalls,
      step,
      runtime.signal,
    );

    for (const batch of plan.batches) {
      // 每批先提交 executionStarted 并获 acknowledgment，再执行；观察取消后不启动新 handler。
      await runtime.commitExecutionStartedAndBarrier(batch.calls);
      const outputs = await runtime.tools.executeBatch(batch, step, runtime.signal);
      await runtime.commitToolOutputsInCallIndexOrderAndBarrier(outputs);
    }

    if (await runtime.requiresMidTurnCompaction()) {
      await runtime.compactor.compactMidTurn(step, runtime.signal);
    }
  }
}
```

`captureAndStartStep` functional core 与底层 Provider-neutral `collectCompletedModelResponse({ provider, request, signal, onDelta? })` 已实现；`AgentTurnRunner` 已将 collector 接入 Actor/TurnTask fake-only loop。Collector 已完成严格 runtime-neutral event 解析、有界 accumulation、completion/protocol validation、稳定错误分类和取消清理：只有 `response.completed`、全部 tool call `done` 且 stream 合法 EOF 才成功；text/reasoning 可以 delta-only 收口，tool call 不可以；usage 可缺失并以 `null` 返回。返回值是 deep-frozen、noncanonical `CompletedModelResponse`，随后由 normalizer 写入 canonical model/tool/opaque facts，再由 deterministic scheduler 在 `toolExecution.started` acknowledgement 后执行无副作用 fake tools。OpenAI fixture adapter 已覆盖最小 Responses 映射；真实副作用工具、production durability barrier 与稳定 public JSONL 仍待后续阶段。

### 7.3 工具一致性顺序

```text
完整模型 response
→ tool call durable append
→ durability barrier
→ approval requested/resolved durable append
→ tool.executionStarted durable append
→ durability barrier
→ 执行副作用
→ terminal tool output durable append
→ durability barrier
→ 下一次模型请求
```

首版不在模型 stream 仍未完成时执行工具。只有 response terminal-completed、所有 function-call item done、协议状态一致且 stream 合法结束后才形成可执行计划。这比低延迟更重要，因为半截 stream 的重试可能重复执行命令或修改文件。详见 ADR-0008。

### 7.4 不确定副作用

系统可能在副作用已经发生、tool output 尚未落盘时崩溃。通用 CLI 无法完全消除这一窗口。

恢复规则：

1. 发现 `tool.executionStarted` 而没有 terminal output。
2. 写入 `uncertain` output。
3. 原 Turn 标记为 `recoverable/interrupted`。
4. 不自动重新执行。
5. 明确提示用户检查工作区或外部系统。
6. 用户继续时创建新 Turn，并通过 `recoveredFromTurnId` 关联原 Turn。

## 8. 模型 Provider

### 8.1 Port

```ts
interface ModelProvider {
  readonly id: string;

  resolveModel(requested: string): Promise<ResolvedModel>;

  sample(
    request: ModelRequest,
    signal: AbortSignal,
  ): AsyncIterable<ModelStreamEvent>;

  estimateTokens?(items: readonly ModelInputItem[]): Promise<number>;
}
```

核心统一消息、工具调用、stream event 和错误分类；Provider-specific 能力通过 `ModelCapabilities` 和显式 extension 保存，不强行压成最低公共能力。

`ModelRequestLimits` 同时限制输入与响应收集。Collector 的 `maxEvents` 统计所有已经 materialize 的 Provider-neutral events，`maxEventBytes` 限制单个 neutral event JSON 的 UTF-8 字节，`maxResponseBytes` 累计所有 neutral event JSON 的 UTF-8 传输字节，因此 delta 与 done 都计入。语义预算另行累计 text、reasoning 与 tool arguments；匹配的 done 内容不重复计算已经累计并对账的 delta 内容。Opaque 预算限制 item 数量、单个完整 neutral event envelope 与累计完整 envelope 字节，并通过独立 `outputJson` 限制 payload 的深度、数组项、对象字段、字符串 UTF-8 字节、节点和总序列化字节。以上 collector 限制位于 application 层，只能保护已经 materialize 的 neutral events；OpenAI adapter 另在解码前按 raw frame、raw 总字节和 raw event 数量执行 transport-level 硬上限（ADR-0039）。

### 8.2 Transport

传输层由官方 SDK 承担（ADR-0045 取代 ADR-0039），产品语义留在 adapter：

- `openai@7.51.0` 负责 Responses 与 Chat Completions 的 HTTP/SSE，`@anthropic-ai/sdk@1.5.0` 负责 Messages；端口层不出现 SDK 类型。

**由 SDK 承担（不再作为本项目的实现承诺）**

- HTTP 连接、SSE 分帧（LF/CRLF、多行 `data:`、注释、`[DONE]`）、连接与空闲超时、基础错误分类。这些行为随 SDK 版本变化，升级 SDK 必须重新验证，不得引用旧传输的测试结论。

**仍由本项目保证**

- SDK 客户端固定 `maxRetries: 0`，重试只由 Turn 层按已输出 item、已提交工具调用与已执行副作用决定。
- 注入 `boundedFetch`：不跟随 3xx、不带 ambient credentials；caller 不能覆盖 `authorization`/`host`/`content-length`。
- raw 与 neutral 两层预算：raw frame 数量与累计字节由 adapter 计数并立即中止，neutral event 由 collector 按 `ModelRequestLimits` 校验；未闭合尾部帧由 collector 报 `unexpected_eof`。
- 错误体只提取 `error.code`/`error.type`；`x-request-id` 与 `retry-after` 经白名单清洗后才成为 metadata；provider 的 `message`/`param` 不进入 `DomainFailure`。
- 不跟随重定向靠 `fetch(redirect: "manual")`：`error` 会把 3xx 变成可重试的 transport 失败，`manual` 让 302 仍映射为不可重试的 `http`。
- 非 `text/event-stream` 的 200 仍报 `protocol/unexpected_content_type`；坏 JSON 帧由 SDK 判定，作为可重试的 `transport` 上报（此时尚无 item 产出）。
- 事件 → `ModelItem`、reasoning summary、opaque state、工具调用拼装全部由本项目 mapper 实现（ADR-0045）。

### 8.3 OpenAI 首发范围

- Responses API。
- 流式 text/reasoning summary/tool call，以及不透明 Provider state 的安全续接。
- parallel tool calls。
- 图片输入。
- structured output：只接受运行时能够同时请求并校验的子集（闭合对象、全部属性必填、无组合器、无未实现关键字）。请求侧转成 `text.format`，collector 在返回前校验最终文本，失败报 `structured_output_invalid_json` 或 `structured_output_mismatch`。无法校验的关键字在请求构造阶段作为 `protocol` 失败，不允许"表面上 strict、实际不校验"。含工具调用的响应不算终态，因此不校验。
- token usage、cached tokens、reasoning tokens、service tier、request ID；exact usage 与 provider request ID 随 `samplingStep.completed` 持久化，provider 未报告时为 null，不得填 0。
- timeout、AbortSignal、429/5xx/transport retry。
- OpenAI adapter 对未知 raw SDK event 执行版本兼容策略；一旦映射到封闭的 Provider-neutral `ModelStreamEvent`，collector 对未知 variant fail closed。

重试必须区分：

- 请求尚未创建 response。
- 尚未输出任何 item。
- 已输出 delta。
- 已持久化 tool call。
- 已执行副作用。

一旦工具副作用开始，不允许通过整体 Provider retry 导致重复执行。

阶段 6 的实现口径：sampling 期间只有"尚未产生任何内容事件"才允许重试。`response.started` 不算内容；`output_text.*`、`reasoning_summary.*`、`tool_call.*`、opaque state 与 usage 一旦出现，本轮不再重试，因为重试会在界面上重复文本，并在完成后产生同一 Step 的第二组模型 Item。工具副作用在结构上不可能被重复：工具只在响应完整收集并落盘之后才执行，重试发生在这一步之前。

可重试失败 = `http`/`transport` 且 `retryable` 为真，或 `timeout`。`aborted`、`stream_failed`、`incomplete`、`unexpected_eof`、`protocol`、`output_validation` 一律不重试。等待时间优先使用 `retry-after`（超过策略上限则直接放弃而不是提前重试），否则指数退避 + 只向下的抖动，上限 `maxDelayMs`。默认最多 3 次尝试、500ms 起步、8s 上限、20% 抖动；每次等待都挂在 Turn 的 signal 上，中断不会等完退避。

阶段 2 的目标范围是闭环必需子集：text、reasoning summary、tool call/output、parallel calls、completion gate、AbortSignal、request ID、基础 usage、fake SSE 错误合同和受保护 opaque state。当前 Provider-neutral event/error、scripted fake、bounded collector/completion gate、OpenAI fixture adapter、response normalizer、Actor/TurnTask 接入、canonical response records、ToolRegistry/scheduler、executable fake-tool gate 与整个 fake-only model-tool loop 已实现。structured output 与图片输入已在阶段 6 落地，CLI/TUI/app-server 三个入口均可提交图片。

### 8.4 图片输入

图片与文本走同一条 Turn 通道，但"请求内容"与"持久化内容"不同：

- 入口只提交 bytes，不提交 metadata。`AgentClient.runTurn(..., { images })` 在异步准备前复制并校验 bytes，随后只把 metadata 与 artifact reference 写入 canonical `user_message`；base64 不进入 journal、SQLite projection、公开 JSONL、app-server 快照、日志或 doctor。
- artifact 先提交，再 append 引用记录。segmented journal 在第一条含图片的记录 append 前 durable 升级到 manifest v2；legacy JSONL 拒绝图片字段（包括空数组），而不是静默丢弃。
- 每轮上限：4 张、单张 512 KiB、合计 1 MiB raw、编码后 1,398,112 字节、单边 8192、总像素 16,000,000、结构条目 4096。超出按 `image_*` 固定错误 fail closed，不截断、不降采样。
- 只接受静态 PNG/JPEG/WebP。结构检查解析 chunk/段/marker 顺序与 CRC，拒绝动画与不支持变体；它不解码像素，因此不构成对图像内容的恶意数据保证。
- 发送前 `ContextManager` 重新按 artifact size/hash/结构校验，避免存储被外部修改后仍按旧元数据发送。OpenAI 请求使用有序 inline `input_image`（与文本同序）和固定 `detail: low`，整个 HTTP body 另有独立上限。
- 历史图片超限复用 durable compaction：保留当前 Turn 的图片与 call/output 配对，checkpoint 窗口和滚动摘要跨 sampling/Turn/reopen 延续；没有 summarizer 时退化为既有 head-drop，不生成视觉摘要。
- 无图片能力的模型或 legacy 存储直接拒绝（`image_input_not_supported` / `image_storage_not_supported`），不静默忽略图片。

Surface 提交口径：

- `nexora exec --image <path>`（可重复，仅 OpenAI）：在读文件前先按上限检查 count/单张/合计，用描述符 fstat 判定 regular file、固定 size 读取，并检测读取期间增长；结构校验在创建 storage 与任何出站请求之前完成。空 prompt + 图片是合法 Turn。
- `nexora app-server` 的 `turn/start` 接受 `images: [{ dataBase64 }]`：严格 canonical base64、逐项与合计字节上限，NDJSON 单行上限提升到 2 MiB 以容纳完整图片预算；结构校验在创建 Turn 前完成，失败返回 `invalid_params`。模型无图片能力返回 `image_input_not_supported`。
- `nexora tui` 图片入口：`Ctrl+V`/`/paste-image`（系统剪贴板读取，含多格式与 file URL 兜底；Windows/WSL 经 PowerShell）、`/attach <path>`（别名 `/image`）、`@` 文件选择器、粘贴图片路径自动附加、启动 `--image <path>`（可重复）。attach 时立即做同样的有界读取与结构校验，失败只设置 notice 并保留原有集合；剪贴板图片在输入框光标处显示 `[Image #N]` 占位，删除/破坏占位会移除对应附件并重编号，`/detach` 清空，submit 后清空附件。不显示 artifact 路径或 hash。

生命周期：GC 从用户消息与 steer 提取图片引用，在 Thread ownership 内扫描并删除 orphan，活动 writer 跳过，dry-run 不写源存储；export 用只读 journal reader 捕获 manifested durable prefix，不修尾、不回写 manifest，不把未 barrier 的新图片当成已确认记录。

### 8.5 第二 Provider

第二 Provider 在 1.0 后引入，用于验证抽象，而不是提前设计一个未经验证的万能接口。允许调整内部 Provider API，但不得破坏 Thread/Turn/Item 和 public JSONL v1。

## 9. Tool 系统

### 9.1 ToolDefinition

```ts
interface ToolInputContract<I> {
  readonly modelSchema: JsonSchema202012;
  validate(input: unknown): ValidationResult<I>;
}

interface ToolDefinition<I, O> {
  name: string;
  description: string;
  input: ToolInputContract<I>;
  exposure: "model-visible" | "hidden";
  concurrency: "parallel-safe" | "exclusive";
  sideEffect: "none" | "read" | "write" | "process" | "network";
  risk: "low" | "medium" | "high" | "critical";
  timeoutMs: number;
  execute(context: ToolExecutionContext, input: I): Promise<O>;
}
```

内置工具通过 Zod adapter 同时生成 `modelSchema` 和 validator；MCP 工具保留原 JSON Schema，并通过 Ajv adapter 实现相同的 `ToolInputContract`。ToolRouter 不直接依赖 `ZodType`，避免强制把外部 Schema 转换为 Zod。后续可增加 deferred exposure，但 1.0 不先做复杂动态工具搜索。

### 9.2 ToolRouter

分开维护：

1. registry：handler、风险、并发、权限和 backend。
2. model-visible specs：当前 Step 真正发送给模型的 schema。

工具 refresh 只影响未来 Step；已发出的模型请求必须使用当时的 router snapshot 执行。

### 9.3 并发

- `parallel-safe` 连续调用可以同批并行；`exclusive` 调用独占一批并形成前后屏障。
- 每批先按 `callIndex` 提交 `executionStarted` 并等待 acknowledgment，再执行本批。
- 观察到 cancellation 后不得启动任何新 handler；已启动工作按 cancellation outcome 收敛。
- 实际完成顺序可以不同，只进入非 canonical telemetry。
- 本批收敛后按原始 `callIndex` 提交 terminal outputs 并等待 acknowledgment，成功后才进入下一批。
- 下一次模型输入同样按原始 `callIndex` 排序。阶段 2 process-flush 不是 production durability。详见 ADR-0009。

### 9.4 Terminal output

```ts
type ToolOutputStatus =
  | "ok"
  | "error"
  | "denied"
  | "cancelled"
  | "unknown_tool"
  | "uncertain";
```

任意合法 durable prefix 中每个 accepted call 至多一个 terminal output；writer 健康且批次成功收敛时恰好一个。未知工具、schema 校验失败、审批拒绝和取消也必须产生匹配 call ID 的 output，不能破坏 transcript。`cancelled` 只在系统确认目标工作已经停止时使用；对于子进程，必须确认主进程退出且所有受跟踪子进程已经终止。若 kill 超时、进程树不可枚举或无法确认副作用停止，则写入 `uncertain`，Turn 进入 recoverable/interrupted，不自动重试。

## 10. Context 与压缩

### 10.1 Context 层次

建议构建顺序：

1. Base instructions。
2. Managed policy。
3. 用户配置的指令。
4. 项目指令。
5. Thread static context。
6. Turn context。
7. Step world-state diff。
8. Conversation transcript。
9. pending user/steer input。
10. tool definitions。
11. output schema。

### 10.2 ContextFragment

```ts
interface ContextFragment {
  key: string;
  role: "developer" | "user";
  priority: number;
  replacementPolicy: "append" | "replace-by-key";
  maxBytes: number;
  render(): ModelItem;
}
```

所有动态 fragment 必须有独立硬上限，总 context 还有全局预算。

### 10.3 Normalization

发送给 Provider 前：

- tool call/output 必须成对。
- 缺失 output 合成稳定 interrupted/uncertain output。
- 孤立 output 删除或隔离。
- 不支持的媒体根据 capability 转换或拒绝。
- 工具输出统一截断和脱敏。
- canonical transcript 不被 projection 原地修改。

### 10.4 Compaction

Compaction checkpoint 包括：

```ts
interface CompactionCheckpoint {
  checkpointId: string;
  reason: "manual" | "context_limit" | "model_switch";
  phase: "pre_turn" | "mid_turn";
  sourceRecordSequence: number;
  summaryItem: ModelItem;
  retainedItems: readonly ModelItem[];
  contextBaseline: ContextBaseline;
  tokenAccounting: TokenAccountingSnapshot;
  previousCheckpointId?: string;
}
```

恢复时安装最后一个有效 checkpoint，然后重放之后的 records。压缩失败不能损坏原历史；checkpoint 完整持久化前不能激活。

## 11. 持久化与恢复

### 11.1 JSONL 事实源

每个 Thread 拥有一个逻辑 append-only journal；物理上由 manifest 和多个有界 segment 组成，避免单文件无限增长和单点损坏：

```json
{"storageSchemaVersion":1,"recordSequence":1,"type":"thread.created","threadId":"..."}
{"storageSchemaVersion":1,"recordSequence":2,"type":"turn.started","threadId":"...","turnId":"..."}
```

原则：

- 单 writer、有界队列。
- `persist`、`barrier`、`shutdown` 有 acknowledgment。
- writer 进入 terminal failure 后，调用者不能继续假装持久化成功。
- 每行独立合法 JSON。
- 每个 record 有 storage schema version、连续 sequence 和 checksum/segment 元数据。
- segment 按字节数或 record 数 rotation；manifest 原子更新并可校验。
- 大内容存 artifact，journal 保存引用、hash、大小和摘要。
- artifact 提交顺序必须是 `临时写入 → 文件同步 → 原子 rename → 必要的目录同步 → journal 引用 append → journal barrier`，不能先持久化悬空引用。
- artifact 引用追踪、orphan 扫描、GC、Thread 归档和总容量配额进入存储生命周期设计。
- 尾部半行可恢复；中间损坏 fail closed。

#### Durability contract

Nexora 区分三类故障：

1. **进程崩溃/强制退出**：barrier 成功后的 record 必须可恢复。acknowledgment 是恢复下界；磁盘上的最大连续有效前缀可以包含崩溃前尚未向调用方返回 acknowledgment 的额外完整 record，状态机必须保守处理。
2. **OS 崩溃**：只在文件级 `sync/datasync`、必要的目录同步、原子 rename 和 fencing 语义均通过阶段 0 支持矩阵验证的组合中承诺。
3. **断电、磁盘控制器和网络/不可验证文件系统故障**：不作跨平台绝对保证。无法证明所需同步、rename 或 fencing 语义时，真实副作用 fail closed，只允许明确的无副作用 ephemeral 模式，不能仅报告较低 durability 后继续执行。

`barrier` 不是 Node stream flush；它至少要求此前所有 append 串行完成，并对当前 segment 执行文件级同步。首次创建 Thread、创建/切换 segment、原子 rename manifest 或 artifact 时，还必须验证父目录同步策略。patch 的 temp-file rename 采用相同故障模型。阶段 0 定义并验证契约，阶段 3 实现真实副作用前的最小 production writer，阶段 4 完整化 rotation、manifest 和恢复能力。所有保证都要通过独立子进程 kill 和平台故障测试验证。详细规范以 [DURABILITY_CONTRACT.md](./DURABILITY_CONTRACT.md) 为准。

#### Session data privacy

Canonical journal 和 artifact 为了恢复会话，会保存用户消息、模型 transcript、工具参数/输出、文件片段以及 Provider opaque state，因此不能套用“默认不记录内容”的日志承诺。要求：

- 状态目录创建为当前用户独享权限，并在 Windows 设置对应 ACL。
- 拒绝状态目录和 Thread 路径经过不受信任 symlink。
- 已知 credential 字段执行 fail-closed 拒绝/脱敏 guard；这不是任意 secret scanner，不对自由文本作通用 secret 识别承诺。未来 credential reference 必须使用不能承载 secret value 的专用类型。
- 提供 retention、Thread 删除、artifact GC、导出和清理策略。
- 公开 JSONL、日志、遥测和 doctor bundle 使用单独的脱敏投影。

阶段 2 的 secure state-directory、Windows ACL、路径 symlink 拒绝和已知 credential 字段 guard 是任何敏感 session data 首次落盘前的前置条件。阶段 3 在该基础上扩展 production writer、artifact store 与真实副作用路径的 enforcement，不重复宣称首次实现这些目录保护。

### 11.2 SQLite 投影

SQLite 保存：

- threads
- turns
- items
- projection watermark
- approvals
- configuration metadata
- migrations

设置：WAL、foreign keys、busy timeout。SQLite worker 独占连接。阶段 0 六格比较后由 ADR-0018 选择 `node:sqlite`，不在公开包中引入 SQLite native addon；正式 adapter 只使用 Node 22.13.1 已验证的窄 API。若未来支持无 SQLite 模式，必须实现从 journal 扫描的功能降级路径及契约测试，不能只捕获 import error 后继续。

严格顺序：

```text
JSONL append + durability barrier
→ SQLite transaction projection
→ 更新 projection watermark
```

SQLite 投影失败不撤销已经成功的 journal；下次启动从 watermark 继续。数据库损坏时备份 DB/WAL/SHM，创建新库并从 journal 重建。

SQLite 可以包含用于列表/搜索的消息摘要、Item 和 approval metadata，因此 DB、WAL、SHM、migration backup、corruption backup 和导出文件都属于敏感会话数据，必须继承 state 目录 ACL、symlink 防护、retention、Thread 删除和安全导出策略。损坏备份设置数量/保留期上限，并由 doctor 明确报告；Thread 删除必须同时删除或重建其 projection，不能只删除 JSONL。

### 11.3 Thread exclusive lock 与 fencing

同一 Thread 同时只允许一个 writer。单纯的 PID、owner token 和 heartbeat 不能防止旧进程暂停后恢复写入，因此实现必须包含：

- 跨平台可靠的原子 exclusive lock acquisition。
- owner token、PID/process identity、heartbeat 和 acquiredAt。
- 单调 fencing generation/token。
- 每次 append、barrier 和 manifest/artifact reference publication 都必须在 takeover 不能并发完成的 mutation critical section 内执行；从 lock/generation 校验开始到 write/sync/rename 与 acknowledgment 所需步骤完成前不得释放。仅在操作前读 token 不构成 fencing。
- 可接受实现包括 writer 生命周期持有且进程暂停时不会被窃取的 OS exclusive lock，或经阶段 0 spike 证明等价的操作级原子协议；heartbeat 只用于诊断，不能单独授权 takeover。
- manifest publication 的 rename + 父目录同步成功后，新 manifest 即是可恢复事实，即使 acknowledgment 尚未返回。
- 失去 lock 的旧 writer 立即进入 terminal failure，不能继续写入或发布 manifest。
- stale takeover 必须是原子协议，不能只执行“读取后删除 lock file”。

阶段 0 必须验证可靠的 OS/advisory lock 库或 native 能力。如果纯 Node 在目标平台无法可靠实现，1.0 将取消自动 stale takeover：检测到遗留 lock 时 fail closed，由显式 `doctor/repair unlock` 流程在确认原 owner 已停止后处理，而不是冒险形成双 writer。

### 11.4 Resume、interrupt、steer、recover

- **interrupt**：取消当前 Turn，并持久化 interrupted marker；不关闭 Thread。
- **steer**：将输入加入当前 Turn 的 pending queue，在安全 sampling 边界消费；不隐式中断正在执行的工具。
- **thread resume**：重建 Thread，使其进入 idle；不自动继续崩溃中的副作用。
- **turn recover**：显式创建关联新 Turn，不重复执行 uncertain call。

## 12. CLI、TUI 和 App-server

### 12.1 CLI 命令

```text
nexora
nexora exec [prompt]
nexora app-server --stdio
nexora threads list|show|resume|archive
nexora auth status|login|logout
nexora config show|validate
nexora doctor
```

### 12.2 Headless 输出

```text
nexora exec "修复测试" --jsonl
nexora exec - --jsonl
nexora exec --resume <threadId> "继续"
nexora exec --ephemeral "解释代码"
```

`--ephemeral` 只允许无副作用和只读工具；write/process/network 工具一律拒绝。这样它可以不创建可恢复 journal，同时不违反“副作用前必须 durable”的架构红线。若未来需要 ephemeral write，必须改为临时 durable journal，并单独设计崩溃后的 uncertain recovery，不能仅在进程结束时删除内存状态。

| 模式 | stdout | stderr |
| --- | --- | --- |
| TUI | Ink renderer | 启动错误；详细日志写文件 |
| plain | 最终文本和摘要 | warning/diagnostic |
| `--json` | 单个最终 JSON | 日志 |
| `--jsonl` | 版本化事件 | 日志 |

建议退出码：

| Code | 含义 |
| ---: | --- |
| 0 | Turn 成功 |
| 1 | Agent/model/tool 失败 |
| 2 | CLI 参数或配置错误 |
| 3 | 凭据或 Provider 错误 |
| 4 | policy/approval 拒绝 |
| 5 | 用户 interrupt |
| 70 | 内部一致性或 durability failure |

### 12.3 AgentClient

```ts
interface AgentClient {
  createThread(input: CreateThreadInput): Promise<ThreadSummary>;
  resumeThread(threadId: string): Promise<ThreadSummary>;
  startTurn(input: StartTurnInput): Promise<TurnSummary>;
  steerTurn(input: SteerTurnInput): Promise<void>;
  interruptTurn(threadId: string, turnId: string): Promise<void>;
  respondApproval(input: ApprovalResponse): Promise<void>;
  readThread(input: ReadThreadInput): Promise<ThreadView>;
  getApprovalDetails(approvalId: string): Promise<AuthorizedApprovalDetails>;
  events(input: EventSubscription): AsyncIterable<AuthorizedClientEvent>;
}
```

TUI、headless 和 app-server 共用该接口，但不直接序列化同一个敏感 payload。`AuthorizedClientEvent` 是本机授权客户端的应用层事件；各 surface 必须经过 audience projector：

- **Local TUI**：可以通过 `getApprovalDetails()` 读取完整命令/diff，用于有效审批。
- **Public JSONL v1**：默认输出脱敏 `JsonlEventV1`，命令、diff、文件正文、工具参数/输出只保留类型、状态、hash、大小和安全摘要；需要敏感内容的显式 flag 必须另行审批并在协议中标记。
- **Experimental app-server**：按 initialize capability、连接身份和本地安全边界投影 DTO，不默认获得完整审批详情。
- **Logs/OTel/doctor**：使用更严格的独立投影。

共用 AgentClient 表示共用业务路径，不表示所有 audience 使用同一个序列化 DTO。

### 12.4 Ink TUI

首版包含：

- Thread history。
- Composer。
- Agent message/reasoning summary。
- command/file change cards。
- approval modal。
- status、usage、context indicator。
- resume/thread picker。
- `/attach`、`/detach` 附件入口：attach 时有界读取与结构校验，submit 后清空，只显示 basename 与数量。
- degraded sandbox 常驻提示。

首版不做完整终端模拟器、交互式 stdin 和多 pane IDE。

TUI transcript 与视口（实现约束）：

- **完整历史投影**：`buildTranscript` 默认不截断消息文本、不裁剪条目（`maxEntries`/`maxTextChars` 仅在显式传入时生效）；历史消息、推理摘要、工具输入/输出与 `apply_patch` diff 完整保留，流式临时文本不再设 8000 字符截断。展开的工具卡片显示完整历史内容，折叠态维持单行摘要。
- **显示行模型**：`tui/transcript-rows.ts` 按终端列宽把条目展开为 `DisplayRow`（含前缀、折行、折叠摘要、展开正文与状态样式）及记录源文本 span 的 `DisplayLineMeta`；渲染、视口切片与选择/复制都消费同一模型，不各自维护换行估算。
- **视口虚拟化**：视口按显示行切片（`offset` 从底部计，`hiddenAbove`/`hiddenBelow` 为真实显示行数），滚轮、`PgUp`/`PgDn`、跳转均按显示行计算；中文长段落折行后可连续滚动无重复/跳行。帧高仍须恒定低于终端高度以规避 Ink overflow `clearTerminal`。
- **selection 布局同源**：鼠标/键盘选择与复制复用同一 `DisplayRow` 的 cell 与源文本 span，选区边界与渲染折行一致。
- **输入区占位与历史候选**：空闲空输入框占位为 `Ask nexora anything · @ reference resources · / commands & skills`（运行中 `working…`，modal/picker/slash/`@` 浮层打开或开始输入后隐藏）；无浮层且输入前缀匹配本地输入历史时，composer 仅本地展示弱化 ghost 后缀，`Tab` 填入完整文本（不自动提交、光标末尾）、`Esc` 临时关闭、`Enter` 仅提交实际输入；与 `↑`/`↓` 历史召回、`Shift+Tab` 审批绕过、`/` 与 `@` 浮层既有 `Tab` 行为并存；不额外请求模型、不改协议。

### 12.5 Experimental app-server（protocol revision 1）

JSON-RPC 2.0 over NDJSON/stdio。首版方法：

```text
initialize
thread/create
thread/resume
thread/list
thread/read
turn/start
turn/steer
turn/interrupt
approval/respond
config/read
model/list
shutdown
```

通知：

```text
thread/started
turn/started
item/started
item/updated
item/completed
item/agentMessage/delta
item/reasoningSummary/delta
item/commandExecution/outputDelta
approval/requested
turn/completed
turn/failed
turn/interrupted
```

要求：

- initialize 协商 protocol major 和 capabilities。
- 每条输入 runtime validation。
- 单消息、单行和 pending request 有硬上限。`turn/start` 的 `images: [{ dataBase64 }]` 使用严格 canonical base64 与逐项/合计字节上限，单行上限按完整图片预算放宽到 2 MiB；结构校验在创建 Turn 前完成，模型无图片能力返回 `image_input_not_supported`。
- delta 可以合并；terminal/durable event 不得静默丢弃，拥塞时显式 fault/断开并要求 resync。
- sequence gap 后通过 `thread/read` 重同步；不承诺慢消费者、断连或进程崩溃下绝对无损。
- 1.0 中 app-server 仍为 experimental，不纳入稳定兼容承诺；使用独立 `nexora/app-server/experimental` export path。首个稳定面是 CLI、exit code、AgentClient 和 `nexora/jsonl/v1`。只有后续 ADR 明确提升后，app-server 才进入稳定 v1。

## 13. 安全、审批与执行

### 13.1 权限模型

Permission profile：

- `untrusted`
- `workspace-write`
- `dangerous-host-access`

Approval mode：

- `always`
- `on-risk`
- `never`

`never` 表示拒绝所有需要审批的操作，不是自动批准。`workspace-write` 只约束 Nexora 自有 file/patch backend；在没有 native sandbox 时，它不能约束任何 host process。所有真实进程，无论使用 `program + args[]` 还是 raw shell，都按 `dangerous-host-access` 处理，因为 git hooks、构建脚本、编译器插件和子进程仍可访问整个主机与网络。未持有该 profile 时，每次进程执行都必须明确展示这一事实并审批，或者直接拒绝。

### 13.2 统一执行流水线

```text
model call
→ schema validation
→ versioned canonical intent
→ policy evaluation
→ approval bound to intent hash
→ executionStarted durable append
→ durability barrier
→ execution backend
→ execution
→ terminal output durable append
→ durability barrier
→ audience-specific event projection
```

审批请求应包含 thread/turn/call、工具类型、cwd、命令或 diff、请求权限、理由和允许范围。审批结果必须绑定不可变的 canonical intent hash，至少覆盖工具及版本、规范化参数、cwd、目标 realpath、preimage、环境变更、policy revision、StepSnapshot 和 execution backend；执行前重新计算并比较，不匹配时必须重新审批。

Canonical intent 是版本化协议，不使用隐式 `JSON.stringify()`：定义 `intentSchemaVersion`、UTF-8 编码、确定性 key 排序、Unicode normalization、有限数字表示、Windows 路径/驱动器大小写与分隔符规则、环境变量 key 规范化，以及固定的 SHA-256 hash。持久化 approval 时同时保存 canonical bytes hash 与可审计摘要；协议升级不能在恢复时悄悄改变旧 approval 的含义。

### 13.3 Shell

结构化命令：

```ts
{
  program: "git",
  args: ["status", "--short"],
  cwd: "...",
  timeoutMs: 30_000
}
```

要求：

- 默认 `shell:false`，这只降低 shell 注入风险，不降低程序本身的文件、网络或凭据访问权限。
- raw shell script 是独立高风险工具。
- 在没有 native sandbox 时，结构化命令和 raw shell 都属于 `dangerous-host-access`。
- 使用 allowlist 环境，凭据按需注入。
- stdin 默认关闭。
- timeout、输出和 kill grace 有硬限制。
- POSIX/Windows 尽量终止整个 process tree。
- 超大输出落 artifact，模型只看到 head/tail 摘要。
- 非 TTY 遇到审批默认拒绝。

### 13.4 File

首版：

- `read_file`
- `list_files`
- `search_text`
- `apply_patch`
- 可选 `stat`

路径约束：

- 相对 workspace root 解析。
- 拒绝 `..` 逃逸。
- 检查 realpath 和 symlink/junction 最终目标。
- `nlink > 1` 的 regular file 默认拒绝内容读取和修改；`list_files` 只能返回有界 metadata。需要例外时必须走独立的主机文件权限，不能标记为 workspace-only。
- 文件大小、遍历深度、条目数和响应字节数有上限。`list_files` 触到条目/字节上限时返回部分结果并置 `truncated: true`，由调用方收窄范围；`search_text` 仍要求完整覆盖，触限即失败。
- 遍历中遇到的 symlink 条目被跳过（不跟随、不列出），只有把 symlink 本身作为路径参数请求时才报 `symlink_not_allowed`。
- 路径逻辑约束不是 OS sandbox。

### 13.5 Patch

过程：

1. 解析完整结构化 patch。
2. canonicalize 所有路径并拒绝 symlink、硬链接或非普通文件等无法安全处理的目标，除非存在专门策略。
3. 读取文件并计算 preimage SHA-256，同时捕获 mode、ACL/xattr 支持状态和换行/编码。
4. 在任何写入前验证全部 hunk。
5. 生成包含工具版本、cwd、realpath、preimage、policy/backend revision 的 mutation plan 和 canonical intent hash。
6. 对全部目标统一审批。
7. 执行前重新验证 intent、父目录、symlink/realpath、preimage 和 metadata；变化时重新审批。
8. 写入临时文件、复制受支持的必要 metadata 并执行文件同步。
9. 同目录 rename 提交，并按 durability contract 验证目录同步。
10. 失败时 best-effort rollback。
11. 记录每个文件结果和无法保留的 metadata。

多文件 patch 不宣称真正事务，必须区分 `committed`、`partially_applied` 和 `failed_before_commit`。纯 Node 路径 API 无法对抗所有同机恶意并发进程和目录句柄级 TOCTOU；首版威胁模型默认信任同一用户下的其他本地进程不会恶意竞态，native backend 才能提高这一安全边界。

### 13.6 Durability 档与写工具

阶段 6 引入显式的 durability 档（ADR-0031）：`none`、`process-crash`、`os-crash`。当前只实现 `process-crash`：

- 探针在 state 目录完成文件 sync、目录 sync 与原子 rename 后，再要求挂载类型在白名单内（macOS APFS；Linux ext2/3/4、xfs、btrfs）；其余一律 `none` 并给 `durability_local_filesystem_unverified`。Windows 不在白名单内。
- 写工具门禁要求四个条件同时成立：档位 ≥ `process-crash`、工具在本次 invocation 的白名单、工具声明 `duplicateExecutionGuard: "preimage"`、以及三层显式开关（`--allow-apply-patch`、`--accept-process-crash-durability`、`--accept-metadata-loss`）。缺少任一项返回固定码，不静默降级。
- 只有 `apply_patch` 满足条件：更新/删除/移动 change 带 `expectedSha256`，新建以目标不存在为前置（ADR-0060），重复执行在 preimage 校验或目标存在性检查处失败，因此 at-least-once 退化为可检测错误。`process`/`network` 保持拒绝，即使未来达到 `os-crash` 也需单独决策。
- 三入口共享同一组 per-invocation 开关；项目配置、环境变量与 per-turn 覆写不能开启。
- 可观测性：日志 `storage.durability`、TUI `durability: <tier>`、doctor 的 sandbox 提示。

### 13.7 Sandbox 诚实边界

纯 Node 首版能提供：

- Nexora 自有 file backend 的逻辑约束。
- 命令 cwd、环境、timeout、输出和 cancellation 管理。
- 完整 policy 和 approval。

不能保证：

- shell 无法访问 workspace 外文件。
- shell 无法访问网络。
- 恶意子进程无法逃逸。

运行 host shell 时必须明确显示：

```text
Execution backend: host
OS isolation: unavailable
Policy and approval are active, but this is not an OS sandbox.
```

未来 native helper 作为版本化 `ExecutionBackend` 接入；用户显式要求 native sandbox 而 helper 不可用时 fail closed。

## 14. 配置与凭据

### 14.1 配置层级

```text
built-in defaults
< user config
< trusted project config
< environment variables
< CLI arguments
< per-turn overrides
```

要求：

- 每个最终值保留来源。
- Thread 创建时固定 config revision。
- StepSnapshot 固定本次 sampling 的配置。
- 未知字段默认报错。
- 项目配置首次发现时要求 trust。
- 项目配置不能设置 Provider base URL、credential、OTel endpoint、MCP stdio command、shell path 或放宽权限。
- MCP server 只来自用户层 `mcp` 块或 `--mcp-config`；项目层声明即策略违规，显式文件覆盖用户层。
- 生成 `config.schema.json`。
- migration 先备份再原子替换。

阶段 6 已实现的安全基线（2026-11-04）：

- 用户文件为 `~/.nexora/config.jsonc`，项目文件为显式 workspace 根的 `.nexora/config.jsonc`，不搜索父目录。HOME 本身作为 workspace 时，同一文件只承担用户配置角色。
- 磁盘文档要求 `schemaVersion`（当前唯一版本 `1`，发布前不升版、不迁移）；字段为 `provider`（兼容别名）、`stateDir`、`modelName`（兼容别名）、`modelParameters`（含 `reasoning`、`text.verbosity`、`service_tier`，ADR-0047）、`retryPolicy`、`contextBudget`（`compactAtRatio` 与 `compactAtTokens` 互斥）、`permissionProfile`、`approvalMode`、`mcp`（仅用户层）、`model`、`providers`（仅用户层）。
- `model: {provider, id}` 是模型选择的正式表达；resolver 将其归一化为 `provider`/`modelName` 投影，并按选择的两半分别记录 origin。
- `ProviderRegistry` 把选择解析成 kind、baseUrl、capability 预设与模型预算；描述符只能收窄 kind 能力，未实现的 kind 在运行期报 `provider_kind_unavailable`。项目还禁止 `provider` 与 `stateDir`；权限只可收紧，`never` 按真实 policy 的拒绝语义比较，不视为免审批。
- 解析有 128 KiB、32 层、4096 节点及字符串上限；支持 JSONC 注释和尾逗号，重复键、危险键、非法 UTF-8、未知字段及秘密字段拒绝。每层先校验，再按叶覆盖；来源逐叶保留，revision 对有效值计算 canonical hash。`stateDir` 相对路径按 invocation cwd 解释。
- `config [read]` 报告有效值、来源及项目 hash/trust；未信任项目不应用。运行入口遇到未信任项目配置拒绝启动。`config trust --workspace <path> --hash <已查看hash>` 复核内容后写入用户 `.nexora/trust.json`；内容或 realpath 变化重新授权。`config revoke` 不要求项目配置仍然可解析。
- 配置读取不创建/修复文件；有界 fd 读取复核 inode/size/mtime/ctime，拒绝 symlink 和不安全类型。用户配置和 trust 在 POSIX 检查私有权限/ownership；Windows 目前执行路径/类型检查，不把它宣称为 OS keychain 或新 ACL 证据。
- trust 写入独占锁、备份、同目录同步及原子替换。回滚不能确认时保留锁和证据，所有读者 fail closed；不自动 stale takeover。
- 环境层首批支持 `NEXORA_STATE_DIR`、`NEXORA_PROVIDER`、`NEXORA_MODEL`；CLI 提供 state-dir/provider/model/temperature/max-output-tokens/retry-attempts/context-window-tokens 覆盖。内部 per-turn 仅允许 modelParameters/retryPolicy，不改变模型身份、存储、权限或公开协议。
- Thread 创建 revision 不变；新采样使用 invocation/per-turn 的有效 revision，旧 journal 不重写。既有 provider-specific runtime 参数在安全 turn 覆写时保留，不因文件 schema 子集而被拒绝。
- schema 与运行校验同源，`config schema` 输出供保存为 `config.schema.json`。
- 版本处理（ADR-0016）：缺失或非整数 `schemaVersion` 报 `CONFIG_INVALID`；其它整数版本报 `CONFIG_SCHEMA_UNSUPPORTED`，两者在错误码上分离。项目尚未发布，只有 v1，没有迁移注册表；发布前格式变更直接作用于 v1，发布后若必须变更已发布格式才引入 v2 与迁移。
- 配置文件不会被自动改写；若发布后引入写盘迁移，必须先具备 durable backup、同目录原子替换与失败回滚，且由显式操作触发。项目配置文件永不自动迁移（内容变化会使 trust hash 失效）。
- CLI/TUI/app-server 共用 `createProviderRuntime` 的 OpenAI/只读工具装配；默认 scripted。OpenAI 必须明确 provider、非默认模型 ID，并在每次 invocation 提供 `--allow-model-network`；配置、环境、trust 与凭据存在不能代替出站许可。生产使用固定官方 Responses endpoint，内部 loopback 测试 seam 不属于用户配置。
- 模型许可与凭据预检在 storage 前执行；运行期每请求重新解析凭据。任务、历史及工具读取的仓库内容可能出站并计费，stderr 明示该边界。OpenAI 只提供 read/list/search，拒绝 patch/scripted-call 选项，不放宽工具 policy，不宣称 OS sandbox。
- OpenAI exec 位置参数为任务，plain 输出本轮最终回答，JSONL 仍为纯协议；旧 scripted exec 保留路径预览。`--fake` 将有效 provider/model 覆写为离线模式并重算 revision，显式 fake/OpenAI 冲突报错；无参数继续 help。
- startup AbortSignal 覆盖凭据等待与模型解析；TUI 动态导入前后检查取消，直到 Ink 安装 raw/input handler 后才交接 SIGINT；取消/失败时清理 session、client、监听与定时器。

### 14.2 凭据

优先级：

1. 调用方显式进程/内存注入；未注入时使用 `OPENAI_API_KEY`，失败不自动改用另一来源。
2. 经过正式 adapter 与发行矩阵验证的 OS keychain CredentialProvider。
3. 不可用时要求环境注入、重新授权或停止；不提供默认明文持久化。

阶段 6 当前实现 `CredentialProvider.status/resolve`、env/显式注入 adapter 与 macOS Keychain adapter（ADR-0017）：

- 来源优先级：显式注入 → `OPENAI_API_KEY` → 显式 opt-in 的 keychain。显式来源损坏不回退到下一个来源。
- Keychain 由 `NEXORA_KEYCHAIN=1` 开启；`status` 只检查开关、平台与 `/usr/bin/security` 是否存在，不读取条目、不弹窗。`resolve` 用 `execFile` 调用固定路径 + 参数数组（无 shell），4 秒超时 + `SIGKILL`、16 KiB 输出上限、丢弃 stderr，退出码 `44`→`missing`、`51`→`denied`、其他→`unavailable`。
- 产品不写入或清理 keychain；用户用 `security add-generic-password` 创建条目。
- Linux/Windows 未实现，运行时报告 `unavailable`；不得据此宣称跨平台 keychain 支持。
- `available` 只表示本地配置/格式可用，不验证远端凭据。解析默认 5 秒硬 deadline，向来源转发独立子 AbortSignal，超时和取消都终止来源并处理迟到 promise；固定错误不带原异常、秘密或秘密 hash。
- HTTP 的 legacy apiKey 与 CredentialProvider 输入互斥，凭据失败使用非重试 `credential_*` 分类（不是可重试模型 timeout），失败/取消不会产生新 HTTP 请求。auth 与只读 doctor 共用元数据状态；doctor 不打开、迁移或重建 SQLite。


明文文件存储的唯一例外是 MCP OAuth token 文件（ADR-0048）：`nexora mcp login` 把 access/refresh token 与 DCR `client_secret` 显式写入 `~/.nexora/mcp-oauth/` 下独立的 `0600` 文件（目录 `0700`），与 `config.jsonc` 分离，仅 `login` 显式创建、`logout` 可删除，不进配置、journal、日志或 doctor bundle；这是对 OpenAI API key 凭据优先级的例外，不是凭据解析失败时的静默回退。若未来再提供其它不安全文件存储，必须显式启用、二次确认、设置严格文件权限，并确保配置、journal、日志和 doctor bundle 不包含 secret。

## 15. MCP、Skills 和 Plugins

### 15.1 MCP

核心稳定后加入：

- 官方 MCP TypeScript SDK v2。
- 先 stdio，后 Streamable HTTP。
- required/optional server。
- startup timeout 与 tool timeout 分开。
- 每个 Step 固定 catalog snapshot。
- 外部 schema 使用 Ajv 2020。
- MCP tool 进入统一 ToolRouter、policy、approval、cancellation 和 journal。
- tool 名使用稳定 namespace。
- catalog 数量、schema 深度/字节、output 字节均有上限。
- MCP annotation 只是提示，不是信任依据。
- 取消沿 Turn 的 `AbortSignal` 传到 `callTool`，由 SDK 转发 `notifications/cancelled`；取消不影响会话可用性。
- 只有启动握手可重试（一次）；工具调用失败后该 server 在本次 invocation 内不再连接，避免重复副作用。
- HTTP 响应流中断时用 `Last-Event-ID` 续读（有界重试），续读只重放事件、不重发请求体。
- catalog 每个 invocation 重新列举；工具 revision 由名字与 `inputSchema` 派生，server 级 `catalogRevision` 汇总暴露契约。
- HTTP 传输的 OAuth 授权（ADR-0048，Proposed：**已在 loopback 假服务器上实现并通过测试，真实授权服务器与真实浏览器流程未验证**）：依据 MCP Authorization 规范 2025-11-25，仅适用于 HTTP，stdio 凭据走环境变量；使用 SDK 的 `OAuthClientProvider`，授权码 + PKCE(S256)，授权与 token 请求必带 `resource`；授权服务器元数据缺 `code_challenge_methods_supported` 或不含 S256 时由我们自己拒绝（SDK 对缺失放行）。登录与运行分离：`nexora mcp login <server>` 交互完成授权并把 token 写入 `~/.nexora/mcp-oauth/<key>.json`（目录 0700、文件 0600、跨进程文件锁；Windows 不校验权限位、未实测），login 总是重新授权并覆盖凭据，回调只绑 `127.0.0.1`、只处理首个合法 `GET /callback`，授权 URL 打印到 stderr（含一次性 `state`），`--open` 才拉起浏览器；`nexora mcp logout <server>` **仅清除本地凭据，不撤销 token**（RFC 7009 未实现）。exec/tui/app-server 只用已保存 token 并在过期时于文件锁内自动 refresh，缺失或失败报 `mcp_auth_required`（授权被拒与授权服务器不可达无法区分），Turn 中途绝不打开浏览器；403 `insufficient_scope` 由 guarded fetch 限制最多 step-up 重试 2 次，失败报 `mcp_scope_insufficient`，其余失败报 `mcp_oauth_failed`。OAuth 请求沿用 `boundedFetch` 约束，授权服务器仅 `https:` 或 loopback `http:`，`--allow-mcp-network` 覆盖授权服务器 host（缺失 exit 2，不发请求）；`auth` 配置只允许用户层与 `--mcp-config`。本期不做 Client ID Metadata Document 与 `client_credentials`/`private_key_jwt`。注意：token 文件是对 §14.2「不提供明文持久化」的有范围例外，需在 ADR-0048 接受时同步修订（尚未修订）；接受前还需按 ADR-0048「真实环境验收清单」在真实环境验证。

### 15.2 Skills

Skills 是：

- Markdown/instruction + manifest。
- 有固定 root、来源和 trust。
- discovery 只加载有界 metadata。
- 正文按需读取并注入 ContextFragment。
- 不自动执行代码。
- 不绕过工具权限。

### 15.3 Plugins

1.0 后设计为 out-of-process：

- versioned manifest。
- capability declaration。
- 独立进程、取消、资源和日志边界。
- 安装需明确来源、版本和确认。
- 禁止任意 npm 包 `import()` 到 Nexora 主进程。

## 16. 日志、遥测与诊断

### 16.1 本地结构化日志

- stdout 留给 UI 和机器协议；日志只写文件，从不进入 stdout/stderr。
- 自带 NDJSON sink，不引入日志依赖（ADR-0041）；`verify-pack` 断言依赖集合等于受控 allowlist（ADR-0026）。
- 默认关闭，`NEXORA_LOG_LEVEL` 是唯一开关（`debug|info|warn|error|off`，非法值按 `off`）。项目配置不能开启、关闭或重定向日志。
- 每次 invocation 一个文件：`<home>/.nexora/logs/<时间戳>-<invocationId>.log`，目录 0700、文件 0600。
- child logger 绑定 invocationId、threadId、turnId、stepId、callId；id 只在允许的受众投影里出现。
- 单文件上限 1 MiB，达到后停止写入而不轮转；目录内最多保留 20 个文件，按时间戳删除最旧的。
- 失败只降级：目录不安全、不可创建或写入失败时关闭本次日志并记录固定诊断码，不影响 Turn 与退出码。
- 内容类键在任意层级丢弃（`prompt`/`text`/`content`/`output`/`patch`/`diff`/`arguments`/`base64`/`images` 等），凭据类键同样丢弃；普通字符串里的 `Bearer …`、`sk-…`、私钥块与 `data:image/…;base64,…` 被擦除。
- 上限：深度 4、每层 32 键、数组 24 项、字符串 512 字节、整条记录 8 KiB；错误对象只保留 `name` 与固定 `code`。
- 受众投影（`application/observability/log-policy.ts`）：
  - `local-log`：id + 全部已脱敏字段，最低 `debug`。
  - `otel`：无 id、只保留操作字段白名单，最低 `info`。
  - `doctor-bundle`：只保留 invocationId、事件名、级别、白名单字段与 `errorCode`，最低 `warn`。
- 公开 JSONL 与 app-server 使用各自的 allowlist DTO 投影（ADR-0034），不消费日志策略。

当前记录的事件：`invocation.started/completed/failed`、`turn.started/completed/failed`、`model.request.completed`（时长、重试次数、exact usage）、`model.request.retried`、`tool.execution.completed`（名称由事件携带，不记录参数与输出）、`sampling.step.failed`、`log.cap_reached`。

### 16.2 OpenTelemetry

opt-in traces/metrics（ADR-0043），只由环境变量开启：

- `NEXORA_OTEL_EXPORTER_OTLP_ENDPOINT`（必填，http/https，不可带凭据）
- `NEXORA_OTEL_SERVICE_NAME`（可选，默认 `nexora`）

已实现的 span 树：

```text
nexora.turn
├── nexora.model.request   (每次 sampling step 一个)
└── nexora.tool.execute    (有 accepted calls 时一个)
```

已实现的指标：

| 名称 | 类型 | 单位 | 标签 |
| --- | --- | --- | --- |
| `nexora.turn.duration` | histogram | ms | status |
| `nexora.model.request.duration` | histogram | ms | provider, status |
| `nexora.tool.execution.duration` | histogram | ms | status |
| `nexora.model.retries` | sum | 1 | provider, code |
| `nexora.model.tokens` | sum | 1 | provider, kind |

边界与失败语义：

- 属性与标签复用 `telemetryAttributeKeys` 白名单，Thread/Turn/Step/Call ID、路径、prompt、工具参数与输出不会进入 payload（编码层再过滤一次）。
- 缓冲上限 512 span / 128 series / 每 series 1024 样本；每批 128 span 或 64 series；单请求 512 KiB；每请求 2 秒超时；socket `unref()`。
- 错误、非 2xx、超时只增加 `failures`，不重试、不抛出、不写 stdout/stderr；CLI 退出最多等待 1.5 秒 flush。
- 直方图边界固定为 10/25/50/100/250/500/1000/2500/5000/10000 ms；未注册指标名按 sum/1 处理。

尚未实现：TTFT、context usage、queue depth、journal flush latency、projection lag、output truncation 指标，`nexora.mcp.call`（阶段 7）、`nexora.persistence.flush` 与 `nexora.context.compact` span，采样与批量重试。

### 16.3 Doctor

阶段 6 已实现 17 项只读检查（ADR-0042）：`node`、`platform`、`state-dir`、`storage`、`journal`、`thread-lock`、`projection`、`disk`、`config`、`credential`、`credential-source`、`keychain`、`logs`、`search`、`git`、`sandbox`、`tui-runtime`。

边界：

- 不打开/迁移/重建 SQLite，不解析或验证远端凭据，不获取 Thread lock，不 spawn `rg`/`git`，不写 state 目录。
- journal 检查验证 manifest 结构、分段路径与存在性，并读取最后一个分段的尾部确认末行是 JSON 对象；不重放记录。上限：50 Thread、512 分段、1 MiB manifest、64 KiB 尾部。
- 细节只含计数、固定状态词、模式位、provider/model 名与 trust；不含正文、凭据、Thread/Turn ID 或错误 message，失败映射到固定码。
- 配置错误由 doctor 报告为 `config: fail`（exit 1），不再在解析阶段提前 exit 2；生效 `stateDir` 来自解析后的配置，`--state-dir` 可覆盖。
- 输出默认是单行 `nexora.public.draft`；`--human` 输出可读排版，`--json` 是默认行为的显式别名。
- `--bundle <path>` 写 `nexora.doctor.bundle`（0600）：environment 仅 node/platform/arch，configuration 仅 provider/model/revision/trust/layers，logs 使用 `doctor-bundle` 投影二次过滤（上限 200 条 / 256 KiB，超出置 `logsTruncated`）。bundle 写入失败只让 `bundle` 检查失败，其余结果仍输出。

尚未纳入：MCP server 状态（阶段 7）、代理/TLS 探测、projection lag 与 SQLite integrity（需要修改只读边界）、依赖真实进程的 sandbox 探测。

## 17. 取消、超时与关闭

AbortController 树：

```text
processAbort
└── connectionAbort
    └── threadAbort
        └── turnAbort
            ├── modelRequestAbort
            ├── approvalAbort
            ├── toolAbort
            ├── mcpAbort
            └── retrySleepAbort
```

Model cleanup 是可信 port 契约下的 best effort：collector 会 abort Provider 子 scope 并发起一次不阻塞主错误的 `iterator.return()`，但只对 abort listener no-throw、abort 后有界 cooperative teardown 的 `ModelProvider` 实现作保证。Node `EventTarget` 异步上抛的 listener 异常无法由 collector 局部 `try/catch` 隔离；每个 adapter 的 contract tests 必须覆盖 no-throw listener 与 bounded teardown，不宣称防御任意恶意 Provider。

退出顺序：

1. 停止接受新请求。
2. 取消 active Turn。
3. bounded grace wait。
4. 终止 process tree。
5. 执行 JSONL durability barrier。
6. 停止 SQLite worker。
7. flush logger/OTel。
8. 超时后强制退出并报告未完成资源。

TUI 中第一次 Ctrl+C interrupt 当前 Turn；短时间内第二次 Ctrl+C 请求关闭进程。

## 18. 测试策略

### 18.1 单元测试

- 状态机和 reducer。
- schema。
- config merge/origin。
- permission evaluator。
- retry classification。
- redaction。
- patch parser。
- path validation。

### 18.2 性质测试

- record sequence 连续且不重复。
- replay 结果确定。
- tool call 只有一个 terminal output。
- completed Turn 不再接收 Item。
- compaction 不产生孤立 output。
- SQLite watermark 不领先 journal。

### 18.3 Adapter contract

同一套契约覆盖：

- ModelProvider。
- Journal。
- ProjectionStore。
- ProcessBackend。
- MCP Gateway。

### 18.4 集成测试

本地 mock Responses/SSE 服务覆盖：

```text
用户输入
→ model tool call
→ approval
→ tool execution
→ tool result
→ model final answer
→ journal durable
→ SQLite projection
```

覆盖并行工具、分片参数、中断、超时、retry、resume、compaction 和输出截断。

### 18.5 故障注入

在以下窗口强制 kill 子进程：

- Turn start append 前后。
- model item durability barrier 前后。
- tool executionStarted barrier 前后。
- tool 副作用完成但 output 写入前。
- output durability barrier 前后。
- compaction checkpoint 前后。
- SQLite transaction 前后。

### 18.6 TUI 与协议

- Ink snapshot：80/120 列、CJK、审批、diff、stream、resize、interrupt、resume。
- JSONL golden fixtures。
- app-server initialize、ordering、overload、disconnect、approval 和 resync。
- stdout/stderr 分离。

### 18.7 发布测试

每次 release：

1. `npm pack`。
2. 检查 tarball files allowlist 和大小。
3. 在全新目录安装 tarball。
4. 运行 `nexora --version`、`--help`。
5. 执行 fake-provider Turn。
6. 在 macOS、Linux、Windows 验证。
7. 验证 provenance 和 SBOM。

## 19. 版本与兼容策略

### 19.1 npm

使用 SemVer。`0.x` 可以演进，但 storage/config 变化仍必须提供 migration。进入 `1.x` 后不破坏稳定 CLI flags、exit codes、JSONL v1 和 client API。

### 19.2 Public JSONL

- 每行固定 `protocol: "nexora.jsonl"`、`v: 1`、`seq`；`seq` 从 1 连续递增，缺口表示流已 fault，必须重同步。
- 字段集合封闭（allowlist）；prompt、文本、工具参数/输出与图片 bytes 不会出现。
- 机器可读 schema 由声明表生成（ADR-0028）：`nexora protocol schema [jsonl|all]`，`$id` 为 `https://nexora.dev/protocol/jsonl-v1.json`。
- v1 内允许新增事件类型与字段（schema 同步更新）；删除、重命名或语义变化进入 v2。消费者必须忽略未知 `type`，且不得因未知字段崩溃。
- terminal Item 包含完整状态，不要求消费者重放全部 delta。

### 19.3 App-server

`initialize` 返回 server version、supported protocol revisions、capabilities 和 experimental methods。1.0 中 app-server 使用独立 experimental namespace，不承诺与稳定 JSONL 相同的兼容级别；每次发布必须说明 breaking change。只有后续 ADR 将其提升为 stable v1 后，才适用“major 内不改变字段含义、破坏性变化进入 v2”的承诺。

### 19.4 Storage

- 每条 record 有 `storageSchemaVersion`。
- reader 至少支持当前和前两个已发布版本。
- 优先兼容读取和追加 migration checkpoint，不原地重写完整历史。
- 必须重写时先完整备份和校验。
- SQLite 使用 migrations，但始终可删除重建。

### 19.5 Config

- 顶层 `schemaVersion`，当前只接受 1（ADR-0016）。
- 未知字段报错；版本错误与文档错误使用不同固定码。
- 配置当前没有迁移；发布后引入迁移时必须前向、连续（`from → from+1`），写盘迁移启用前必须提供 durable backup、原子替换与失败回滚。
- deprecated key 至少保留一个 minor 周期。

## 20. 发布与供应链

- pnpm lockfile 提交并冻结安装。
- 依赖使用精确或受控范围。
- 仅为必要依赖允许 install script。
- MCP SDK、模型 SDK、native addon 使用单独升级 PR。
- GitHub Actions 固定第三方 action commit SHA。
- npm Trusted Publishing/OIDC + provenance。
- release environment 人工审批。
- 发布顺序：canary → beta → rc → latest。
- CLI 只检查更新并提示，不在 active Turn 中自动安装。
- 更新检查可关闭、有缓存和短 timeout。

## 21. 主要风险

| 风险 | 缓解措施 |
| --- | --- |
| SQLite driver 兼容性 | 阶段 0 六格比较后选择内置 `node:sqlite` 并移除 native candidate；持续运行最低 Node contract，未来若重新引入 addon 必须独立验证安装失败语义 |
| 两进程同时写 Thread | 原子 exclusive lock、fencing generation、heartbeat；失去 ownership 的 writer fail closed |
| stream 中断重复副作用 | 完整 response 后执行工具；副作用开始后不整体 retry |
| 子进程无法完全终止 | process tree 测试、kill grace、残留诊断 |
| 用户误以为有 sandbox | 常驻 degraded 提示和明确文档 |
| SQLite/journal 漂移 | JSONL 先通过 durability barrier，再更新 watermark，并持续验证可重建 |
| Journal 长期增长 | 分段、归档和 artifact 外置；不重写历史事实 |
| Context 估算误差 | 保守 reserve、usage 校正、context exceeded fallback |
| TUI 被 delta 压垮 | 有界队列、delta 合并；terminal/durable 拥塞时显式 fault/断开/resync |
| MCP 恶意 schema/output | Ajv、深度/大小/数量限制、timeout、approval |
| 凭据泄漏 | 中央 redaction、默认不持久化、doctor 脱敏 |
| Patch 部分成功 | 全量预检、preimage hash、rollback、partial 状态 |
| Provider 抽象过早 | OpenAI-first；第二 Provider 后再验证 |
| 事件模型膨胀 | durable 和 ephemeral 分离，不存全部 delta |

## 22. 参考 Codex 的核心原则

Nexora 重点参考：

- Thread/Turn/Item 领域模型。
- Thread 级串行命令处理。
- Turn 包含多次模型 sampling。
- Step 级工具和环境快照。
- Tool registry 与 model-visible specs 分离。
- 并发工具按模型 call 顺序回填。
- 工具 call 先持久化、output 后持久化。
- JSONL 是 canonical history，SQLite 是查询投影。
- Context normalization 和 compaction checkpoint。
- interrupt、steer、resume、recover 的不同语义。
- Core 与 UI/API 解耦。

不会照搬：

- Rust 所有权和 crate 边界形成的结构。
- v1/v2 双协议历史兼容。
- 多种官方客户端和远程执行兼容层。
- 首版不需要的多 Agent、云配置、插件市场和 daemon。

## 23. 结论

Nexora 的核心不是“调用一次模型 API”，而是一个受约束、可恢复、可审计的本地 Agent runtime。实现顺序应优先保证：

```text
不丢失
→ 不重复副作用
→ 不越权
→ 可恢复
→ 可诊断
→ 再增加工具、扩展和低延迟优化
```

详细实施阶段和退出条件见 [ROADMAP.md](./ROADMAP.md)。
