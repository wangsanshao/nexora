# Nexora

Nexora 是一个面向生产级可靠性建设的 Coding Agent CLI，目标是帮助开发者在本地代码库中完成代码理解、检索、修改、命令执行、测试和调试等软件工程任务。

项目使用 Node.js 22.13.1 及以上版本和 TypeScript 实现，目标是通过 npm 分发。架构参考成熟 Coding Agent 的核心设计，包括 Thread/Turn/Item、模型—工具循环、上下文治理、权限审批、会话恢复和扩展边界，但不会机械复刻任何现有项目。

## 当前状态

阶段 5（产品 Surface）已完成：`nexora exec --jsonl` 输出稳定候选 `jsonl/v1`，`nexora tui` 提供交互界面（含审批、diff/命令卡片、resume picker、usage/context 面板与宽度自适应），`nexora app-server` 提供 experimental JSON-RPC/NDJSON 服务，`doctor`/`config`/`auth status` 提供只读运维入口。阶段 3/4 的持久化、恢复与上下文治理能力已落地，真实副作用仍受 durability、policy 与 approval 门槛约束；目前仍没有可发布版本。

阶段 6（OpenAI 完整化与运维）已完成：OpenAI Responses 接入 CLI/TUI/app-server 的统一装配（usage、重试、structured output、图片输入）；六层 JSONC 配置、内容绑定项目 trust、环境/显式注入 CredentialProvider、OS keychain 与默认关闭的本地结构化日志均已落地。阶段 7（MCP）已完成：stdio 与 Streamable HTTP、Ajv 2020-12 校验、白名单、policy/approval、取消、断流恢复、跨 invocation catalog 刷新，并支持把 MCP server 写进用户配置。运行时依赖改为**受控依赖集**（ADR-0026）：`@modelcontextprotocol/sdk`、`ajv`、`openai`、`@anthropic-ai/sdk` 四项精确版本。默认仍为 scripted/fake；真实模型必须显式选择模型并在本次运行确认数据出站。多 Provider 配置（`openai-responses`/`openai-chat`/`anthropic-messages`）与 TUI `/model` 选择器已在 ADR-0045 落地（CHANGELOG 阶段 7 批次 28-32）。发布门槛（license、版本、CHANGELOG、trusted publisher 绑定、SBOM 归档）仍未完成。

## OpenAI 入口

先通过环境变量 `OPENAI_API_KEY` 提供凭据，不把值写入配置文件或命令参数。三个入口使用同一 OpenAI Responses adapter：

```bash
nexora exec --provider openai --model <模型ID> --allow-model-network --workspace <仓库路径> "解释项目的主要模块"
nexora exec --jsonl --provider openai --model <模型ID> --allow-model-network --workspace <仓库路径> "查找相关实现"
nexora tui --provider openai --model <模型ID> --allow-model-network --workspace <仓库路径>
nexora app-server --provider openai --model <模型ID> --allow-model-network --workspace <仓库路径>
```

- 必须明确模型 ID，没有隐式 OpenAI 默认模型。生产 endpoint 固定为官方 Responses 服务，不接受项目配置重定向。
- `--allow-model-network` 仅授权本次模型数据出站/计费，不能由配置、环境变量、项目 trust 或凭据存在替代。任务、历史以及工具读取的仓库内容可能发送给模型。
- OpenAI 模式仅提供 `read_file`、`list_files`、`search_text`，仍经过 policy/approval；不开放文件修改、进程或 MCP。文件权限约束不是 OS sandbox。
- OpenAI `exec` 把位置参数解释为任务，plain 模式输出最终回答，`--jsonl` 只输出协议行。旧 scripted `exec` 保留文件路径预览语义，`exec --fake` 强制离线，不受用户配置的 OpenAI 选择影响。
- 用户配置位于 `~/.nexora/config.jsonc`；可设置 `provider`、`modelName` 和采样参数，但授权 flag 不持久化。项目不能设置 provider/端点/凭据或提权，未信任的项目配置须先通过 `config read/trust` 检查。
- 配置文档必须声明 `schemaVersion`（当前唯一版本为 `1`；项目尚未发布，发布前格式直接在 v1 上演进，不做版本迁移）：版本号缺失或非法报 `CONFIG_INVALID`，其它版本报 `CONFIG_SCHEMA_UNSUPPORTED`。你的文件不会被自动改写。

macOS 也可以把 key 放进 Keychain，用显式开关启用（默认关闭）：

```bash
security add-generic-password -s nexora -a openai -w '<key>'
export NEXORA_KEYCHAIN=1
```

- 仅在未设置 `OPENAI_API_KEY` 且没有显式注入时读取 Keychain；显式来源损坏不会回退。
- 产品只读：不写入、不轮换、不删除条目；读取有 4 秒超时，可能触发系统授权对话框。
- Linux/Windows 尚未支持，运行时报告 `unavailable`；`nexora doctor` 会显示实际 backend。

## 图片输入

图片只在一次请求中携带 base64；会话事实源保存 artifact 引用与 metadata，不保存 base64。三个入口共用同一套上限与结构校验：每轮最多 4 张、单张 512 KiB、合计 1 MiB，只接受静态 PNG/JPEG/WebP，且要求模型具备图片能力。

```bash
# 可重复 --image；有图片时可以省略任务文本
nexora exec --provider openai --model <模型ID> --allow-model-network --workspace <仓库路径> \
  --image docs/architecture.png "解释这张图里的模块关系"
nexora tui --provider openai --model <模型ID> --allow-model-network --workspace <仓库路径>
# TUI 内：/attach docs/architecture.png  → 回车发送；/detach 清空
```

- `nexora exec --image` 仅适用于 OpenAI provider；文件在创建 storage 与任何出站请求之前完成有界读取与结构校验，失败退出码为 2。
- app-server 的 `turn/start` 接受 `images: [{ "dataBase64": "..." }]`，要求 canonical base64；非图片字节、超量或模型无图片能力都会在创建 Turn 前拒绝。
- 图片预算超限会触发既有的 durable compaction，只保留当前 Turn 的图片与工具调用配对；没有 summarizer 时不生成视觉摘要。
- 结构检查不解码像素，也不构成对恶意图片内容的保证；GC、export、公开 JSONL 与 app-server 快照都不会输出图片 bytes、路径或 hash。

## MCP 工具（stdio）

通过显式配置文件接入本地 MCP server（不会从项目配置读取，避免 checkout 即执行命令）：

```json
{
  "schemaVersion": 1,
  "servers": [
    { "name": "fs", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path"], "readOnly": false, "timeoutMs": 30000 }
  ]
}
```

```bash
nexora exec --provider openai --model <id> --allow-model-network --mcp-config ./mcp.json "用 MCP 工具查找文件"
```

也可以写进用户配置 `~/.nexora/config.jsonc`（`schemaVersion: 1`），省掉每次调用都传文件：

```jsonc
{
  "schemaVersion": 1,
  "mcp": {
    "servers": [
      { "name": "fs", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path"], "readOnly": true }
    ]
  }
}
```

项目配置不能声明 MCP server（即使项目已被信任）；`--mcp-config` 与用户配置同时存在时，前者完全覆盖后者。`--allow-mcp-network` 仍然只能从命令行给出。

- 工具名带命名空间 `mcp__<server>__<tool>`；每服务器最多 64 个工具，schema/描述/输出都有上限。
- `readOnly` 是**你的断言**，不是服务器自报的 annotation：不标 `readOnly` 的工具按 `process` 处理，需要 `dangerous-host-access` 权限并在 on-risk 下逐次审批（详见 ADR-0053）。
- 也支持 Streamable HTTP：把 `command`/`args`/`env` 换成 `url`（远程必须 `https:`，`http:` 仅限 loopback），并可带 `headers`；含 HTTP 服务器时必须同时给出 `--allow-mcp-network`。
- 每个 server 可用 `tools` 白名单限制暴露的工具；`nexora mcp status --config <path>` 只读查看配置（不启动服务、不输出 URL/环境值/header 值）。
- `timeoutMs` 单位是**毫秒**（默认 30000，即 30 秒；范围 1000–120000）。Codex 的 `tool_timeout_sec` 是**秒**，由兼容层按 `round(秒×1000)` 折叠成 `timeoutMs`——Codex 写秒、Nexora 写 ms。
- **OAuth（Streamable HTTP）**：在 HTTP server 上加 `"auth": { "type": "oauth" }`（可选 `clientId`、`scope`、`callbackPort`）。令牌不写进配置，保存在 `~/.nexora/mcp-oauth/`（目录 0700、文件 0600）。先登录一次，之后 `exec`/`tui`/`app-server` 直接使用已保存的令牌，运行时**不会**打开浏览器或等待输入：未登录时报 `mcp_auth_required: run nexora mcp login <server>`。
  - `nexora mcp login <server> --allow-mcp-network [--config <path>] [--no-open] [--callback-port <n>]`：授权码 + PKCE（S256）流程。`<server>` 按 `--config` 指定的 MCP 文档解析，没有 `--config` 时用 `~/.nexora/config.jsonc` 的 `mcp.servers`（两者都有时 `--config` 完全覆盖）。目标必须是带 `auth.type: "oauth"` 的 HTTP server，否则退出码 2（`mcp_server_not_found` / `mcp_server_not_http` / `mcp_server_not_oauth`）。
  - 必须带 `--allow-mcp-network`（也可在用户配置里持久化）；这项同意同时覆盖授权服务器的 host。缺失时退出码 2，不发任何请求。
  - 授权 URL 只打印到 **stderr**；默认自动调用系统浏览器（失败不致命，链接仍在 stderr），加 `--no-open` 则只打印 URL 不开浏览器。回调监听只绑定 `127.0.0.1`，端口默认随机；`--callback-port <n>`（1024–65535）或 `auth.callbackPort` 可固定，两者同时给出时以命令行为准。整个登录 5 分钟超时。
  - 成功时 stdout 只有一行不含秘密的 JSON（`server`、`authStatus: "authenticated"`、`hasScope`、可选 `expiresAt`）；失败是 stderr 上的固定码（`mcp_oauth_failed`，可带原因如 `mcp_login_denied`、`mcp_login_timeout`、`mcp_login_port_in_use`），授权服务器返回的 `error_description` 不会被回显。Ctrl-C 退出码 130，不留下半写凭据，已有登录保持不变。已登录的 server 再次 `login` 就是重新授权并覆盖。
  - 未配置 `clientId` 时用动态客户端注册，注册的 `redirect_uri` 与本次回调端口完全一致；已保存的注册若端口不同会重新注册。
  - `nexora mcp logout <server> [--config <path>]`：**仅清除本地凭据**（不存在也算成功）。它不会向授权服务器发请求，也不会撤销令牌（RFC 7009 撤销本期未实现），令牌若已被复制到别处，在过期前仍然有效。
  - `nexora mcp status --config <path>` 会显示每个 OAuth server 的 `authStatus`（`needs-login` / `authenticated`），只看本地凭据文件，不发请求。
  - 令牌保存在独立的 `0600` 文件而不是配置里，这是对「不保存明文凭据」的有范围例外，设计与取舍见 [ADR-0048](docs/adr/ADR-0048-mcp-oauth-authorization.md)（Proposed）。`auth` 配置只能来自用户配置或 `--mcp-config`，项目配置不可用。
  - 静态 `headers` 里的明文令牌仍被接受（现状不变），但不推荐用于支持 OAuth 的 server。
- `exec` 会自动批准 `readOnly` 的 MCP 只读工具；非只读工具是 `process` 副作用，需要 `dangerous-host-access` 权限并在 on-risk 下逐次审批（审批通过才执行，不通过则不执行）。
- 参数在客户端按 JSON Schema 2020-12 校验（不做类型强制/默认值/format 检查）；schema 无法编译的工具不会注册。
- Ctrl-C 取消会转发给服务器（`notifications/cancelled`），会话保持可用；工具调用失败后该 server 本次运行内不再连接（不重试，避免重复副作用），只有启动握手会重试一次。
- HTTP 流被中断时用 `Last-Event-ID` 续读（最多 2 次、1 s 内），续读只重放已产生的事件，不会重发工具调用；服务器不支持续读时按调用超时失败。`nexora doctor` 已含 `mcp`/`mcp-servers`/`mcp-oauth` 只读检查项（见「诊断」一节）。
- 每次运行都重新列举 catalog，不缓存；工具身份由工具名 + `inputSchema` 的哈希决定，schema 一变就是新身份，因此旧批准不会套用到新契约。每个 server 的 `catalogRevision` 会写进日志，便于比较两次运行。
- 子进程只继承 `PATH`/`HOME` 等白名单环境变量，不会拿到 `OPENAI_API_KEY`。

## 多 Provider 配置

用 `model` 选择模型，用 `providers` 声明它在哪里：

```jsonc
{
  "schemaVersion": 1,
  "model": { "provider": "openai", "id": "gpt-5.1" },
  "providers": {
    "openai": { "kind": "openai-responses", "baseUrl": "https://api.openai.com/v1",
                "models": [{ "id": "gpt-5.1", "contextWindowTokens": 400000 }] }
  }
}
```

- `providers` 只允许写在用户配置里；项目配置声明它会被拒绝。
- `kind` 决定传输：`openai-responses`、`openai-chat`、`anthropic-messages` 三种适配器均已实现（CHANGELOG 阶段 7 批次 27/30/31）；`provider_kind_unavailable` 只在模型描述符声明了该 transport 不支持的能力时报。
- `config read` 只显示 provider 名称、kind、模型 id 与凭据引用，不显示 baseUrl。
- 每个 provider 用自己的密钥：默认读 `<PROVIDER>_API_KEY`（如 `DEEPSEEK_API_KEY`），也可在 `providers.<name>.credential.env` 指定变量名；keychain 条目按 provider 分开（`security find-generic-password -s nexora -a <provider>`，需 `NEXORA_KEYCHAIN=1`）。`nexora auth status` 会逐个列出状态。
- TUI 底栏可组合：用户配置里用 `tui.statusLine` 指定顺序，可选 `run-state`、`model`、`provider`、`context-used`、`context-window-size`、`used-tokens`、`input-tokens`、`output-tokens`、`status`、`durability`、`projection`、`thread-id`。未配置时保持原来的 `run-state` + `model`；未知或重复的字段名直接报错，不会静默消失。
- TUI 有语义化配色：用户/助手/工具/错误各有色与粗体，上下文压力用 `▰▱` 条显示，运行中有 spinner，diff 行按 `+`/`-` 着色。`NO_COLOR`、`TERM=dumb` 或非 TTY 时自动退化为纯文本，颜色不是唯一信息载体。
- TUI 里用 `/model` 打开选择器，`/model <id>` 或 `/model @provider <id>` 直接切换；切换从下一个 Turn 生效，状态栏会显示当前模型。
- 自定义命令：把 markdown 文件放进 `~/.nexora/commands/`（子目录变成 `:` 命名空间，如 `opsx/propose.md` 即 `/opsx:propose`）或沿用 `~/.codex/prompts/*.md`，在输入框键入 `/` 即可在候选里看到（`[user]`/`[codex]` 标注来源）。选中后按参数展开，作为**一条普通用户消息**发给模型；它不改变权限、审批或沙箱，也不支持 `` !`cmd` ``、`@file` 或 `allowed-tools`。模板可用 `$ARGUMENTS`、`$1`…`$9`；**没有占位符时参数会追加在末尾**（`ARGUMENTS: ...`）。`/help` 列出命令与来源，`nexora commands list|show <name>` 只读查看。不想读 Codex 目录：用户配置里设 `"commands": { "codexPrompts": false }`（项目配置不允许）。项目目录里的命令暂不读取。详见 ADR-0049。

## 遥测（opt-in）

默认不导出任何 trace/metric。需要时显式提供 OTLP/HTTP 端点：

```bash
export NEXORA_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
export NEXORA_OTEL_SERVICE_NAME=nexora   # 可选
```

- 导出 `nexora.turn` → `nexora.model.request` / `nexora.tool.execute` 的 span，以及 turn/model/tool 时长、重试次数与 token 用量指标。
- 属性与标签只允许操作字段：Thread/Turn/Step/Call ID、路径、prompt、工具参数与输出不会出现；项目配置不能开启或重定向遥测。
- 有界：512 span / 128 series 缓冲，分批 128 span 或 64 series，单请求 512 KiB、2 秒超时；失败只计数，不重试、不影响退出码，CLI 退出最多等 1.5 秒。

## 诊断

```bash
nexora doctor                 # 单行 nexora.public.draft 报告
nexora doctor --human         # 可读排版
nexora doctor --json          # 显式机器输出（与默认相同）
nexora doctor --bundle ./doctor.json   # 0600 脱敏 bundle，可分享
```

- 只读诊断：不打开/迁移 SQLite、不解析远端凭据、不获取 Thread lock、不 spawn `rg`/`git`、不写 state 目录。
- 覆盖安装（node/platform/tui-runtime）、配置分层与 trust、凭据元数据、state 权限、journal manifest 与末段尾部、held lock、磁盘余量、日志目录、`rg`/`git` 与 sandbox 边界。
- bundle 只保留 invocationId、事件名、级别、白名单字段与固定 errorCode；不含 Thread/Turn 标识、路径或日志正文。

## 写工具（文件修改）

默认只读。要允许模型修改文件，必须在**同一次 invocation** 上同时给出三个开关：

```bash
nexora exec --provider openai --model <id> --allow-model-network \
  --allow-apply-patch \
  --accept-process-crash-durability \
  --accept-metadata-loss \
  --workspace <仓库路径> "把 README 的命令示例补全"
```

- `--allow-apply-patch`：注册并允许 `apply_patch`（权限仍是 `workspace-write`，仍需审批）。
- `--accept-process-crash-durability`：接受只覆盖**进程崩溃**的 durability 档。OS 崩溃或断电时 `executionStarted` 可能丢失，而修改已经落盘，恢复无法区分"没执行"和"执行过但没记录"。
- `--accept-metadata-loss`：接受 patch 可能改变文件的 ACL/xattr/timestamps。

限制：写工具只有 `apply_patch` 可用（每个 change 带 `expectedSha256`，重复执行会失败而不是二次写入）；`network` 副作用仍未开放；`process` 副作用由 `--allow-node-exec` opt-in 注册的 `node_exec` 提供（需 `dangerous-host-access` + on-risk 审批，无崩溃恢复幂等保证）；`stateDir` 必须在白名单本地文件系统上（macOS APFS、Linux ext2/3/4/xfs/btrfs），网络盘/FUSE/同步盘与 Windows 报告 `durability: none` 并拒绝写工具。项目配置与 per-turn 覆写不能开启任何一项。

`nexora doctor` 与 TUI 状态行会显示实际 durability 档。

## 本地日志

日志默认关闭，并且从不写入 stdout/stderr：

```bash
export NEXORA_LOG_LEVEL=debug   # off（默认）| debug | info | warn | error
```

- 每次 invocation 一个文件：`~/.nexora/logs/<时间戳>-<invocationId>.log`；目录 0700、文件 0600，单文件 1 MiB 后停止写入，目录内保留 20 个文件。
- 不记录 prompt、文件正文、patch、工具参数/输出或图片 bytes；`authorization`、`apiKey`、`token` 等键与 `Bearer …`、`sk-…`、私钥块、base64 data URL 会被擦除。
- 项目配置不能开启、关闭或重定向日志；日志目录不安全或写入失败只会关闭本次日志，不影响 Turn 或退出码。
- 受众策略区分本地日志、OTel 属性与之后的 doctor bundle；公开 JSONL 与 app-server 仍使用各自的脱敏 DTO，不消费日志字段。

## 协议 schema

```bash
nexora protocol schema          # 全部已冻结的公共协议
nexora protocol schema jsonl    # 稳定候选 jsonl/v1
nexora config schema            # 配置文档 schema
```

- `jsonl/v1` schema 为 JSON Schema 2020-12，`$id` 固定、`additionalProperties: false`，7 种事件类型一一对应。
- v1 内只增不减：新增事件或字段会同步更新 schema；删除、重命名或语义变化进入 v2。
- app-server 仍是 experimental，不发布稳定 schema，不承诺跨 revision 兼容。

## 设计目标

- 生产级可靠性，而不是一次性 Demo。
- OpenAI Provider 首发完整支持，并保留可验证的 Provider 扩展边界。
- 同时支持 Ink TUI、headless exec 和版本化 JSONL 输出。
- JSONL 作为会话事实源，SQLite 作为可重建索引。
- 文件、命令和外部工具统一经过权限、审批、取消和持久化流程。
- macOS、Linux 和 Windows 一致的领域语义。
- 对纯 Node 版本的 sandbox 能力保持诚实，不把逻辑路径检查宣传为 OS 隔离。

## 文档

- [用户使用指南](./docs/USER_GUIDE.md)
- [项目状态快照](./docs/STATUS.md)
- [变更历史](./docs/CHANGELOG.md)
- [分阶段实施路线图](./docs/ROADMAP.md)
- [架构决策索引](./docs/ADR_INDEX.md)
- [完整技术方案](./docs/TECHNICAL_DESIGN.md)
- [发布与 provenance 门槛](./docs/RELEASE.md)
- [阶段 0 状态矩阵](./docs/STAGE_0_STATUS.md)（已归档）
- [阶段 1 实现说明](./docs/STAGE_1_IMPLEMENTATION.md)（已归档）

## 退出码（候选，1.0 前可能调整）

| 退出码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 运行时失败：工具、projection 或存储错误 |
| 2 | 用法或参数校验失败 |
| 130 | 被 Ctrl+C 中断 |

`nexora --help` 输出同一张表。130 由 interrupt coordinator 统一映射；进程级测试覆盖 0/1/2，130 在 `cli-interrupt.test.ts` 中以可控信号源验证。

## 实施路线

```text
技术风险验证
→ 领域内核与 Thread Actor
→ 模型—工具闭环
→ 生产工具与权限安全
→ 持久化、恢复和上下文治理
→ TUI/headless/app-server
→ OpenAI 完整化与 Alpha
→ MCP 与 Beta
→ RC 和 1.0
```

具体交付和退出条件见 [ROADMAP.md](./docs/ROADMAP.md)。
