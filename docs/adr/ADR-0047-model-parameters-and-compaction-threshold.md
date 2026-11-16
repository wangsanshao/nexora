# ADR-0047：模型参数（reasoning/verbosity/service tier）与压缩阈值的配置

## 状态

Accepted（本地验收：类型检查与完整 Vitest；未做跨平台验收）

## 背景

Codex `config.toml` 的 `model_reasoning_effort`、`model_reasoning_summary`、`model_verbosity`、`service_tier`、`model_auto_compact_token_limit`（及 `_scope`）、`model_post_turn_compact_threshold_percent` 此前被识别但报 `CONFIG_UNSUPPORTED_KEY`（ADR-0016、`docs/CODEX_CONFIG_ALIGNMENT.md` §3.3 的 A、B 组）。Responses 传输其实已经会读 `reasoning{effort,summary}` 与 `text.verbosity`（`adapters/model/openai-responses-request.ts`），缺的是配置暴露、跨层合并、按传输能力的校验，以及压缩阈值与 Codex 单位（token 数/百分比）的对接。

## 决策

### 规范字段在既有对象下新增叶子，Codex 键作为解析期别名

- `modelParameters.reasoning.{effort,summary}`、`modelParameters.text.verbosity`、`modelParameters.service_tier`：字段名就是 Responses 线上名，解析后的参数原样进入请求构造。
- `contextBudget.compactAtTokens`：绝对 token 阈值。
- 别名沿用 ADR-0016 的机制：在 `parseConfigPatch` 折叠为规范字段，不含别名的输出重解析是恒等；别名与规范字段不一致 → `CONFIG_INVALID`。取值枚举来自 Codex 源码（`ReasoningEffort`、`ReasoningSummary`、`Verbosity`，基线 `e5839cbc`），均为封闭枚举。Codex 的自由字符串 effort（`Custom`）与旧 `fast` 服务层级的线上取值未核实，不接受（`CONFIG_INVALID`），列入待核。
- `reasoning.summary = "none"` 表示不发送 summary（对应 Codex 对 `ReasoningSummary::None` 的处理），并压制“有 effort 且模型支持摘要时默认补 `auto`”的既有行为；没有任何叶子时不发送 `reasoning` 对象。

### 压缩阈值：不换算，互斥，同层冲突报错

token 数与比例是同一阈值的两种写法。把它们互相换算要依赖窗口，而窗口会随模型、层与 `model_context_window` 变化，换算在配置期是不稳定的。因此各自保持原单位：

- `model_auto_compact_token_limit` → `compactAtTokens`；`model_post_turn_compact_threshold_percent`（1–100）→ `compactAtRatio = percent / 100`（精确）。
- `compactAtRatio` 与 `compactAtTokens` 互斥：同一层（含别名与规范混用）同时出现 → `CONFIG_INVALID`，不择一。跨层按“最后设置其中一种的层胜出”：该层取代下层的另一种，并清除被取代字段的 origin；未触碰阈值的层保持现状。有效配置里至多一种，默认仍是 `compactAtRatio: 0.8`，未配置时有效配置与 hash 不变。
- 窗口不需要在配置期已知：有效配置里的 `contextWindowTokens` 总存在（默认 128000），`compactAtTokens` 在 `decideContextBudget` 判定时与 `window - reserveOutputTokens` 取较小值。阈值 ≥ 可用窗口则没有压缩区间，先触发 `exceeded`；这也覆盖窗口为 1、阈值极大和比例 = 1。
- `model_post_turn_compact_threshold_percent = 0` 在 Codex 表示关闭回合结束压缩；nexora 没有“关闭压缩”状态，报 `CONFIG_UNSUPPORTED_KEY` 而不是悄悄变成默认 0.8。`model_auto_compact_token_limit_scope = total` 即 nexora 唯一行为，接受并丢弃；`body_after_prefix` 需要前缀基线记账，报 `CONFIG_UNSUPPORTED_KEY`。
- 语义差（已写入对齐文档）：Codex 的 post-turn 百分比针对窗口、在回合结束后触发；nexora 针对可用窗口（扣除输出预留），在既有的回合开始前预压缩点触发；比较为严格大于而非大于等于。

### 能力校验：用户显式配置而传输不支持 → 配置错误

只有 Responses 传输有这三项的线上映射。校验分两层：

1. `resolveConfig` 在每次解析（含 Turn 切换模型）后按所选 provider 的 kind 与模型能力检查；Chat Completions 与 Messages 上出现 `reasoning`/`text`/`service_tier` → `CONFIG_INVALID`；`reasoning.summary`（非 `none`）还要求所选模型的 `reasoningSummaries` 能力。未知 provider 与 scripted provider 不在此报错，沿用运行时既有的 `provider_unknown`/`provider_kind_unavailable`。
2. Chat/Messages 的请求构造再兜底抛不可重试的 `protocol/unsupported_model_parameter`，覆盖不经过 `resolveConfig` 构造快照的路径。

判定表在 `application/model/model-parameter-support.ts`，配置层与适配器层共用。没有新增 `ModelCapabilities` 位：它属于 StepSnapshot（会被持久化与哈希），新增位会改变快照格式，而这里需要的只是“kind 支持哪些参数”。Chat Completions 实际有 `reasoning_effort`、`verbosity`、`service_tier`，但各厂商支持不一，本批不做映射，因此一律拒绝而不是部分透传。

### 项目层

这些都是模型行为参数，不涉及凭据、endpoint 或权限，沿用 `modelParameters`/`contextBudget` 现有的“项目层允许”规则（与 `temperature`、`max_output_tokens`、`compactAtRatio` 同类）；`reasoning` 与 `text` 逐叶跨层合并，项目只写 `summary` 不会抹掉用户的 `effort`。

例外：`service_tier` 仅用户层，项目层出现（别名或规范写法）→ `CONFIG_POLICY_VIOLATION`。`priority` 等层级改变计费与服务条款，是账户决策；仓库内的配置不应能在操作者不知情时抬高账单。这比 Codex 更严（Codex 的项目层 denylist 不含 `service_tier`），与 ADR-0016 “nexora 更严、不静默剔除”一致。Turn 层沿用既有规则（仅 `modelParameters`/`retryPolicy`/`model`），因此 Turn 可以调这些参数，不能改压缩阈值。

### 仍不支持的键

`plan_mode_reasoning_effort`（无 plan mode）、`review_model`（无 review 功能）、`tool_output_token_limit`（需要上下文装配管线按 token 截断工具输出，工作量与投影一致性影响较大）保持 `CONFIG_UNSUPPORTED_KEY`，理由写入对齐文档。

### schemaVersion

不升版。别名折叠不改有效配置语义；规范字段是既有对象的新增叶子，未配置时有效配置与其 hash 不变。代价：更旧的 Nexora 读到使用新规范叶子（如 `modelParameters.reasoning`）的 v4 文件会报 `CONFIG_INVALID`，而不是 `CONFIG_SCHEMA_UNSUPPORTED`；使用 Codex 别名的文件则仍得到明确的 `CONFIG_UNSUPPORTED_KEY`。若希望旧版给出“需要升级”的提示，可在合并时统一升到 5（恒等迁移，同 3 → 4），由 leader 与并行任务一并决定。

## 替代方案

### 在配置期把 token 阈值换算成比例（或反之）

窗口在配置期不稳定（`model_context_window` 可在更高层覆盖，Turn 可切换模型），换算会让同一份文件在不同层顺序下得到不同阈值，且舍入会悄悄改变操作者写的数。否决。

### 同层同时给出两种阈值时取较小者（Codex 两个阈值都生效）

Codex 的两个阈值作用于不同时机（回合内 vs 回合结束），取较小者在 nexora 单一预压缩点上不是它们的等价物。按“冲突报错而不是静默择一”的要求，拒绝。

### 在 `ModelCapabilities` 上新增 effort/verbosity/tier 能力位

快照格式变更（持久化、哈希、迁移）换来的只是 kind 级别的静态表，不值得。否决。

### Chat/Messages 上静默忽略这些参数

操作者要求的行为不会出现在请求里，违背“不静默忽略”。否决。

### 允许项目层设置 `service_tier`

见上，计费面的决定不应由仓库作出。否决。

## 后果

- 新增 7 个 Codex 键进入“已处理”词表（16 处理 + 92 识别不支持 = 108）；`codex-compat.test.ts` 的对账断言随之调整。
- `ConfigContextBudget.compactAtRatio` 变为可选，`compactAtTokens` 与之互斥；消费者通过 `decideContextBudget` 读取，TUI 状态行把 token 阈值显示为其占可用窗口的比例。
- 合并 `contextBudget`/`modelParameters` 的逻辑不再是浅展开：`reasoning`/`text` 逐叶合并，阈值互斥取代。
- 新增 `reasoning` 的取值（`xhigh`、`max`、`ultra`、`persistent`）对 OpenAI 以外的 Responses 兼容端点是否被接受未验证，目前原样透传。

## 验证

1. `test/application/config/model-params.test.ts`：别名折叠与幂等、封闭枚举（含自定义 effort/`fast` 拒绝）、别名与规范冲突、两种阈值同层冲突与跨层取代及 origin、百分比往返精确、`percent = 0`/`body_after_prefix` 的 `CONFIG_UNSUPPORTED_KEY`、项目层规则（含 `service_tier`）、逐叶合并、Turn 层、传输能力校验（Chat/Messages 拒绝、Responses 接受、`reasoningSummaries` 能力、`none` 例外、Turn 切换模型）。
2. `test/application/agent/context-budget.test.ts`：绝对阈值、窗口 1、极大值、比例 = 1、预留输出后的钳制、互斥与非法值。
3. `test/adapters/model/model-parameters-wire.test.ts`：Responses 请求构造接受配置的全部取值、`none` 不上线、无空 `reasoning`；Chat/Messages 拒绝；端到端：`config.toml` 写 `model_reasoning_effort = "medium"` 后 Responses 请求体含 `reasoning`。
4. `test/tui/status.test.ts`：token 阈值的显示比例。
