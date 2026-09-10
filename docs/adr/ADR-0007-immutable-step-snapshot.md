# ADR-0007：不可变 StepSnapshot

## 状态

Proposed

## 实施状态

本提交已实现 `JsonValue`、`StepSnapshot`/`parseStepSnapshot`、`ModelRequest`、Provider-neutral event/error 与 scripted fake 的基础合同。尚未实现 actor capture、Snapshot DurableRecord/replay、canonical hash producer/verification、response collector、OpenAI adapter、ToolRegistry/scheduler、canonical tool/opaque records、machine-readable public DTO projector 和 model-tool loop；本 ADR 保持 Proposed，阶段 2 未完成。

## 背景

一次 SamplingStep 从捕获输入到模型响应完成之间会跨越多个 `await`。在此期间，用户可能提交 steer，工具 registry、配置、策略或工作区状态也可能变化。如果 Agent loop 在请求构造、响应解释和工具执行时反复读取“最新状态”，同一次模型请求就会同时依赖多个时间点，无法确定性重放，也无法说明模型实际看到了什么。

阶段 2 的目标是在 actor mailbox 中让 `samplingStep.started`、pending steer 消费与完整 StepSnapshot 捕获形成同一原子边界；当前只实现了快照值对象和解析/验证基础，actor capture 与持久化仍未实现。

## 决策

### Snapshot 由 Thread actor 在 SamplingStep 边界捕获

后台 Turn task 只能提交捕获请求。Thread actor 在串行 mailbox 中：

1. 校验目标 Turn 和 task token；
2. 读取当前 pending steer 与确定的 transcript 前缀；
3. 解析本 Step 使用的 model、tool snapshot、环境、配置和策略 revision；
4. 创建 StepSnapshot；
5. 用同一条 `samplingStep.started` DurableRecord 原子保存 Snapshot、consumed steer 和 Step 创建事实；不得另写 `stepCaptured` 记录；
6. 该 Record 获得 actor acknowledgment 后，返回 detached、只读快照给 Turn task。

后台 task 不得通过多次 `actor.state()` 调用自行拼接 Snapshot。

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

`CapturedToolSpec` 保存本 Step 实际发送给模型的有界 JSON Schema；`CapturedContextFragment` 保存已经规范化、排序并受单项上限保护的指令/上下文内容及其 `contentHash`。`context.itemIds` 必须是经过当前 provider/`opaqueStateCompatibilityKey` 兼容性过滤后真正进入 request 的有序、request-visible IDs；不兼容 opaque canonical item 未来仍保留，但在捕获本次 request-visible context 时排除。`consumedSteerItemIds` 与 `fragments` 是数组，`compactionCheckpointId` 显式为 `string | null`。`ModelRequest.input` 必须与 `itemIds` 完全同序匹配。

ModelRequest 构造只能使用 Snapshot 内的 visible specs、captured fragments，以及由 `itemIds` 引用的不可变 canonical ModelItem；不得再次读取“最新”的配置、策略、项目指令或 registry。

`id`、`capturedAt`、环境值和所有 revision 未来由 actor 的显式 capture input/dependency 提供。确定性比较针对这些输入完全相同的完整 Snapshot；测试也可单独比较排除身份与时间的 canonical capture body。Actor capture 当前尚未实现。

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

可持久化 Snapshot 的目标是保存本 Step 实际发送给模型的有界 `visibleSpecs`、`entries`、revision 和 hash，使 registry revision 被淘汰后仍可审计模型所见 Schema。只有 runtime handler snapshot 留在应用层，不进入 DurableRecord；两者未来通过 `catalogRevision + visibleSpecsHash` 配对。当前只解析并保留 `visibleSpecsHash`/fragment `contentHash` 字符串；canonical hashing producer 和 hash/content verification 尚未实现，不能据此宣称 hash 已与内容绑定。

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

当前 `parseStepSnapshot` 和 validated identity 只证明：值已在本进程内通过 JSON-safe 结构、预算、字段与交叉不变量、已知 credential 字段 guard，并被 detached/deep-frozen；`WeakSet` identity 只标记这个已验证对象。它们不证明输入来源可信，不证明 Snapshot 由 actor 捕获或已持久化，也不证明 `visibleSpecsHash`/`contentHash` 与内容匹配。

阶段 2 接受本 ADR 前还必须验证：

1. pending steer 消费与 Snapshot/Step 创建在同一 actor 定序点完成；
2. 相同 actor state、显式 capture input（包括 ID、时钟和环境）得到完全相同 Snapshot；canonical capture body 不依赖对象身份或读取时机；
3. Snapshot 返回后修改 registry、config、environment 或 transcript 不改变旧 Snapshot；
4. canonical hash producer/verification 能证明 `visibleSpecsHash` 与 `contentHash` 对应实际内容；
5. Snapshot 不含 credential、handler、client、signal、Promise 或连接对象；
6. registry refresh、steer 和配置更新只影响下一 Step；
7. provider compatibility filtering 在 actor capture 时完成，`ModelRequest.input` 与 request-visible `itemIds` 完全同序；
8. item、byte 和 token estimate 超限时不发起 Provider 请求；
9. replay 能恢复每个 SamplingStep 对应的 Snapshot。

## 复审条件

- StepSnapshot 无法在不复制超大 payload 的情况下持久化；
- Provider 要求不可序列化的请求状态；
- ToolRouter snapshot 无法仅通过 revision/hash 配对；
- 引入 compaction、远程执行或跨设备恢复；
- 同一 SamplingStep 需要动态改变工具或策略。
