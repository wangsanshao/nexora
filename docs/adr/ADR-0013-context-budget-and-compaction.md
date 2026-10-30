# ADR-0013：Context 预算与 Compaction Checkpoint

## 状态

Proposed

估算、预算判定与压缩计划已实现（`TokenEstimator`、`decideContextBudget`、`planContextCompaction`）；durable checkpoint record 与 snapshot 激活校验尚未实现，因此本条仍是草案。

## 背景

长线程最终会超出模型窗口。若在内存里临时裁剪上下文，进程崩溃或 resume 后无法复现同一输入，也无法证明被裁剪的内容与 canonical journal 一致。阶段 4 要求：所有内容有硬上限；压缩必须落成 durable checkpoint；checkpoint 完整持久化前不得被使用；恢复时安装最后一个有效 checkpoint 再重放之后的 records。

`TECHNICAL_DESIGN` 10.4 定义了 `CompactionCheckpoint` 字段，但没有固定首版压缩策略、载荷形式和激活规则。Token 估算与 exact usage 的边界见 [ADR-0037](./ADR-0037-token-estimation.md)。

## 决策

### 预算判定

- 请求前只使用 `estimatedTokens`；Provider 返回的 `usage` 单独保存，二者不互相覆盖。
- `availableTokens = contextWindowTokens - reserveOutputTokens`，`compactAtTokens = floor(availableTokens × compactAtRatio)`，`compactAtRatio` 默认 0.8。
- 三态结果：`ok`、`compact`、`exceeded`。`exceeded` 必须 fail closed（`context_window_exceeded`），不做静默截断或丢弃。
- 估算器是面向未知 encoding 的保守 byte heuristic（默认 3 UTF-8 bytes/token），不宣称是任意 tokenizer 的绝对上界；阈值必须保留 reserve 与软阈值余量。

### 首版压缩策略：确定性 head-drop

- Record 中 `strategy` 取值 `"drop_oldest"` 或 `"summarized"`，`summaryItem: ModelItem | null`。
- 首版只实现 `"drop_oldest"`：保留最新项，按 token 目标从最旧开始丢弃，且**永不拆散 `tool_call` 与它被保留的 `tool_output`**；至少保留一条最新 item。
- 首版不产生模型摘要，不做额外 Provider 调用。`"summarized"` 预留字段，后续实现时必须同时补齐摘要的持久化、脱敏与失败回滚。
- `phase` 语义：`pre_turn` 必须发生在该 Turn 的第一个 SamplingStep 之前；`mid_turn` 必须发生在已有 SamplingStep 之后。reducer 在 apply 时按当前 Turn 的 step 数校验，capture 按同一规则推导 phase。

### Checkpoint 载荷：引用式

Checkpoint record 保存：

```ts
interface CompactionCheckpoint {
  checkpointId: string;              // 由 threadId + sourceRecordSequence + strategy + retainedItemIds 派生
  previousCheckpointId: string | null;
  reason: "context_limit" | "manual" | "model_switch";
  phase: "pre_turn";
  sourceRecordSequence: number;      // 计划所基于的最后一条 record
  retainedItemIds: readonly ModelItemId[];
  droppedItemIds: readonly ModelItemId[];
  baselineHash: string;              // retained/dropped 划分与 token 统计的 canonical hash
  strategy: "drop_oldest" | "summarized";
  summaryItem: ModelItem | null;     // 首版恒为 null
  tokenAccounting: {
    estimatedTokensBefore: number;
    estimatedTokensAfter: number;
    targetTokens: number;
    providerUsage: null;             // exact usage 不写入 checkpoint
  };
}
```

- 不保存 `retainedItems` 完整对象：item 内容仍由 `modelItem.appended` records 重放恢复，避免内容重复落盘和新增敏感数据面。
- 安装 checkpoint 时必须逐项校验 `retainedItemIds` 在重放状态中存在、顺序一致、`baselineHash` 匹配，否则 fail closed。

### 激活规则

- checkpoint 必须通过 `append → barrier` 成为 durable record 后才能被 StepSnapshot 引用。
- `StepSnapshot.context.compactionCheckpointId` 非空时，`context.itemIds` 必须与对应 checkpoint 的 `retainedItemIds` 完全一致（顺序与集合），否则 capture 与 replay 都 fail closed。
- 恢复时安装最后一个有效 checkpoint，再从 `sourceRecordSequence + 1` 开始重放后续 records；checkpoint 本身是普通 durable record，不绕过 reducer。
- 压缩失败或 checkpoint 未确认时，继续使用原上下文或直接 `context_window_exceeded`，不得使用半成品 checkpoint。

## 替代方案

### 首版直接做模型摘要

未采用。压缩会引入一次模型调用，需要额外的延迟、成本、审批、脱敏与失败回滚设计；在确定性链路验证前，摘要会把"压缩是否可信"与"模型输出是否可信"耦合成一个不可分故障点。schema 已预留 `"summarized"`。

### Checkpoint 保存 retainedItems 完整快照

未采用。内容会重复写入 journal、放大隐私面，并与 canonical records 形成两份可能不一致的事实源。

### 内存内裁剪，不落 checkpoint

未采用。崩溃或 resume 后无法复现同一输入，违反阶段 4 退出条件。

### 超窗口时静默截断最旧内容

未采用。会静默改变模型输入且无审计记录；必须显式 fail closed 或走 durable checkpoint。

## 后果

- 压缩决策是纯函数，可在无 Provider 环境下重放与测试；
- 旧内容被彻底丢弃而非摘要，长线程语义保留弱于模型摘要方案，需要后续 `"summarized"` 补齐；
- checkpoint 只存引用，安装时必须重放校验，恢复成本随线程长度增长；
- 每次压缩增加一条 durable record 与一次 barrier。

## 验证

- checkpoint 未 barrier 时 StepSnapshot 不能引用；
- 恢复时安装最后一个 checkpoint 并从其后继续重放，状态与压缩前一致（除被丢弃的 item）；
- 压缩不拆散 `tool_call` / `tool_output` 配对，不产生孤立 output；
- `context_window_exceeded` 在估算超窗口时 fail closed；
- CJK、代码与 ASCII corpus 下 estimate 保持保守，不冒充 exact usage；
- snapshot 引用缺失、顺序不一致或 `baselineHash` 不匹配的 checkpoint 时 fail closed。

## 实现进度

已落地：

- `TokenEstimator` + `HeuristicTokenEstimator`（3 UTF-8 bytes/token）、`decideContextBudget`、`planContextCompaction`；
- `CompactionCheckpoint` 类型与 `createCompactionCheckpoint`：`checkpointId` 由 threadId/来源 sequence/strategy/保留窗口派生，`baselineHash` 覆盖保留/丢弃划分与 token 统计；
- durable record `context.compacted`：reducer 校验 strategy（首版仅 `drop_oldest`）、phase（仅 `pre_turn`）、来源 sequence 必须早于当前记录、checkpoint 链、划分完整性、保留顺序与两个 hash；`checkThreadInvariants` 在 replay 时重复同样校验；
- CoreEvent `context.compacted` 仅暴露计数与 token 统计，不暴露 item 内容；public draft 暂不投影。

- `StepSnapshot.context.compactionCheckpointId` 引用校验：capture 与 replay 共用 `describeStepSnapshotCheckpointProblem`，要求 checkpoint 已存在、`context.itemIds` 与 `retainedItemIds` 完全一致、且 checkpoint 来源 sequence 早于 step；`checkThreadInvariants` 对最终状态重复校验。

- 自动压缩：`ThreadActor` 可配置 `contextBudget`（estimator + window + reserve + ratio + target + keepLatestItems）。capture 前按窗口使用量判定，超阈值时生成计划、追加 `context.compacted` 并 `barrier`，确认后才用新 checkpoint 构造 snapshot；pending steer item 强制保留，目标默认取可用窗口的一半；保留项仍超窗口则 fail closed（`context_window_exceeded`）。`context.compact` 是 internal-only command，external submission 被拒绝。
- CLI 使用 128k 窗口 / 8k 输出预留的保守预算；material source 不再自行估算，统一由 actor 写入 `estimatedTokens`。

- mid-turn 压缩：capture 时按当前 Turn 是否已有 SamplingStep 推导 `pre_turn` / `mid_turn`；reducer 拒绝错位的 phase（`Pre-turn compaction must precede...` / `Mid-turn compaction requires...`）。mid-turn 计划仍保留 tool_call/output 配对与 pending steer。

- `model_switch`：capture 时比较当前 material 的 `provider/model` 与本 Thread 最后一个 SamplingStep snapshot 的 model；不同则 checkpoint `reason` 记为 `model_switch`。policy 的 `compactOnModelSwitch` 为 true 时，即使低于软阈值也会触发压缩（仍需计划真的能丢弃内容）。

未落地：`"summarized"` 模型摘要、Provider context-limit 错误映射。

## 复审条件

- 长线程质量证明 head-drop 不可接受，需要提前实现 `"summarized"`；
- Provider context-limit 错误、image/audio token 或 hidden overhead 超出当前估算模型；
- mid-turn 压缩成为阶段 4/5 阻塞项；
- checkpoint 数量导致恢复或 journal 体积超出约定上限；
- 需要跨模型切换或 manual compaction 的独立 reason 语义。
