# ADR-0044：MCP 客户端与运行时依赖例外

## 状态

Accepted

阶段 7 前四批（stdio、Streamable HTTP、client-side 校验、取消与握手重试）在本地 macOS 验收通过后接受。catalog revision（跨 invocation 刷新）与 SSE 恢复仍未实现。

## 实施状态

- `application/tools/mcp-config.ts`：`--mcp-config <path>` 的严格 JSON 文档（`schemaVersion: 1`、服务器名、命令、参数、环境、`readOnly`、`timeoutMs`），带数量与字节上限。
- `adapters/mcp/stdio-mcp-tool-source.ts`：用官方 SDK 的 `Client` 加 `StdioClientTransport`（stdio）或 `StreamableHTTPClientTransport`（HTTP）连接服务器、握手、分页 `tools/list`、快照 catalog，并把每个工具映射为 `ToolDefinition`。
- HTTP transport 走 `POST`/JSON-RPC；`fetch` 被包装为禁用重定向、不带 ambient credentials、按服务器 timeout 中止。`http:` 只允许 loopback（`localhost`/`127.0.0.1`/`::1`），远程必须 `https:`；URL 不能带凭据或 fragment。
- 含 HTTP 服务器的配置额外要求 `--allow-mcp-network`（per-invocation）；缺失时 exit 2 + `mcp_network_not_allowed`，不会发出请求。
- 工具名 `mcp__<server>__<tool>`（截断与冲突后缀），描述截断到 1024 字符，schema 超过 16 KiB 的工具被跳过；每服务器最多 64 个工具。
- `adapters/mcp/mcp-input-validator.ts`：用 Ajv 的 **draft 2020-12** 实现（`ajv/dist/2020.js`，显式依赖 `ajv@8.20.0`）在调用前校验参数；不启用类型强制、默认值填充、额外属性删除与 format 检查。
- 工具调用走 `client.callTool`，受 Turn signal 与每服务器 `timeoutMs` 约束；文本输出截断到 64 KiB，整体输出上限 256 KiB，图片/音频只保留 `mimeType` 与字节数，不把 base64 写入 journal。
- `readOnly` 由操作者在配置里断言，不信任服务器 annotation：`readOnly: true` → `sideEffect: "read"`，否则 `"process"`（当前被 durability 门禁拒绝）。
- CLI/TUI/app-server 共用 `--mcp-config`；`--fake` 与 scripted preview 明确拒绝。
- 每个服务器可声明 `tools` 白名单（≤64 个名称）；未声明的工具不注册，`skippedCount` 记录被白名单、schema、尺寸或上限过滤掉的数量。
- `nexora mcp status --config <path>` 只读展示配置：名称、`kind`、`readOnly`、timeout、白名单与 header/env **名称**；不 spawn、不联网，也不输出命令行、URL、环境值或 header 值。
- 启动握手失败会再试一次（间隔 200 ms，共两次）；工具调用失败不会重试，并让该 server 在本次 invocation 内保持不可用。
- Turn 的 signal 直接传给 `callTool`：取消时 SDK 发送 `notifications/cancelled`，客户端侧映射为 `mcp_request_cancelled`，server 不被标记为故障。

## 背景

ADR-0022 规定 MCP 只是 ToolRouter 的另一个 adapter，工具必须复用同一套 schema、policy、approval、journal 与取消路径。同时，项目此前保持零运行时依赖，并用空缓存离线安装作为发布门槛。

引入官方 SDK 会同时打破这两条中的第二条：`@modelcontextprotocol/sdk@1.32.2` 有 17 个直接依赖（express、hono、cors、jose、ajv、zod 等），安装 93 个包。

## 决策

### 使用官方 SDK，并把依赖变成显式例外

`@modelcontextprotocol/sdk@1.32.2` 作为唯一运行时依赖，**精确版本**写入 `packages/nexora/package.json`。`verify-pack` 不再断言"依赖为空"，而断言依赖集合恰好等于这份 allowlist；新增依赖必须同时修改 allowlist 与本文。

### 配置只来自显式文件

服务器会启动本地进程，因此配置不能来自项目配置：一个 checkout 不应该因为被打开就执行命令。`--mcp-config <path>` 是唯一入口，文件必须是严格 JSON、封闭字段、有界（8 个服务器、32 个参数、32 个环境变量、64 KiB 文档）。

环境变量不整体继承：只透传 `PATH`、`HOME`、`TMPDIR` 等必要项，再叠加配置声明的变量。这样 `OPENAI_API_KEY` 之类的秘密不会因为 spawn 子进程而泄漏给第三方服务器。

### 副作用由操作者断言，不信任 annotation

MCP 的 `readOnlyHint` 是服务器自述。配置里的 `readOnly: true` 是操作者断言；否则工具按 `process` 处理，被 durability 门禁拒绝。这样恶意或错误的 annotation 不能把写工具伪装成只读。

### 参数在客户端校验，schema 不能编译就跳过工具

每个工具在注册时用 draft 2020-12 编译一次 `inputSchema`；编译失败（不可解析的 `$ref`、重复 `$id`、非法关键字）说明我们无法检查这个工具的参数，因此**不注册**它，而不是放行未经校验的调用。校验只做形状判断：不做 `"1" → 1` 的类型强制、不填默认值、不删除未声明的属性、不检查 `format`——这四项都会改写模型实际写出的参数。

校验失败在调度层映射为既有的 `tool_input_invalid`，不会到达服务器，也不会产生网络请求。

### 与既有 policy/approval 的关系

MCP 工具进入同一个 `ToolRegistry`、`PolicyEngine`、approval 与 durability 门禁，没有旁路：

- 工具声明 `backend: { kind: "mcp", revision: "mcp-<server>-v1" }`，canonical intent、approval 与 StepSnapshot 因此记录真实来源，而不是 `none`。
- `readOnly: true` 让工具成为 `read`；policy 在 `on-risk` 下仍会要求 approval。CLI 的非交互 resolver 只对「内置只读工具」和「`backend.kind === "mcp"` 且 risk 为 `read`」自动批准——名字看起来像 MCP 但 backend 不是 mcp 的工具拿不到这个批准。
- 非 `readOnly` 工具是 `process`：需要 `dangerous-host-access`，且在 Tier P 下被 durability 门禁拒绝。approval 不能覆盖 durability，这是刻意的顺序。
- `metadata-loss`、`apply_patch` 等既有批准规则不变。

### 工具集合由白名单裁剪并在 invocation 内固定

除 catalog 本身外，操作者可以用 `tools` 进一步限制暴露面；白名单外的工具连 schema 都不会编译。catalog 在每个 invocation 打开时列一次，之后不再刷新——`tools/list` 的调用次数有测试断言，工具在同一个 Thread 的后续 Turn 中保持稳定。

### catalog 在 invocation 内固定

启动时一次性列全工具并注册到 `ToolRegistry`，`catalogRevision`/`visibleSpecsHash` 由现有 registry 计算。服务器中途新增的工具只在下一次 invocation 可见，保证一个 Step 内的工具集合稳定。

### 有界、只重试握手、失败固定码

- 握手与 `tools/list` 各受启动预算约束；超时会关闭该 server 并让整个 invocation 失败（`mcp_server_unavailable` / `mcp_tools_unavailable`），不静默跳过。
- **只有握手可以重试**：第一次失败后等 200 ms 再试一次，最多两次。握手没有副作用，重试是安全的；工具调用可能有副作用，重试等于允许重复执行。
- 调用阶段的失败映射为 `mcp_tool_error`（工具自报错误）或 `mcp_server_unavailable`（传输/超时）。后者把 server 标记为本次 invocation 内不可用，后续调用直接失败而不重建连接——崩溃后的重连无法证明第一次调用没有已经产生效果。
- 取消走 Turn 的 `AbortSignal`：SDK 向服务器发送 `notifications/cancelled` 并结束本地等待，客户端侧映射为 `mcp_request_cancelled`。取消不是故障，server 保持可用；这就是 Phase 7 要求的第一种"恢复"语义。
- 输出按内容块裁剪，二进制只保留大小；错误消息不包含命令、参数或服务器输出。

## 替代方案

### 零依赖自实现 MCP 客户端

技术上可行，且能保住空缓存离线安装；但需要自行维护握手、分页、内容块与未来协议版本。选择 SDK 是明确的取舍：接受依赖树，换取协议维护成本。

### SDK 作为 optionalDependency + 动态 import

能保住默认安装的精简，但会让 MCP 变成"可能没装"的运行时分支，并给打包验证增加两套安装路径。本批选择硬依赖，把复杂度放在构建期而不是运行期。

### 允许项目配置声明 MCP server

未采用。这等于允许仓库在用户打开时执行任意命令，越过 trust 与审批边界。

### 信任 `readOnlyHint`

未采用。annotation 来自被接入的服务器，不能作为安全断言。

## 后果

- 默认安装不再零依赖：多出 93 个包与整棵 HTTP/认证依赖树；`verify-pack` 的离线门槛改为"先联网预取，再离线重装"，不再是空缓存离线安装。
- SBOM 现在列出运行时依赖（purl），不再是零组件。
- HTTP 使用 SDK 的 `fetch` 路径（包装后有界），与模型 transport 的自实现 HTTP 不是同一份代码；两条出站路径各自维护。
- `format` 不校验：`email`/`uri` 等注解会被忽略。需要格式断言时应由服务器承担，或未来引入 `ajv-formats` 并单独评估依赖。
- 客户端不做 JSON Schema 校验（服务端负责）；请求参数只做"必须是对象"的形状检查。
- 没有 catalog 变更检测或跨 invocation 刷新；服务器在调用中崩溃后，本次 invocation 的后续调用全部失败，这是刻意的取舍（不重连以免重复副作用）。只有启动握手会在失败后重试一次。
- MCP 非只读工具在当前 durability 档下不可用：即使操作者愿意批准，`process` 仍被门禁拒绝。要开放必须先有 OS-crash 证据或为该类工具定义可检测的重复执行保护。
- `mcp status` 不会告诉你服务器实际提供了什么（那需要启动服务器），它只反映配置。
- 环境变量白名单可能需要随真实服务器补充，属于有意的收缩。

## 验证

1. `test/application/tools/mcp-config.test.ts`：字段封闭、版本、名称、重复、数量/超时上限、默认值。
2. `test/adapters/mcp/stdio-mcp-tool-source.test.ts`：真实 SDK 对 fake stdio server 的握手与 catalog、命名空间、`readOnly` 映射、调用、输出截断、工具错误码、不可启动服务器的固定错误且不泄露命令。
3. `test/adapters/mcp/mcp-input-validation.test.ts`：合法参数通过；缺字段、错类型、额外属性、类型强制可转换的值被拒绝；schema 无法编译的工具不注册而其它工具仍可用。
4. `test/cli/mcp.test.ts`：fake/scripted 拒绝、不可读配置 → exit 2、无法启动 → exit 1、固定码。
5. `test/adapters/mcp/streamable-http-tool-source.test.ts`：loopback HTTP 的握手、catalog、调用与 `authorization` 透传；不可达端点固定错误；`readOnly` 映射。
6. `test/cli/mcp.test.ts`：HTTP 配置缺少 `--allow-mcp-network` 时 exit 2 且不发请求。
7. `test/adapters/mcp/stdio-mcp-tool-source.test.ts`：首次握手失败后重试成功（进程启动两次、`tools/list` 一次）；调用中崩溃的 server 不再被连接（`call` 只出现一次）；中止 signal 会把 `notifications/cancelled` 送达服务器，映射为 `mcp_request_cancelled`，且同一 server 的后续调用仍成功。
8. `pnpm verify:pack`：依赖 allowlist、安装后依赖一致、预取后离线重装、SBOM 列出依赖。

## 复审条件

- 需要 OAuth、SSE 恢复（resumption token）或 mTLS。
- 需要把 HTTP 允许的 loopback 规则扩展到远程或企业网关。
- 需要校验 `format` 或业务级约束（当前只做 2020-12 结构校验）。
- 需要 reconnect、catalog 变更检测或 MCP doctor；或需要在调用阶段也重试（必须先证明重复执行可检测）。
- SDK 大版本升级或依赖树显著变化。
- 需要把 MCP 配置迁移进 `~/.nexora/config.jsonc`（需要 schemaVersion 2 与 trust 规则）。
