# ADR-0050：上下文 Fragment 控制面（Phase 0）

## 状态

Proposed

Phase 0 已实现并有定向测试覆盖（上限单一来源、预算计入、priority/key 排序、fragment role 契约与压缩链路）；保留 Proposed，待负责人确认后升 Accepted。

## 背景

`StepSnapshot.context.fragments` 已经是一等公民：全文随 `samplingStep.started` 原子落盘，replay 时重新校验 `contentHash`，三个 Provider adapter 都把它们渲染在对话之前（ADR-0007、ADR-0013）。但当前唯一的写入者是 compaction summary。后续要往同一通道注入规则、技能元数据、项目指令（见 `ctx-nexora-audit` 审计，方案 C），而通道本身有五个"现有机制本该有"的缺口：

1. 运行时 snapshot 上限是硬编码的、在 `AgentClient` 与 `cli/limits.ts` 各有一份同值拷贝（8 个工具 / 8 个 fragment / 4 KiB / 整张 snapshot 8 KiB），连 4 个内置工具外加一条 4 KiB 规则都放不下。
2. fragment 与工具规格不计入 compaction 估算，系统性低估，首个症状是 Provider 报 context limit（ADR-0037 要求预留 tool specs，实现没有）。
3. `priority` 无人读取；顺序就是 material 的生成顺序（ADR-0007 声称"已排序"，实现没有）。
4. Chat/Messages adapter 把 `fragment.role` 原样当线上 role 发送。
5. material source 是同步的，规则/技能需要的文件 I/O 无处安放。

本 ADR 记录 Phase 0 的决策。它**不引入任何注入功能**：不新增 journal 记录类型、不改 jsonl/v1 与 app-server 协议、不改 storage schema、不新增依赖，三套 golden 零改动。

ADR-0048、ADR-0049 已被其他未合入分支占用，本 ADR 使用 0050。

## 决策

### 1. 运行时上限：单一来源，在 storage v1 天花板内上调（G1）

`RUNTIME_STEP_SNAPSHOT_LIMITS`（`application/client/step-snapshot-limits.ts`）是唯一来源，`AgentClient` 与 CLI（`cliStepSnapshotLimits`）都引用它；模块加载时调用 `assertStepSnapshotLimitsFitStorage`，数值越过 storage v1 天花板就在启动时失败。

| 项 | 旧 | 新 | storage v1 天花板 |
|----|----|----|----|
| maxTools | 8 | 64 | 256 |
| maxContextFragments | 8 | 32 | 1024 |
| maxFragmentBytes | 4 KiB | 32 KiB | 256 KiB |
| maxTotalFragmentBytes | 8 KiB | 96 KiB | 8 MiB |
| maxToolSchemaBytes | 4 KiB | 16 KiB | 1 MiB |
| maxTotalToolSchemaBytes | 8 KiB | 160 KiB | 16 MiB |
| maxEstimatedTokens | 100 000 | 2 000 000 | 8 000 000 |
| jsonValue.maxTotalBytes（整张 snapshot） | 8 KiB | 512 KiB | 32 MiB |
| jsonValue.maxArrayItems / maxObjectEntries | 64 | 1024 | 65 536 |
| jsonValue.maxStringBytes | 4 KiB | 32 KiB | 1 MiB |
| jsonValue.maxNodes / maxDepth | 512 / 12 | 65 536 / 32 | 1 000 000 / 64 |
| maxContextItems、maxParametersBytes | 64、1 KiB | 不变 | — |

**数值依据**

- 工具：内置读/列/搜/patch 约 4 个，MCP 单 server 上限 64 个工具（`stdio-mcp-tool-source.ts`），所以 64；单个 schema 16 KiB 对齐 MCP adapter 自身接受的最大 inputSchema。工具 schema 总量 160 KiB（约 64 × 2.5 KiB）。
- fragment：规则文件、技能元数据、一条 compaction summary 的量级是"几十 KiB"，故 32 条、单条 32 KiB、总计 96 KiB。远低于 storage 的 256 KiB/8 MiB，因为每个 Step 的 `samplingStep.started` 都会**整体复制**全部 fragment，且 `ThreadState.samplingSteps[*].snapshot` 在内存与 projection 中长期保留。大内容留给 Phase 3 的 artifact 化。
- 整张 snapshot 512 KiB：见下。

**1 MiB 单记录余量（硬保证，不是经验值）**

SQLite projection 对单条 record 的硬上限是 1 MiB（`projection_record_too_large`）。`cloneJsonValue` 对 `jsonValue.maxTotalBytes` 的计数是精确的序列化字节数（原子值、键、括号、逗号逐项累加），而它在 `parseStepSnapshot` 入口对整张 snapshot 执行，所以**任何被接受的 snapshot 序列化后都 ≤ 512 KiB**。一条 `samplingStep.started` 记录 = snapshot + 信封（约 0.5 KiB）+ 重复一次的 `consumedSteerItemIds`（≤ `maxPendingSteerItems` = 8 个 ID，< 1 KiB），所以单条记录 ≤ 约 513 KiB，余量约 50%。512 KiB 取 1 MiB 的一半，是为了给 JSON 转义膨胀（控制字符 6 倍）与将来 snapshot 外增字段留出确定的空间。

测试（`step-snapshot-limits.test.ts`）用对抗性形状证明：各上限同时贴边、CJK、控制字符转义膨胀、最大 schema/description 的组合中，被接受的形状序列化后 < 1 MiB 的 60%，其余在 `JSON total byte limit` 处被拒绝；并断言 `maxTotalBytes × 2 ≤ 1 MiB`，将来有人调大它会直接失败。实测：4 个工具无 fragment 约 4.4 KiB；8 条 2 KiB 规则 + 12 个工具约 36 KiB；单条 32 KiB fragment + 4 个工具约 46 KiB。

### 2. Token 预算计入 fragment 与工具规格，超限 fail closed（G2）

- `TokenEstimator` 新增 `estimateFragments` 与 `estimateToolSpecs`；`HeuristicTokenEstimator` 用与对话文本相同的字节启发式实现（fragment：文本 + 每项框架开销；工具：name + description + 序列化 schema + 每个工具固定 12 token 框架开销）。
- `ThreadActor.#applyContextBudget` 把"固定开销" `fixedTokens = estimateFragments(非 summary fragment) + estimateToolSpecs(visibleSpecs)` 加进 `estimatedBefore` 与 `estimatedAfter`；`planContextCompaction` 的 `targetTokens` 先减去 `fixedTokens`，因为只有对话部分能被压缩。上一条 summary 仍用它自己的 `estimatedTokens`。
- 固定开销单独就超过可用窗口（`contextWindowTokens − reserveOutputTokens`）时，**在写任何 checkpoint 之前**抛 `ContextBudgetError("context_overhead_exceeded")`；对话部分放不下仍是 `context_window_exceeded`（与 Provider 拒绝映射到同一个码）。`AgentTurnRunner` 把两者映射为 Turn failure 的固定 code 与固定 message。**不做任何静默截断，也不按 priority 丢弃 fragment**；若以后要做"可见降级"，需要单独的事件与 ADR。
- 摘要仍不吃 fragment（`buildSummaryTexts` 只吃被丢弃的 ModelItem 与上一条 summary）。

**对压缩触发点的影响**

- 触发点前移：同一段对话在带有 N tokens 的 fragment/工具规格时，会比从前早触发压缩；固定开销为 0 的场景（无 fragment、无工具）行为不变。`reserveOutputTokens` 注释里"用于响应与工具 schema"的含义保留，但工具 schema 现在已被估算，运维不必再手工把它算进 reserve；已经这样配置的用户会略保守（重复预留），不会出错。
- 新增一类失败：固定开销超窗口。此前这类配置要等到 Provider 返回 context limit 才失败（且不重试），现在在本地预检阶段失败，且不产生 checkpoint、不发请求。
- 受影响的既有测试：`thread-actor-compaction.test.ts`、`context-budget.test.ts`、`context-compaction.test.ts` 的估算器 fake 只需补上两个返回 0 的方法，其余断言一条都不用改，因为 fake 返回 0 保持了原有算术；`agent-client.test.ts` 里使用真实估算器的压缩用例（窗口 100 000、fragment 仅一条 summary、无工具）不受影响。没有任何既有断言因本决策而修改。新增的回归点：触发点前移、fragment 在压缩前后原样保留、before/after 记账含固定开销、三种 fail-closed 场景、端到端无 Provider 调用。

### 3. fragment 排序语义（G4）

规范顺序：**priority 升序；同 priority 按 key 的 UTF-16 码元序**。key 在 snapshot 内唯一，所以是全序，与生产者给出的顺序无关。`orderContextFragments` 由 `captureStepSnapshot` 统一调用——这是 snapshot 构造的唯一收口点，material、compaction 之后的 fragment 列表都经过它。

priority 带约定：常驻规则/项目指令/技能元数据使用 `< 1000`（稳定、可被 Provider prompt cache 命中的前缀），compaction summary 使用 `COMPACTION_SUMMARY_FRAGMENT_PRIORITY = 1000`（紧随其后），对话永远在所有 fragment 之后（它们是 `request.input`，不是 fragment）。同带内由规则/技能的来源模块自己分配数值。

**只在捕获时排序，不在读取时排序**：已落盘的 snapshot 永远不重排，replay 与 `ModelRequest` 都按存储数组顺序，因此历史 journal 的字节、旧 summary 的 `priority: 0` 都保持有效；下一个 Step 由 material 重建 summary fragment 并带上新 priority。

**key / role / priority / 顺序是否进入哈希？结论：本任务不动 hash，只记录。**

- 现状：只有 `visibleSpecsHash` 与每个 fragment 的 `contentHash`；没有整张 snapshot 的哈希，key/role/priority 与顺序不被任何哈希保护。
- 应纳入吗：从审计角度是应当有的（G8）——否则存储层的静默改动（比如把 `system` 改成 `user`、调换顺序）只能靠 journal 自身的完整性来发现。但纳入需要新增 `context` 内的字段（`assertExactKeys` 严格 5 键/6 键），旧二进制读新 journal 会 fail closed，而 `TECHNICAL_DESIGN.md` 只承诺"新 reader 读旧数据"。这是存储版本决策，不属于 Phase 0。
- 取舍：现阶段 fragment 全部来自本机 material，没有外部可写入面；顺序在捕获时确定且 replay 不重排；风险可接受。将来要做时的约束：新增**可选**字段 `contextHash = hashCanonicalJson([[key, role, priority, contentHash], …按存储顺序])`，缺省时不校验（兼容历史记录），只对新写入的 snapshot 生成并在 replay 校验；这样旧记录不需要重写，golden 只在出现新字段的夹具上变化。该字段的 ADR 与存储版本策略留给 Phase 3。

### 4. Adapter 角色契约（G5）

约定：**fragment 当前只应使用 `system`**；快照格式仍允许 `developer`/`user`，所以各 adapter 必须显式映射而不是透传。Chat 与 Messages 共用 `fragmentWireRole`：

| snapshot role | openai-chat | anthropic-messages | openai-responses |
|---|---|---|---|
| system | `system` | 顶层 `system` 字符串 | `system`（原样） |
| developer | `system` | 顶层 `system` 字符串 | `developer`（原样，Responses 原生支持） |
| user | `user`（置于对话前） | `user`（置于对话前） | `user`（原样） |
| 其他 | 请求前以不可重试的 `unsupported_fragment_role` 失败 | 同左 | 同左（snapshot 解析已拒绝） |

结果：Anthropic 的 `messages` 数组里只会出现 `user`/`assistant`，不会把 `developer`/`system` 推给 Messages API；OpenAI 兼容服务（DeepSeek 等）永远收不到 `developer`。当前唯一的生产者是 compaction summary，它本来就是 `system`，所以线上字节不变，DeepSeek 路径无回归（契约测试里包含一次对本地 OpenAI 兼容 SSE 服务的真实往返，断言线上没有 `developer`）。选择"映射"而非"构造期拒绝"，是因为 snapshot 解析已经接受这三种 role，拒绝会让一部分已合法落盘的 snapshot 无法再发给该 Provider。Responses adapter 保持不变，仍有自己的契约测试。

### 5. G3 接入点（不在本任务实现）

material source 仍是同步的。Turn 级预解析与冻结（`ContextAssembler`）的接入点已在 `AgentClient.#material` 的注释里写明：在 `runTurn` 起点（`#ensureThread` 之前）异步解析规则/技能/命令，把冻结结果放进每 Turn 的内存字段，`#material` 只做合并，不做 I/O；排序、预算、上限、role 映射由本 ADR 的机制承担，生产者只需给出 `{ key, role: "system", priority, content, contentHash }`，并遵守 `RUNTIME_STEP_SNAPSHOT_LIMITS`。建议解析时把内容规范化为 NFC（`hashText` 哈希 NFC 形式，但 snapshot 存原文）。

## 与文档漂移的对应（审计 G10）

本任务澄清并同步修正以下表述，其余漂移不在本次范围：

- ADR-0007：fragments"已经规范化、排序"改为"在捕获时按 priority 升序、同级按 key 排序；key/role/priority/顺序不在哈希内"。
- ADR-0013：summary fragment 没有 `kind`/`checkpointId` 字段，靠 `compaction_summary:<checkpointId>` key 前缀识别；priority 为 1000 且不再必然是 `fragments[0]`。
- ADR-0037：tool specs 与 fragment 现在计入预请求估算。

仍然漂移、本任务不处理：`TECHNICAL_DESIGN.md` §10.2 的 `ContextFragment` 接口与 ADR-0003 的 ModelItem 列表（`compaction_summary`、`context_fragment` 并不是 ModelItem 类型）。

## 后果

- 运行时 snapshot 容量够放规则、技能元数据和单 server 的 MCP 工具；每个 Step 复制 fragment 的成本被总量上限（96 KiB）与整张 snapshot 上限（512 KiB）框定。
- 带有大量 fragment/工具的配置会更早压缩，或在固定开销超窗口时本地失败，而不是等 Provider 报错。
- 抽象泄漏点：估算仍是启发式（ADR-0037），工具开销常数 12 token 是经验值；它只影响触发点，不影响正确性，Provider context-limit 的兜底保留。
- 不变量保持：无新 journal 记录类型、无 jsonl/v1 或 app-server 协议变化、无 storage schema 变化、无新依赖、golden 零改动。

## 替代方案

- 先做完整 `ContextAssembler`/B 方案的 provenance 字段：改 snapshot schema，旧二进制 fail closed，且产品形态未定，过早。
- 在读取（adapter/ContextManager）时排序：会让同一份已落盘 snapshot 在不同版本下产生不同请求，破坏 replay 确定性与前缀缓存。
- 超限时按 priority 静默丢弃最低档 fragment：违反"规则压缩后不能静默失效"，且丢弃不可观测。
- 把 `developer` 原样发给 Chat/Messages：未契约化，兼容服务端行为不一，Messages API 不接受。

## 验证

- `step-snapshot-limits.test.ts`：单一来源、storage 天花板、最坏情形 < 1 MiB 的 60%。
- `step-snapshot-capture.test.ts`：排序与稳定性、历史 snapshot 不重排。
- `thread-actor-compaction.test.ts`、`heuristic-token-estimator.test.ts`、`agent-client.test.ts`：预算计入、fail closed、端到端失败码。
- `fragment-role-contract.test.ts`：chat/messages/responses 的 role 契约与 SSE 往返。
- `pnpm typecheck`、`pnpm vitest run` 全绿；`jsonl-v1-stream.jsonl`、`app-server-stream.ndjson`、`projection-schema-v1.json` 零 diff。
