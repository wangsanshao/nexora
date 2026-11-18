# ADR-0037：Token Estimate 与 Exact Usage 分离

## 状态

Accepted

## 背景

ContextManager 在请求前需要判断是否接近模型窗口，但 Provider 只在请求后返回 exact usage。本地 tokenizer 可能增加 20+ MB 体积，模型与 encoding 映射也会变化。把 estimate 当 exact usage 会导致错误计费、错误 compaction 或 context overflow。

证据见 [Tokenizer Timebox](../spikes/tokenizer.md)。

## 实施状态

阶段 4 已实现 estimator 与预请求预算；阶段 6 补齐 exact usage 的持久化：`samplingStep.completed` 记录 `inputTokens`/`outputTokens`/`totalTokens`/`cachedInputTokens`/`reasoningOutputTokens`/`serviceTier` 与 provider `requestId`，reducer 在持久化边界重新校验字段之间的一致性。TUI 与 app-server 分别展示 `estimatedTokens` 与 exact usage，两者不合并、不互相覆盖；provider 未报告时 exact usage 为 null 而不是 0。

## 决策

- 请求前值命名并建模为 `estimatedTokens`，只用于预算、reserve 和 compaction 决策。
- 请求后值为 Provider `usage`，独立保存，不能被本地 estimate 覆盖。
- 所有请求前预算还必须预留 output、tool specs、pending tool outputs 和 Provider overhead。其中 context fragment 与 tool specs 自 ADR-0050 起由 `estimateFragments`/`estimateToolSpecs` 计入压缩触发估算；output reserve 仍由 `reserveOutputTokens` 配置，pending tool outputs 与 Provider overhead 仍靠软阈值与 Provider context-limit 兜底。
- 未知模型/encoding 的 UTF-8 byte 值只作为 heuristic，不宣称是任意 tokenizer 的上界；它必须配合额外 safety factor、较低软阈值和输入硬上限。接近阈值时提前 compact 或 fail closed，并保留 Provider context-limit 错误处理。
- Model metadata 明确 encoding 且实际利用率需要时，才启用受控 exact tokenizer adapter。
- 首版不把 `tiktoken` 作为 runtime dependency；阶段 4 若需要 exact preflight，优先复审纯 JS 定向 encoding 方案。
- 本地 tokenizer 只估算本地可见内容，不能声称覆盖 Provider hidden tokens、image tokens 或服务端处理。

## 替代方案

### 所有模型统一字符数除四

未采用。CJK、emoji、代码和不同 encoding 会使该启发式低估，不能作为安全硬门槛。

### 始终安装 exact tokenizer

暂不采用。它增加显著分发体积，仍无法覆盖未知模型、Provider hidden overhead 和所有多模态输入。

### 使用请求后的 usage 预测当前请求

不可行。Usage 到响应后才可用，只能用于观测、校准和后续回合。

## 后果

- 已知 encoding 可以获得可回归的本地 estimate，未知 encoding 不会被虚假标记为精确或绝对上界；
- 未知模型需要更大 reserve、较低软阈值和 Provider 错误兜底，可能更早 compaction，降低窗口利用率；
- exact tokenizer 可按真实需求接入，不污染初始公开包；
- telemetry 必须区分 estimate 与 exact usage。

## 验证

- 英文、CJK、代码、emoji、whitespace corpus 的两个 o200k 实现结果一致；
- byte heuristic 在已知 `o200k_base` fixture 上不低于 exact count，且文档明确不把该结果推广到未知 encoding；
- 未知 encoding 使用 safety factor、较低软阈值和硬输入上限，并测试接近阈值时 compact/fail-closed；
- 未来 ContextManager 测试必须证明 estimate、reserve、exact usage 字段不混用；
- tokenizer adapter 升级需有 golden corpus 和 package-size review。

## 复审条件

- Context 利用率、未知 encoding 偏差或 compaction 质量证明 byte heuristic 不可接受；
- 支持 image/audio 或 Provider-specific token accounting；
- model metadata 提供稳定、版本化 encoding 信息；
- tokenizer 体积、性能或供应链风险显著变化；
- Provider usage 与本地 estimate 长期偏差导致产品问题。
