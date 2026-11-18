# ADR-0007：不可变 StepSnapshot

## 状态

Accepted

## 实施状态

`StepSnapshot` capture functional core 已接入 Thread actor：完整 Snapshot、SamplingStep 创建与 pending steer 消费由同一条 `samplingStep.started` DurableRecord 原子提交，append acknowledgment 后才返回；replay 会重新验证并恢复 validated/frozen identity。`visibleSpecsHash` 与 fragment `contentHash` 的 canonical producer/verification、基础 ContextManager/ToolRegistry 与最小 JSONL persistence 已实现；本 ADR 在阶段 2 验证范围内 Accepted。

### 阶段 6 配置 revision 补充（2026-11-04）

Thread 保留创建时的 config revision；每次 sampling 的 `StepSnapshot.configRevision` 保存本次 invocation/per-turn 实际生效的配置标识，不再要求等于 Thread 初始值。该标识由已校验、冻结的应用层配置同步提供给 MaterialSource，经 actor 捕获并随完整 Snapshot 持久化；未提供独立运行配置时使用 Thread 初始值。历史 journal 不重写，replay 仍严格验证 Snapshot 的形状、非空 revision、Step ID、steer、context 顺序和 hash。模型、工具或公共协议不能直接修改配置标识。

## 背景

一次 SamplingStep 从捕获输入到模型响应完成之间会跨越多个 `await`。在此期间，用户可能提交 steer，工具 registry、配置、策略或工作区状态也可能变化。如果 Agent loop 在请求构造、响应解释和工具执行时反复读取“最新状态”，同一次模型请求就会同时依赖多个时间点，无法确定性重放，也无法说明模型实际看到了什么。

阶段 2 已在 actor mailbox 中让 `samplingStep.started`、pending steer 消费与完整 StepSnapshot 捕获形成同一原子边界。当前实现覆盖内存 journal/replay 语义，但不等于 production JSONL persistence 或 durability barrier 已完成。

## 决策

### Snapshot 由 Thread actor 在 SamplingStep 边界捕获

后台 Turn task 只能提交 Step ID/ordinal。Thread actor 在串行 mailbox 中：

1. 校验目标 Turn 和 task token；
2. 在单一定序点读取一次 detached/frozen ThreadState view 和 `Clock`；
3. 同步调用注入的 `MaterialSource`，取得 model、tools、environment、context 与 policy 的非权威纯材料；
4. 由 actor/state 权威注入 Step ID、捕获时间与 consumed steer，并采用同步应用配置提供的当前 `configRevision`（未提供时为 Thread 初始值），组装最终 StepSnapshot；
5. 用同一条 `samplingStep.started` DurableRecord 原子保存完整 Snapshot、consumed steer 和 Step 创建事实；不得另写 `stepCaptured` 记录；
6. 等待 append acknowledgment，成功后才返回 detached、deep-frozen Snapshot 给 Turn task。

`MaterialSource` 必须同步、无 I/O、无 `await`，不能返回最终 Snapshot或决定 consumed steer。阶段 6 允许其转发已经校验、冻结的应用配置 revision，不能读取最新配置文件或凭据；其他身份和 steer 仍由 actor/state 注入。它提供的 `visibleSpecsHash`/`contentHash` 必须匹配 canonical hash，parse/replay 会 fail closed。

后台 task 不得通过多次 `actor.state()` 调用自行拼接 Snapshot；外部 sampling lifecycle command 也不能绕过该入口，Thread actor 与 supervisor 均会拒绝它们。

### Snapshot 是 JSON-safe 值对象

Snapshot 至少包含：

```ts
interface StepSnapshot {
  readonly id: SamplingStepId;
  readonly capturedAt: IsoTimestamp;
  readonly model: {
    readonly provider: string;
    readonly model: string;
    readonly capabilities: ModelCapabilities;
    readonly opaqueStateCompatibilityKey: string | null;
    readonly parameters: JsonObject;
    readonly outputSchema: JsonObject | null;
  };
  readonly tools: {
    readonly catalogRevision: string;
    readonly visibleSpecsHash: string;
    readonly entries: readonly ResolvedToolRef[];
    readonly visibleSpecs: readonly CapturedToolSpec[];
  };
  readonly environment: {
    readonly cwd: string;
    readonly workspaceRoots: readonly string[];
    readonly platform: NodeJS.Platform;
    readonly shell: string;
    readonly gitHead: string | null;
  };
  readonly context: {
    readonly windowId: string;
    readonly itemIds: readonly ModelItemId[];
    readonly consumedSteerItemIds: readonly ModelItemId[];
    readonly fragments: readonly CapturedContextFragment[];
    readonly estimatedTokens: number;
    readonly compactionCheckpointId: string | null;
  };
  readonly configRevision: string;
  readonly policyRevision: string;
}
```

`CapturedToolSpec` 保存本 Step 实际发送给模型的有界 JSON Schema；`CapturedContextFragment` 保存受单项与总量上限保护的指令/上下文内容及其 `contentHash`；fragment 在捕获时由 `captureStepSnapshot` 按 priority 升序、同级按 key 排序（ADR-0050），已落盘的 Snapshot 不再重排。`key`、`role`、`priority` 与数组顺序目前不在任何哈希内（只有 `contentHash`），是否纳入 `contextHash` 的评估见 ADR-0050。`context.itemIds` 必须是经过当前 provider/`opaqueStateCompatibilityKey` 兼容性过滤后真正进入 request 的有序、request-visible IDs；不兼容 opaque canonical item 未来仍保留，但在捕获本次 request-visible context 时排除。`consumedSteerItemIds` 与 `fragments` 是数组，`compactionCheckpointId` 显式为 `string | null`。`ModelRequest.input` 必须与 `itemIds` 完全同序匹配。

ModelRequest 构造只能使用 Snapshot 内的 visible specs、captured fragments，以及由 `itemIds` 引用的不可变 canonical ModelItem；不得再次读取“最新”的配置、策略、项目指令或 registry。

`id`、`capturedAt`、`configRevision` 与 consumed steer 已由 actor/state 权威提供；环境和 policy 等非权威材料来自同步 `MaterialSource`。确定性比较针对这些输入完全相同的完整 Snapshot；测试也可单独比较排除身份与时间的 canonical capture body。

Snapshot 不保存：

- API key、Authorization header 或 credential provider；
- tool handler、Provider SDK client、MCP client；
- AbortController、AbortSignal 或 Promise；
- 数据库连接、文件句柄或其他 runtime 对象；
- 原始 chain-of-thought。

`parseStepSnapshot` 对一组已知 credential 字段名做 fail-closed 拒绝，这只是阻止明显误放的 guard，不是任意 secret scanner，也不证明自由文本不含 secret。未来如需在 Snapshot 中表达 credential reference，必须引入不能承载 secret value 的专用类型，不能放宽此 guard 或复用任意字符串/JSON 字段。

### Snapshot 固定本 Step 的解释边界

Snapshot 捕获后：

- 新 steer 只影响未来 Step；
- registry refresh 只影响未来 Step；
- model/config/policy 变化只影响未来 Step；
- 当前 response 的 tool calls 必须使用 Snapshot 对应的 runtime ToolRouter snapshot 解释；
- 下一次 sampling 重新捕获新的 Snapshot。

可持久化 Snapshot 的目标是保存本 Step 实际发送给模型的有界 `visibleSpecs`、`entries`、revision 和 hash，使 registry revision 被淘汰后仍可审计模型所见 Schema。只有 runtime handler snapshot 留在应用层，不进入 DurableRecord；两者通过 `catalogRevision + visibleSpecsHash` 配对。当前已实现 canonical hashing producer 和 hash/content verification，`visibleSpecsHash`/fragment `contentHash` 与内容不匹配会 fail closed。

### Replay 必须重新建立 validated/frozen identity

Journal 的 raw clone 只保证存储隔离，不保证对象已经通过领域验证。Reducer 在恢复 `samplingStep.started` 时必须调用 `parseStoredStepSnapshot`，重新验证并冻结 Snapshot，同时校验 Step ID、consumed steer、config revision、context refs 与顺序。`ThreadState` 和 `ProjectionStore` 的 clone 同样必须 rehydrate validated/frozen identity；不能信任反序列化对象或只在原进程有效的 `WeakSet` 标记。CoreEvent 不投影完整 Snapshot。

### Runtime limits 与 storage schema ceiling 分离

Runtime capture limits 控制当前进程创建新 Snapshot 时的预算，并必须在 Actor 构造时验证为 storage schema v1 ceiling 的自洽子集；Actor 持有其 detached/frozen 副本，调用方后续修改配置不能改变捕获边界。storage schema v1 ceiling 是稳定的 decode hard cap，replay 必须按 schema 常量验证，不能读取当前 runtime 配置来决定历史 record 是否可解码。若要以 breaking 方式收紧已发布 v1 的可接受范围，必须引入新的 storage schema 或显式 migration，不能静默改变 v1 reader。

### 阶段 2 不实现 Compaction

ContextSnapshot 必须有 item、UTF-8 byte 和保守 token estimate 的硬上限。超限时返回稳定错误并 fail closed；阶段 2 不自动压缩历史。正式 compaction checkpoint 属阶段 4。

## 替代方案

### 后台 task 直接读取最新 ThreadState

未采用。多个 `await` 之间可能插入 steer 或配置变化，同一请求会依赖不一致状态。

### Snapshot 只存在内存

未采用。崩溃或重放后无法知道当时使用的 model、tool catalog 和 context 前缀。

### Snapshot 保存 runtime handler 和 SDK client

未采用。这些对象不可序列化、包含敏感或生命周期状态，也会把 domain 绑定到 adapter。

## 后果

- 每次模型请求都有明确、可审计的输入边界。
- Snapshot 字段会增加 journal 体积，需要严格大小上限。
- Tool registry 必须能根据 revision/hash 提供匹配的 runtime snapshot。
- 捕获失败不会创建部分 SamplingStep。
- 阶段 2 ContextManager 可以保持简单确定性实现，完整 compaction 延后。

## 验证

### 已验证

1. Turn task 只提交 Step ID/ordinal；pending steer 消费、完整 Snapshot 与 SamplingStep 创建在同一 actor 定序点和同一条 `samplingStep.started` Record 中完成，append acknowledgment 后才返回；
2. 同步 `MaterialSource` 只提供无 I/O/await 的非权威纯材料，actor/state 权威注入 ID、时间、config revision 和 consumed steer；
3. Snapshot 是 detached/deep-frozen 的 JSON-safe 值，不含 credential、handler、client、signal、Promise 或连接对象，捕获后修改 source 对象、registry、config、environment 或 transcript 不改变旧 Snapshot；
4. actor 与 supervisor 拒绝外部 sampling lifecycle command，后台 task 不能绕过捕获入口；
5. reducer 通过 `parseStoredStepSnapshot` 在 replay 时重新建立 validated/frozen identity，并校验 Step ID、consumed steer、config revision、context refs 与顺序；`ThreadState` 和 `ProjectionStore` clone 后会 rehydrate；
6. Journal raw clone 不被当作 validated Snapshot，CoreEvent 不泄漏完整 Snapshot；
7. runtime capture limits 与稳定的 storage schema v1 decode hard cap 已分离，历史 record 的解码不依赖当前 runtime 配置。

### 阶段 2 验证结果

1. canonical hash producer/verification 已实现，`visibleSpecsHash` 与 `contentHash` 必须对应实际内容，否则 parse/replay fail closed；
2. 基础 ContextManager/ToolRegistry 已完成 request 构造与 provider compatibility 校验，并验证 `ModelRequest.input` 与 request-visible `itemIds` 完全同序；
3. Snapshot record、replay 与最小 JSONL journal 已通过阶段 2 验证；production durability barrier、schema migration 与完整 persistence hardening 留阶段 3/4。

## 复审条件

- StepSnapshot 无法在不复制超大 payload 的情况下持久化；
- Provider 要求不可序列化的请求状态；
- ToolRouter snapshot 无法仅通过 revision/hash 配对；
- 引入 compaction、远程执行或跨设备恢复；
- 同一 SamplingStep 需要动态改变工具或策略。
