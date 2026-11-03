# OpenAI Responses Spike

## 状态

阶段 0 结论已形成。GitHub Actions run `33180866893` 已在 macOS、Linux、Windows × Node 22.13.1/24.20.0 通过 loopback fake SSE contract。

## 范围

使用 `openai@7.7.0` 和仅监听 `127.0.0.1` 的 fake SSE server 验证：

- text 与 reasoning summary delta；
- 两个并行 function call 的 arguments delta；
- structured output 完成事件；
- usage 与 HTTP `x-request-id`；
- Provider opaque reasoning item 的原样内部保留；
- unknown event tolerance；
- partial stream、abort、429 和 500；
- 请求路径、stream 参数和 Authorization header。

命令：

```text
pnpm spike:openai
```

默认不读取 `OPENAI_API_KEY`，不连接公网，不产生计费。fixture 使用固定假 key；输出只记录 opaque item 数量，不打印 opaque content。

## 结果

本地 contract 证明：

- SDK 能从 `/v1/responses` SSE 迭代事件并暴露 request ID；
- 文本、reasoning summary、structured output、usage 和并行工具参数可映射为 Provider-neutral 结果；
- 工具参数 delta 只进入 pending map；只有每个调用都收到 `response.output_item.done` 且整个响应收到 `response.completed` 后，才返回可执行 tool calls；缺少任一 item done 时即使出现 response completed 也拒绝执行；
- stream 在 function arguments 中途结束或 response completed 但 item 未 done 时抛出 `IncompleteResponseError`；消费端只有拿到完整 `NormalizedResponse` 后才调用 executor，两个失败场景的 executor 计数均保持为零；
- 重复 item ID、done 后追加 delta、terminal event 后继续发送事件等协议冲突 fail closed；`response.completed/failed/incomplete/error` 是不可逆 terminal 边界，不能用后到 item 覆盖或补全工具；
- `response.failed`、`response.incomplete`、流内 `error` 均进入 terminal stream error 分类；`maxRetries: 0` 下 429/500 原样进入 HTTP 错误分类，避免 spike 隐藏请求次数；
- AbortSignal 产生 SDK 的 user-abort error；
- unknown event 被计数并忽略，不破坏已知事件；
- opaque state 与可展示 reasoning summary 分离。

## 结论

OpenAI SDK 可作为首发 adapter 依赖，但 SDK 类型只能停留在 adapter 内。正式实现必须自己定义 `ModelRequest`、`ModelStreamEvent`、错误分类和 opaque-state envelope。

> 阶段 6 已用 ADR-0039 覆盖"SDK 作为首发依赖"这一条：正式 transport 改为零依赖 `node:https` + 自实现 SSE 分帧，SDK 仅保留为本 spike 的工具。事件名、opaque `encrypted_content` 通道与 usage 位置仍以本 spike 的实测结果为准。

当前 spike 不证明 retry budget、真实服务兼容、WebSocket、image input、所有 structured-output event 名称或长期 fixture 兼容；这些属于阶段 2/6。任何 live smoke 都必须独立命令、显式凭据、数据出站和计费确认，不能进入默认 CI。
