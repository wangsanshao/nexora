# ADR-0045：SDK 化的多 Provider 传输与配置驱动模型选择

## 状态

Accepted（2026-11-05，本地 macOS 验收）

P1 落地"依赖与政策"：两个 SDK 按精确版本加入，`verify-pack` 的依赖 allowlist、许可证断言与 SBOM 已更新，ADR-0026 从"零依赖"改写为"受控依赖集"。

P2 落地"Responses 传输迁移"：`OpenAiResponsesSdkClient` 取代自实现的 `OpenAiResponsesHttpTransport`，`openai-responses-sse.ts` 与 `openai-responses-http-transport.ts` 已删除。事件映射（`OpenAiResponsesModelProvider`）未改动，42 个映射测试原样通过；wire 级 16 个测试与 42 个客户端行为测试全部通过。

迁移中保留与让渡的语义：

- **保留**：请求体上限（在 JSON.stringify 之前逐节点计算）、每次请求解析凭据、`Authorization` 头值校验、`x-request-id`（含回退头）清洗、`retry-after` 解析与钳制、非 2xx 的 `http` 分类与可重试判定、`aborted`/`timeout`/`transport` 分类、`maxRetries: 0`。
- **保留但换实现**：不跟随重定向改为 `fetch(redirect: "manual")`——`error` 会把 3xx 变成可重试的 transport 失败，`manual` 让 302 仍映射为不可重试的 `http`。
- **保留**：非 `text/event-stream` 的 200 仍报 `protocol/unexpected_content_type`。
- **让渡给 SDK**：SSE 分帧（LF/CRLF/多行 data/注释）、连接与头部超时、坏帧的 JSON 合法性。原始帧字节上限随之改为**事件字节上限**（序列化后的 SDK 事件）。
- **行为变化**：坏 JSON 帧不再报 `protocol/invalid_openai_event`，而是作为可重试的 `transport` 失败上报；此时尚未产出任何 item，重试安全。

P3 落地"配置 v3 与 ProviderRegistry"：

- `schemaVersion: 3` 增加 `model: { provider, id }` 与 `providers`（每个厂商：`kind`、`baseUrl`、可选 `credential`/`discovery`、`models[]`）。
- `application/model/provider-registry.ts` 把「选择」解析成「目标」：kind、baseUrl、capability 预设、凭据引用、模型预算。描述符只能**收窄** kind 的能力，声明超出协议能力会报 `provider_kind_unavailable`。
- `provider` / `modelName` 保留为 `model` 的**投影**：resolver 在合并每层后归一化，`EffectiveConfig` 的这两个字段语义不变，所有既有消费者无需改动。
- origin 按选择的两半分别归属：只切 `provider` 的层不会被误记为"也选了模型 id"，`openai_model_required` 规则因此保持有效。
- `providers` 只允许用户层；项目层出现即策略违规，`turn` 层只允许 `model`。
- `config read` 打印 `providers` 时只给名称、kind、模型 id 与凭据引用，**不打印 baseUrl**（网关路径常含租户标识）。
- 尚未实现的 kind（`openai-chat`、`anthropic-messages`）在运行期报 `provider_kind_unavailable`，未知 provider 名报 `provider_unknown`；两者都是协议类失败，不会静默退回 OpenAI。

P4 落地"per-Turn 模型解析"：

- `AgentClientOptions.resolveModelProvider: (selection) => Promise<ModelProvider>`；CLI 侧由 `ProviderRuntime.resolveModelProvider` 提供，复用同一份凭据与测试 seam。
- `AgentClientTurnOptions.configOverrides` 接受 `model`；Turn 开始时先解析 provider，再做任何能力判断——带图的 Turn 用**将要运行的**模型判断 `imageInput`，而不是客户端打开时的模型。
- 快照与 span 改用该 Turn 的模型：`#material` 与 `nexora.turn` span 都读 `#turnModel`，因此 journal 里逐 Turn 记录的 `ResolvedModel` 与实际执行一致；actor 已有的 `isModelSwitch` 检测（含 `compactOnModelSwitch`）因此对模型切换生效。
- sampling 配置 revision 纳入所选模型，切换模型会让该 Turn 的配置 revision 变化。
- 没有 resolver 的客户端收到 `model` 覆盖时报 `model_switch_unavailable`，不静默沿用原 provider。

P5 落地 `openai-chat` 适配器：

- `adapters/model/openai-chat-model-provider.ts`：`chat.completions` 流式映射到同一套 neutral event（文本、工具调用、usage、`finish_reason: length` → `incomplete`）。
- 线协议表达不了的项被**丢弃而不是近似**：reasoning summary 与 opaque state；适配器因此拒绝声明 `providerOpaqueState`，`opaqueStateCompatibilityKey` 恒为 null。（P9 修订：thinking 续接见下节。）
- 工具调用按 `index` 聚合，跨 chunk 的 `arguments` 片段拼成完整 JSON；图片走 `image_url` 的 data URL；结构化输出走 `response_format.json_schema`。
- `OpenAiChatSdkClient` 用 openai SDK，约束与 Responses 相同（`maxRetries: 0`、`redirect: "manual"`、`credentials: "omit"`），并有 loopback wire 测试覆盖成功与 400 失败路径。

P6 落地 `anthropic-messages` 适配器：

- 新增 `adapters/model/anthropic-messages-model-provider.ts`：Messages 流式事件映射到同一套 neutral event（text / tool_use / thinking / usage / `stop_reason: max_tokens` → `incomplete`）。
- **thinking 是唯一的续接状态**：带 signature 的 thinking block 转成 `provider_opaque_state`（`compatibilityKey: "anthropic:messages"`，payloadVersion 1）；无 signature 的 block 被丢弃，因为协议会拒绝重放它。
- `structuredOutput` 默认 `false` 且不允许声明为 `true`：Messages 没有 `json_schema`，静默降级会让调用方误以为答案被约束过。
- `baseUrl` 语义与 OpenAI 相反：Messages SDK 自己拼 `/v1/messages`，所以配置里是站点根（`https://api.anthropic.com`），不带 `/v1`。这是 kind 级别的约定，已写进 registry 文档。
- 顺带统一了跨 provider 的 opaque 处理：Responses 适配器遇到别的 provider 或别的 payloadVersion 的 opaque 项，从**抛错改为丢弃**。切模型后重放对方从未签发过的 payload 会被 API 拒绝，而让整个 Turn 失败比丢掉续接提示更糟；ADR 原本写的就是"丢弃"。

P7 落地 TUI 选择器：

- `/model` 打开选择器（j/k 或方向键移动，Enter 切换，Esc 取消），行内显示 `provider / model · kind · 能力提示 · 无凭据`；`/model <id>` 切当前 provider，`/model @provider <id>` 跨 provider，`/provider` 列出已配置的 provider。
- 切换只影响**之后提交**的 Turn：`TuiSession` 把选择保存下来，提交时作为 `configOverrides.model` 传给 `AgentClient`；运行中的 Turn 不受影响。
- 状态栏显示当前模型（`ready · <model> · Enter sends · Ctrl+R resume · /model · /attach <path>`）。
- 选择器数据由 `run-cli` 的 `buildTuiModels` 从配置展开：没有 `models` 清单的 provider 也会贡献当前模型，因此永远能看到"现在跑的是什么"。
- 斜杠命令在提交前拦截，拼错的模型名不会作为 prompt 发给模型。

P7 补充（TUI `/model` 持久化）：

- `/model` 选择器确认或 `/model <id>` / `/model @provider <id>` 成功后，把顶层 `model: { provider, id }` 原子写回用户层配置（`~/.nexora/config.jsonc`；若已有 `config.toml` 则写其顶层 `model = { provider = "...", id = "..." }`）：同目录临时文件 `0600` + fsync + rename，splice 替换/插入 `model` 以保留其它字段、JSONC 注释与格式；写前用同一完整 schema 校验，校验失败不覆盖原文件；无文件时创建 `{ "schemaVersion": 1, "model": ... }` 最小配置。只读取/写用户层，不改项目配置（项目层本就不能声明 `model`）；`/model` 仅打开 picker、未知模型/缺凭据与 `/provider` 均不写。
- 持久化值只是 user 层默认选择：下次启动按既有分层合并，CLI `--model` / `-c model...`、环境变量与选中的 profile 覆盖它；不改变 `--allow-model-network` 等 invocation 同意语义。
- 失败降级：持久化失败不阻断当前会话切换（仍从下一个 Turn 使用新模型），TUI notice 以 warning 提示 `Success: model <provider> / <id> (not saved: <code>)`，错误码为固定封闭词表（`model_persist_invalid_selection` / `model_persist_unreadable` / `model_persist_invalid` / `model_persist_unsupported` / `model_persist_write_failed` / `model_persist_failed`）；`config.toml` 仅在顶层可安全 splice 时写入，无法安全编辑返回 `model_persist_unsupported` 且不修改原文件；错误不泄露路径或配置内容。

P8 落地 per-provider 凭据：

- `CredentialRef` 从字面量 `"openai"` 扩成 provider 名（`^[a-z][a-z0-9_-]{0,31}$`），`SafeCredentialProvider` 按 ref 读取 `<PROVIDER>_API_KEY`（`credentialEnvName`），并可被配置里的 `credential.env` 覆盖。
- keychain 条目按 provider 分开：`security find-generic-password -s nexora -a <provider> -w`，切换 provider 不会读到别人的密钥。仍然只在 `NEXORA_KEYCHAIN=1` 时启用。
- `provider-runtime` 在所有 kind 上都用解析出的 `target.provider` 作为 ref、`target.credential.env` 作为变量名，包括 `resolveModelProvider` 造的 per-Turn provider。
- `nexora auth status` 按配置列出每个 provider 的 `status` 与 `envName`（单个 provider 时保持旧的扁平形状）；`NODE` 侧只报来源与状态，永不输出值。
- TUI 的 `/model` 行现在用真实的 credential status 决定是否可选：只有**确定缺失**才标 `no credential`，未探测到的情况不算"没有"。

未做 `auth login/logout`：把密钥交给 `security` 的唯一非交互方式是 argv（`-w <secret>`），在 `ps` 里可见；`security` 的交互式提示又无法从我们的 CLI 驱动。因此写入仍由用户自己完成，推荐用提示式命令：

```
security add-generic-password -U -s nexora -a deepseek -w   # 交互输入，不进历史
```

已知未完成：按模型重算 token 预算；三个 kind 的真实厂商联调。

## 背景

阶段 6 的 OpenAI 接入刻意选择了自实现 `node:https` + 有界 SSE（ADR-0039），理由是零依赖与完全可控。这个决定在只有一个厂商时成立，但产品需要接入多个厂商与多个模型：

- 多数厂商提供 OpenAI 兼容的 **Chat Completions**（DeepSeek、Moonshot、通义、OpenRouter、本地 vLLM/Ollama/LM Studio）；
- 少数厂商需要**原生协议**（Anthropic Messages）；
- 用户要求配置驱动的模型选择，并在 TUI 里用斜杠命令切换。

为每个协议手写传输、流式解析、错误分类和重试语义，是一条无法持续的维护路径。与此同时，`ModelProvider` 端口早已是 provider-agnostic 的（`ResolvedModel.provider: string` 加六项 `ModelCapabilities`），所以更换传输层不需要触碰领域模型。

## 决策

### 用官方 SDK 承担传输，产品语义留在 adapter

依赖（精确版本，见 ADR-0026）：

- `openai@7.51.0`：Responses 与 Chat Completions；
- `@anthropic-ai/sdk@1.5.0`：Messages。

分工：

- **SDK**：HTTP、SSE 分帧、鉴权、超时、取消、基础错误分类；
- **我们的 mapper**：事件 → `ModelItem`、reasoning summary、opaque state、工具调用拼装、字节/事件上限、`ModelProviderError` 分类。

`ModelProvider` 端口不出现任何 SDK 类型；依赖只在 adapter 内。

### 三种 kind，一个客户端工厂

```
配置 v3 ─► ProviderRegistry ─► ProviderFactory(kind)
                                  ├─ openai-responses    openai SDK responses.create({stream})
                                  ├─ openai-chat         openai SDK chat.completions.create({stream})
                                  └─ anthropic-messages  @anthropic-ai/sdk messages.stream
```

`createSdkClient(provider, credential)` 统一构造客户端，四条约束固定：

1. `maxRetries: 0`——重试只由 `application/agent/model-request-retry.ts` 决定，避免双重重试；
2. 注入自定义 `fetch`（复用 `boundedFetch`）：`redirect: "error"`、`credentials: "omit"`；
3. `timeout` 与 `AbortSignal` 由 Turn 的取消链提供；
4. 事件数与累计字节上限在 mapper 内计数，超限抛 `protocol` 类错误。

### Responses 也迁到 SDK

同一个厂商不再保留两套 HTTP 栈。迁移只替换 `OpenAiResponsesStreamClient` 的实现，事件映射保持原样，因此既有 wire 级映射测试继续有效。迁移在**一个批次内完成并删除旧传输**，不留双重实现。

### 配置驱动：providers + models + 选择

`schemaVersion: 3` 增加 `providers`（每个厂商一项：`kind`、`baseUrl`、`credential`、`models[]`、可选 `discovery`）与 `model: { provider, id }`。约束：

- `providers` 只在**用户层**生效，项目层出现即 `CONFIG_POLICY_VIOLATION`；`turn` 层只允许切 `provider`/`model`；
- `baseUrl` 必须 `https:`，`http:` 仅 loopback；禁止 query/fragment/内嵌凭据；
- 仍要求 per-invocation `--allow-model-network`，确认时列出目标 host；
- 模型条目声明 `contextWindowTokens`、`maxOutputTokens` 与 `capabilities`，缺省按 kind 给默认值。

### 能力矩阵在提交前判定

| 能力 | openai-responses | openai-chat | anthropic-messages |
|---|---|---|---|
| `toolCalls` / `parallelToolCalls` | ✓ | ✓（按模型声明）| ✓ |
| `imageInput` | ✓ | ✓（按模型声明）| ✓ |
| `structuredOutput` | ✓ `json_schema` | ✓ `response_format.json_schema` | **默认 false** |
| `reasoningSummaries` | ✓ | 默认 false | 默认 false（thinking 视为 opaque）|
| `providerOpaqueState` | ✓ | ✓（thinking 回放，P9）| ✓（thinking blocks）|

带图但模型声明 `imageInput: false`、要求结构化输出但能力为 false，都在**发送前**失败（`model_capability_unsupported`），不发请求再报错。

### 跨 provider 的历史与 opaque state

`opaqueStateCompatibilityKey` 取 `<provider>:<kind>`。切换 provider 后，历史里不匹配的 opaque items 被丢弃，只回放文本与工具调用——这是正确语义而不是缺陷，必须写进用户可见的限制说明。丢弃发生在 `AgentClient.#material`：快照窗口在构造时就排除不匹配的项，而不是等到适配器里静默忽略。

### chat 的 thinking 续接（P9 修订）

P5 的"chat 不携带续接状态"只对普通 chat 模型成立。DeepSeek 等厂商在 thinking 模式下把思维链放在 `delta.reasoning_content`，并要求下一次请求把这段内容随工具调用一起送回；只要 `tool_calls` 那条 assistant 消息缺 `reasoning_content`，API 就回 400 `The reasoning_content in the thinking mode must be passed back`，且报错文案与真实原因（消息结构或字段缺失）并不一致。

因此 `openai-chat` 适配器：

- 声明 `providerOpaqueState`，`opaqueStateCompatibilityKey = openai-chat:<provider>:reasoning-content:v1`；key **按 provider 而不是按模型**，这样同一 provider 内切模型仍能继续回放。
- 只要有工具调用，就把 `reasoning_content`（可能为空串）写成 `provider_opaque_state`（payloadVersion 1，`payload: { reasoning }`）。空串也必须写：API 只检查字段是否存在。
- 回放时把该 payload 挂到**承载工具调用的那条** assistant 消息上；`tool_calls` 的 id 用的是我们自己的 canonical id，服务端无法按 id 找回它缓存过的思维链，所以字段必须显式给出。
- 同一条响应的文本与工具调用合并成**一条** assistant 消息。拆成"文本消息 + 工具调用消息"两条连续 assistant 消息同样触发上面的 400，这是实践中最常见的触发方式。

代价与限制：思维链会占用上下文预算（计入 opaque state 的字节上限）；另一个 provider 的 opaque items 在切模型时被丢弃，pending 的工具调用因此需要模型重新发起，而不是静默重放对方从未签发过的内容。

### 文件工具的边界与截断

`list_files` 的条目上限是**预算**而不是前置条件：树太大（`node_modules`）时返回已读到的条目加 `truncated: true`，让调用方收窄 `path`/`maxDepth`，而不是让整个 Turn 失败。`search_text` 仍坚持"覆盖完整或失败"，因为它无法在截断结果上给出可信答案。遍历时目录内的 symlink 条目被跳过而不是拒绝：pnpm/monorepo 工作区满是链接，跳过既保住"不越出 root"，也不会让一次只读列举整体失败；显式把 symlink 当路径参数传入仍然报 `symlink_not_allowed`。

### per-Turn 解析

provider 在**每个 Turn** 解析，而不是在 `AgentClient.open` 时固化：`createProviderRuntime` 拆成 invocation 作用域（tools、policy、retryPolicy、safety gate）与 turn 作用域（provider、model、capabilities、参数、预算）。`AgentClientTurnOptions.configOverrides` 扩展 `provider`/`modelName`。StepSnapshot 继续逐 Turn 记录 `ResolvedModel`，因此跨模型的历史可解释。

### TUI

`/model` 唤起选择器（复用 resume picker），显示 provider/模型/能力徽标/密钥状态；`/model <id>`、`/model @provider <id>`、`/provider`；切换在下一个 Turn 生效；缺密钥的条目不可选。成功切换后把顶层 `model` 持久化到用户层配置（见 P7 补充）；持久化失败只提示未保存，不阻止当前会话切换，也不修改项目配置。

## 替代方案

### 继续自实现每个协议

只对 Responses 成立。Chat Completions 与 Messages 的流式事件、工具调用增量、错误码、重试语义都要自己跟；三家以上就开始付双倍维护成本。

### 构建期把 SDK 打进 dist（vendoring）

能保住"安装体积接近零"，但 Apache-2.0 的 NOTICE/署名义务、sourcemap 与调试成本都要自己承担，且无法通过语义化版本平滑升级。保留为发布前可选优化，不作为当前默认。

### 统一到第三方 LLM 抽象（如 Vercel AI SDK）

会引入另一层语义与版本节奏，且它的能力模型和本项目的 `ModelCapabilities` / opaque state 不是一一对应。未采用。

### 每 Turn 重开 AgentClient

改动更小，但切换有重开成本，且与"每个 Turn 独立解析模型"的语义不符。未采用（保留为重开路径的降级方案）。

## 后果

- `node_modules` 从 242 MB 增到 307 MB（+65 MB，实测）。两个 SDK 自身 unpacked 分别约 24 MB 与 17 MB（同时发布 CJS/ESM/类型声明）；我们自己的 tarball 仍是 671 KB，`verify-pack` 的 5 MiB / 20 MiB 门槛不受影响。
- 安装后共 104 个依赖包，许可证分布：MIT 87、ISC 7、Apache-2.0 3、BSD-3-Clause 2、BSD-2-Clause 1、Unlicense 1（`fast-sha256` 是 `standardwebhooks` 的传递依赖）。`Unlicense` 因此进入白名单，扩展该列表需 ADR 变更。
- SDK 升级需要单独 review：它们的行为变化会直接改变流式语义。
- 一个响应可能来自不同 provider，日志与 journal 必须带上 provider/model（StepSnapshot 已具备）。
- 结构化输出在 Anthropic 上默认不可用；不得对外宣称支持。

## 验证

1. `pnpm verify:pack`：依赖集合等于 `runtimeDependencies`（4 项）、安装树逐包许可证断言通过（104 包）、SBOM 列出 4 条 purl、tarball 671 KB 且离线重装成功。
2. `test/scripts/release-metadata.test.ts`：许可证断言接受宽松许可证、拒绝 GPL/AGPL/缺失；SBOM 组件与依赖集合一一对应。
3. 后续批次（传输迁移、配置 v3、per-Turn、TUI）各自补齐：新旧传输行为一致的 wire fixture、v2→v3 迁移、跨 provider opaque 回退、`/model` 切换后快照变更。

## 复审条件

- 接入第三家需要原生协议的厂商（Gemini 等），或 Chat Completions 兼容层出现无法绕过的差异；
- SDK 大版本升级或依赖树显著变化；
- 安装体积成为发布阻力，需要启用 vendoring；
- 需要模型级 fallback / 多模型竞速；
- 需要结构化输出在 Anthropic 上可用（强制工具调用方案）。
