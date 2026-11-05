# ADR-0039：零依赖 OpenAI Transport

## 状态

**Superseded** by [ADR-0045](./ADR-0045-sdk-provider-transports.md)（2026-11-05）

原为 Accepted（阶段 6 在 GitHub Actions 六格矩阵 macOS/Linux/Windows × Node 22.13.1/24.20.0，run `41574070418` 通过后接受）。接入多厂商后，同一个厂商维护两套 HTTP 栈不再划算：传输层改由官方 SDK 承担，本文保留为那次取舍的记录与复审依据。

## 实施状态

已实现 `adapters/model/openai-responses-sse.ts`（有界 SSE 分帧）、`openai-responses-request.ts`（`ModelRequest` → `/v1/responses` body）、`openai-responses-error.ts`（HTTP 状态与 `retry-after` 分类）、`openai-responses-http-transport.ts`（`node:https` 流式传输）与真实事件名映射；loopback fake SSE 契约测试、transport/provider/collector 端到端测试与受保护的 live smoke 均已接入。

### 阶段 6 产品装配补充（2026-11-04）

CLI/TUI/app-server 共用 OpenAI provider 装配，默认仍为 scripted；用户配置/环境/CLI 可选择 provider，但项目与 per-turn 不可选择。OpenAI 必须明确模型 ID 和本次 `--allow-model-network`，不能由项目 trust 或凭据存在授权。产品固定官方 Responses endpoint，不增加项目 URL/重定向能力。启动时有界预检 CredentialProvider（不缓存 secret），每次请求仍重新解析；取消/缺失授权/凭据失败不产生新网络请求。仅装配 read_file/list_files/search_text，真实修改、进程和 MCP 不在范围。普通回归仅 loopback fake SSE，产品接入不代表新增 live 或跨平台验证证据。

## 背景

ADR-0006 允许官方 SDK 停留在 adapter 边界，阶段 0 的 spike 也证明 `openai@7.7.0` 可以完成 Responses 流式解析（见 `docs/spikes/openai-responses.md`）。但阶段 5 结束时 `packages/nexora/src` 中没有任何 HTTP 客户端、SSE 解析或 `fetch` 调用，OpenAI adapter 只是对注入 client 的事件名映射器。

把 SDK 引入公开包会与两条既有约束冲突：

1. `scripts/verify-pack.mjs` 断言 `dependencies` 与 `optionalDependencies` 为空，并用空缓存离线安装 tarball；引入 SDK 会带来传递依赖，使离线和供应链验证路径整体重做。
2. SDK 自己决定超时、重定向、重试与解压语义。全局 `fetch`（undici）对整个 body 只有一个超时预算，推理模型长时间不产出 token 时会被误判为网络失败；`fetch` 默认跟随重定向，是 `Authorization` 泄漏到第三方 host 的常见路径。

## 决策

OpenAI transport 自行实现，不引入官方 SDK、不引入第三方 SSE 解析器，只使用 Node 内置模块。

### 只使用 Node 内置 HTTP

- 使用 `node:https` / `node:http`，按 base URL 协议选择。
- `agent: false`，一个请求一条连接；连接复用属于后续性能项，不是正确性前提。
- 不跟随 3xx：3xx 直接作为不可重试的 HTTP 失败。
- `accept-encoding: identity`，避免隐式解压破坏字节上限和 UTF-8 边界。
- caller 传入的 header 不能覆盖 `authorization`、`host`、`content-length`。

### 四段独立超时

`connectMs`、`responseHeadMs`、`idleBodyMs`、`totalMs` 分开计时。空闲超时按"两次收到字节之间的间隔"计算，因此模型静默推理不会被当成断连；总时限仍然存在，避免一次 Turn 无限期挂着。

### 上限在解码前执行

raw frame 字节、raw 总字节和 raw event 数量都有硬上限，超限立即销毁连接并报 `output_validation`。上限由 `ModelRequestLimits` 推导而不是单独配置：`response.completed` 会携带完整 `response.output[]`（含全部 encrypted reasoning payload），单个 raw frame 合法地远大于单个 neutral event，所以 raw 上限只约束内存，语义仍由 collector 判定。

### SSE 分帧按规范 fail closed

支持 LF、CRLF、裸 CR、多行 `data:`、注释行与 `[DONE]`；未闭合的尾部帧丢弃，交给 collector 报 `unexpected_eof`。UTF-8 使用 fatal 解码，非法字节和 NUL 直接失败，绝不退化成替换字符——否则损坏会静默进入 tool arguments 或 opaque state。

### 元数据经过白名单清洗

`x-request-id`（含 `openai-request-id`、`request-id` 回退）与 `retry-after` 只有在匹配稳定字符集、长度受限时才成为 neutral metadata；`retry-after` 被 clamp 到五分钟。错误体最多读取 64 KiB，且只提取 `error.code` / `error.type`；provider 的 `message` 与 `param` 永不进入 `ModelProviderError.message`，因为该字段会成为 `DomainFailure.message`。

### Transport 只报告，不重试

`stream()` 在收到响应头后 resolve，非 2xx、网络、超时、abort 与协议错误都 reject 为 `ModelProviderError`。重试由后续的 retry 批次在 Turn 层决定，并按 ADR-0006 区分"是否已输出 item、是否已提交工具调用、是否已执行副作用"；transport 不自行重放。

## 替代方案

### 引入 `openai` SDK

未采用。spike 已证明其可用，但代价是公开包不再零依赖、离线安装验证失效、供应链矩阵扩大，而且 SDK 的超时与重定向语义无法满足上面的 fail-closed 要求。

### 使用全局 `fetch`

未采用。body 只有一个超时预算，无法区分"推理静默"和"连接已死"；默认跟随重定向；解压行为不可控。

### 引入第三方 SSE 解析器

未采用。现有解析器普遍不提供"解码前按字节计费"的切口，也没有与 collector 对应的 frame 预算。

### 在 transport 内重试

未采用。重试是否安全取决于 collector 已发出多少事件、Turn 是否已提交工具调用，这些状态不在 transport 手里。

## 后果

- 真实事件名与 API 变更需要手工维护，任何新增必需事件都必须补映射与契约测试。
- `docs/spikes/openai-responses.md` 中"SDK 可作为首发依赖"的结论被本 ADR 覆盖：SDK 仍是 spike 工具，但不进入公开包。
- 真正连接真实服务的证据只有受保护的 live smoke，默认 CI 只覆盖 loopback contract。
- 没有连接池、HTTP/2、gzip 与代理认证支持；这些在出现真实需求时单独评估。

## 验证

1. loopback fake SSE server 在六格 CI 上覆盖：事件流、请求 id、429/`retry-after`、401、400 `context_length_exceeded`、302 不跟随、content-type、frame 超限、空闲超时、abort、请求体超限、缺失凭据与非法 base URL。
2. transport + provider + collector 端到端测试覆盖真实事件顺序、usage、opaque state 与 HTTP 拒绝。
3. 受保护的 live smoke 需要 `NEXORA_LIVE_OPENAI=1`、`NEXORA_LIVE_OPENAI_CONFIRM=outbound` 与 `OPENAI_API_KEY` 三者同时存在，且只发一次不带工具的请求。
4. `verify-pack` 仍以空依赖、空缓存离线安装通过。

## 复审条件

- Responses API 新增必需事件类型或改变 SSE 分帧语义。
- 需要 HTTP/2、连接复用、代理认证或企业网关。
- 出现需要 provider SDK 才能实现的协议能力（例如 WebSocket 或后台任务）。
- 真实服务在 loopback 之外暴露出 transport 无法归类的失败。
