# Nexora 用户使用指南（USER_GUIDE）

> 面向最终用户的完整使用文档。本文覆盖安装、配置、三种使用方式、工具与安全、MCP 扩展、线程管理、诊断运维、退出码与故障排查。
>
> 本文描述的行为以当前代码为准（`packages/nexora/src`），只写真实存在的命令、flag、配置项与错误码；示例命令在对应配置下可直接运行。术语保留英文原词（如 provider、flag、durability）。
>
> 关联内部文档：[RECOVERY_RUNBOOK.md](./RECOVERY_RUNBOOK.md)（本地状态损坏恢复）、[KNOWN_LIMITATIONS.md](./KNOWN_LIMITATIONS.md)（已知限制）、[SANDBOX_BOUNDARY.md](./SANDBOX_BOUNDARY.md)（沙箱边界）、[DURABILITY_CONTRACT.md](./DURABILITY_CONTRACT.md)（durability 契约）。

## 目录

1. [安装](#1-安装)
2. [快速开始](#2-快速开始)
3. [配置](#3-配置)
4. [三种使用方式](#4-三种使用方式)
5. [工具与安全](#5-工具与安全)
6. [MCP 扩展](#6-mcp-扩展)
7. [线程管理](#7-线程管理)
8. [诊断与运维](#8-诊断与运维)
9. [退出码](#9-退出码)
10. [常见问题与故障排查](#10-常见问题与故障排查)

---

## 1. 安装

### 1.1 前置要求

- **Node.js ≥ 22.13.1**（`engines.node` 与 `doctor` 的 `node` 检查项均以此为准）。用 `node --version` 确认；不满足时 `nexora doctor` 会把 `node` 项标记为 `fail`。
- 包名为 `@nexora-codeworks/nexora-code`，安装后提供全局命令 `nexora`。

### 1.2 三平台说明

Nexora 在 macOS、Linux、Windows 上提供一致的领域语义，但写工具（`apply_patch`）依赖文件系统的 durability 能力，平台差异如下：

| 平台 / 文件系统 | durability 档 | 写工具（`apply_patch`） |
| --- | --- | --- |
| macOS（APFS） | `os-crash`（覆盖断电） | 可用（需显式开启） |
| Linux（ext2/3/4、xfs、btrfs） | `process-crash`（覆盖进程崩溃，不含断电） | 可用（需显式开启） |
| Windows | `none`（无目录同步原语） | 不可用 |

`nexora doctor` 与 TUI 状态行会显示实际检测到的 durability 档。网络盘、FUSE、同步盘等非白名单文件系统一律按 `durability: none` 处理并拒绝写工具。

### 1.3 安装与验证

```bash
# 全局安装（当前处于 pre-1.0，尚未在 npm 上正式发布版本，包名与 bin 已就绪）
npm install -g @nexora-codeworks/nexora-code

# 验证
nexora --version     # 打印版本号（当前 0.0.1-beta.4）
nexora --help        # 打印命令、选项与退出码总览（等价 nexora -h）
```

`nexora` 不带任何参数时直接进入交互式 TUI（等价 `nexora tui`，需 TTY）；`--help`/`-h` 打印帮助并退出码 0；`--version`/`-v` 只打印版本号并退出码 0。

### 1.4 版本检测与更新

Nexora 会在启动时异步检查 npm registry 上是否有新版本，**不阻塞启动**；检查失败时静默忽略，不影响正常使用。

检查通道（npm dist-tags）：

- 稳定版：当前版本与 `latest` 对比；
- 预发布版（版本号含预发布标识，如 `-beta.x`）：当前版本与 `beta` 对比。

检测到新版本时，TUI 会在底部提示有新版本可用。该提示只表示 registry 上的可用版本高于当前版本，不会自动下载或替换正在运行的程序。

三种更新方式：

| 方式 | 命令 | 说明 |
| --- | --- | --- |
| 全局重装 | `npm install -g @nexora-codeworks/nexora-code@latest` | 重新安装稳定版；beta 用户把 `@latest` 换成 `@beta` |
| CLI 更新 | `nexora update` | 检查并全局安装最新/当前通道适用的 tag；`nexora update --check` 仅检查是否有更新，不执行安装 |
| TUI 斜杠命令 | `/update` | 在 TUI 输入框中执行，检查并更新到适用版本 |

缓存与隐私：

- 检测结果缓存于 `<stateDir>/update-check.json`（默认 `~/.nexora/update-check.json`，可用 `--state-dir` 改变位置），缓存有效期（TTL）为 24 小时。
- 检查只读取 npm registry 的版本元数据；不发送 API key、凭据、prompt、配置或工作区内容，也不触发模型请求。
- 检查不会修改工作区、线程或配置。

禁用方式：

- 设置环境变量 `NEXORA_DISABLE_UPDATE_CHECK=1` 或 `NO_UPDATE_NOTIFIER=1`；
- 在用户配置 `~/.nexora/config.jsonc` 中设置 `"tui": { "updateCheck": false }`。

失败行为：

- 网络不可达、registry 返回错误或响应非法时静默跳过，不阻塞启动，也不影响 Turn；缓存过期后会在后续启动时再次尝试。
- 手动执行 `nexora update` 或 `/update` 时，结果由对应命令输出报告；`nexora update --check` 不执行安装。

---

## 2. 快速开始

### 2.1 配置 provider 与 API key

Nexora 通过 `~/.nexora/config.jsonc` 配置用哪个 provider、哪个模型、凭据从哪里读。API key **不写进配置文件或命令参数**，默认从环境变量读取（provider 名为 `deepseek` 时读 `DEEPSEEK_API_KEY`，`openai` 时读 `OPENAI_API_KEY`）。

以 DeepSeek 为例，写入 `~/.nexora/config.jsonc`：

```jsonc
{
  "schemaVersion": 1,
  "model": { "provider": "deepseek", "id": "deepseek-chat" },
  "providers": {
    "deepseek": {
      "kind": "openai-chat",
      "baseUrl": "https://api.deepseek.com/v1",
      "models": [{ "id": "deepseek-chat", "contextWindowTokens": 65536 }]
    }
  }
}
```

说明：

- `model` 选择「哪个 provider 的哪个模型」；`providers` 声明「这个 provider 用什么传输、从哪里、用哪个 key」。
- `providers` 只能写在**用户层**配置里，项目配置声明它会被拒绝（`CONFIG_POLICY_VIOLATION`）。
- `credential` 可省略，默认读 `<PROVIDER>_API_KEY`（如 `DEEPSEEK_API_KEY`）；也可用 `providers.<name>.credential.env` 指定其它变量名。
- 更多 provider 配置见 [3.3 providers](#33-providers)。

提供 key：

```bash
export DEEPSEEK_API_KEY=sk-...
```

macOS 也可把 key 放进 Keychain（产品只读不写入），需要显式开关：

```bash
security add-generic-password -U -s nexora -a deepseek -w   # 交互输入，不进 shell 历史
export NEXORA_KEYCHAIN=1
```

Keychain 读取规则：

- 仅在未设置 `<PROVIDER>_API_KEY` 且没有显式注入凭据时读取 Keychain；显式来源损坏不会回退到 Keychain。
- 产品只读：不写入、不轮换、不删除条目；读取有 4 秒超时，可能触发系统授权对话框。
- Linux/Windows 尚未支持，运行时报告 `unavailable`；`nexora doctor` 的 `keychain` 项会显示实际 backend（只报来源与状态，永不输出值）。
- Keychain 条目按 provider 分开（`security find-generic-password -s nexora -a <provider>`，需 `NEXORA_KEYCHAIN=1`）；也可用 `providers.<name>.credential.keychain` 指定条目名（默认 `nexora:<name>`）。

### 2.2 第一条命令（`nexora exec`）

真实模型是 opt-in 的：每次调用都要显式给出 `--allow-model-network`（授权本次数据出站与计费），它**不能**由配置、环境变量或项目 trust 代替。

```bash
# 一句话任务（在某个仓库目录下运行）
nexora exec --allow-model-network "用一句话解释这个仓库的主要模块"

# 指定工作区目录
nexora exec --allow-model-network --workspace /path/to/repo "查找相关实现"
```

默认情况下 `exec` 是**只读**的：模型只能使用 `read_file`、`list_files`、`search_text` 等只读工具，不能改文件。写文件需要额外开关，见 [5.2 写工具 apply_patch](#52-写工具-apply_patch)。

用内置 OpenAI provider（无需 `providers` 配置，走官方 Responses 接口）：

```bash
export OPENAI_API_KEY=sk-...
nexora exec --provider openai --model gpt-5.1 --allow-model-network "解释项目的主要模块"
```

### 2.3 进入 TUI

```bash
nexora tui --allow-model-network

# 或直接无参数运行，同样进入 TUI
nexora
```

TUI 是交互式界面（需要 TTY），支持斜杠命令与模型切换。无参数运行 `nexora` 等价于 `nexora tui`。详见 [4.2 TUI](#42-tui交互式)。

---

## 3. 配置

### 3.1 配置文件位置与结构

用户配置位于 `~/.nexora/config.jsonc`（JSONC，支持注释）。也可使用 `~/.nexora/config.toml`（TOML 语法，无 `schemaVersion` 时按当前版本处理）；**两种格式同时存在会被拒绝**，而不是静默选一个。

项目（工作区）配置位于 `<workspace>/.nexora/config.jsonc`（或 `config.toml`）。项目配置必须**先被信任**（内容绑定，见 [3.6 trust](#36-trust-项目信任)）才会生效。

配置文档**必须**声明 `schemaVersion`，当前唯一版本是 `1`：

- 缺失或非法：报 `CONFIG_INVALID`；
- 高于当前支持版本：报 `CONFIG_SCHEMA_UNSUPPORTED`（含义是「升级 nexora」，不是改文件）。

加载与解析配置不会改写你的文件；唯一的自动写回是 TUI 模型中 `/model` 切换成功后更新用户配置顶层 `model`（见 [3.4 模型切换](#34-模型切换)），只写用户层，不会修改项目配置。

### 3.2 配置分层

配置按「逐叶（leaf）origin 追踪」合并，从低到高优先级：

```
defaults < user < project < environment < cli < turn
```

| 层 | 来源 | 说明 |
| --- | --- | --- |
| `defaults` | 内置默认值 | `provider=scripted`、`permissionProfile=untrusted`、`approvalMode=on-risk`、上下文预算等 |
| `user` | `~/.nexora/config.jsonc`/`.toml` | 你的全局配置 |
| `project` | `<workspace>/.nexora/config.jsonc`/`.toml` | 仅在被信任后生效；禁止声明 `providers`/`mcp`/`model`/`stateDir`/凭据/网络同意等 |
| `environment` | 环境变量 | `NEXORA_STATE_DIR`、`NEXORA_MODEL`、`NEXORA_PROVIDER` |
| `cli` | 命令行 flag 与 `-c key=value` | 高于环境变量；两个 CLI 来源对同一设置意见不一致是错误（`cli_override_conflict`） |
| `turn` | 单轮（per-Turn）覆盖 | 只允许切 `model` 与 `modelParameters`/`retryPolicy` |

关键规则：

- **网络同意不能由项目配置授予**：`allowModelNetwork`、`allowMcpNetwork`、`network_access` 属于「本次 invocation 的同意」，只能由用户层持久化或命令行 flag 给出；项目配置声明即 `CONFIG_POLICY_VIOLATION`。
- 项目配置**不能提权**：不能把 `permissionProfile` 提到比用户层更高的档，不能重定向 provider/端点/凭据。
- `-c` 不能用来设置同意（consent），必须用专用 flag。

### 3.3 providers

`providers` 声明模型「在哪里、用什么协议、用哪个 key」。三种传输 `kind`：

| kind | 传输 | 说明 |
| --- | --- | --- |
| `openai-responses` | OpenAI Responses API | 能力最全（structured output、reasoning summary、opaque state、图片） |
| `openai-chat` | Chat Completions（OpenAI 兼容） | DeepSeek、Moonshot、本地 vLLM/Ollama 等多数厂商走这条 |
| `anthropic-messages` | Anthropic Messages 原生协议 | `baseUrl` 是**站点根**（不带 `/v1`，SDK 自己拼 `/v1/messages`） |

**`openai-chat` 与 `openai-responses` 的区别**（能力矩阵）：

| 能力 | openai-responses | openai-chat | anthropic-messages |
| --- | --- | --- | --- |
| 工具调用 / 并行调用 | ✓ | ✓ | ✓ |
| 图片输入 | ✓ | ✓ | ✓ |
| 结构化输出 | ✓（`json_schema`） | ✓（`response_format.json_schema`） | 默认 false |
| reasoning summary | ✓ | 默认 false | 默认 false |
| opaque state（续接） | ✓ | ✓（DeepSeek thinking 回放） | ✓（thinking blocks） |

provider 配置字段：

```jsonc
{
  "schemaVersion": 1,
  "model": { "provider": "deepseek", "id": "deepseek-chat" },
  "providers": {
    "deepseek": {
      "kind": "openai-chat",
      "baseUrl": "https://api.deepseek.com/v1",
      "credential": { "env": "DEEPSEEK_API_KEY" },
      "models": [{ "id": "deepseek-chat", "contextWindowTokens": 65536 }]
    },
    "tokenlink": {
      "kind": "openai-responses",
      "baseUrl": "https://api.tokenlink.example/v1",
      "credential": { "env": "TOKENLINK_API_KEY" },
      "webSearch": { "mode": "hosted" },
      "models": [{ "id": "hy4", "contextWindowTokens": 128000 }]
    }
  }
}
```

- `baseUrl`：必须 `https:`；`http:` 仅限 loopback（`localhost`/`127.0.0.1`/`::1`）；禁止 query/fragment/内嵌凭据。
- `credential.env`：读该变量的 key（默认 `<PROVIDER>_API_KEY`，如 `DEEPSEEK_API_KEY`）；`credential.keychain` 指定 Keychain 条目（默认 `nexora:<name>`）。
- `models[]`：可选清单（每 provider 最多 64 个模型），声明 `contextWindowTokens`、`maxOutputTokens`、`capabilities`（只能**收窄** kind 的能力）。不列出的模型 id 仍按 kind 默认能力解析，拼错模型名会以 provider 自己的错误暴露，而不是被配置校验藏起来。
- `webSearch`：可选，provider 级联网搜索声明，支持两种模式（详见 [5.7 联网搜索](#57-联网搜索web_search--web_fetch)）：
  - `{ "mode": "hosted" }`：server-side hosted `web_search`（如 tokenlink，`openai-responses` provider）；
  - `{ "mode": "active", "backend": "deepseek" | "kimi" | "glm" | "stepfun" | "wsa", "baseUrl"?: "...", "searchEngine"?: "...", "category"?: "..." }`：主动 API 后端，启用本地 `web_search` / `web_fetch` 工具（按后端能力决定是否暴露 `web_fetch`）；`deepseek` provider 未声明时仍自动走 DeepSeek 主动 API。`searchEngine` 仅 GLM 使用（`search_std` | `search_pro` | `search_pro_sogou` | `search_pro_quark`，默认 `search_std`）；`category` 仅 StepFun 使用（`programming` | `research` | `gov` | `business`，可选）。
- 内置 provider：不写 `providers` 时，`openai` 指向 `https://api.openai.com/v1`（`openai-responses`）。
- `config read` 打印 provider 时**不打印 baseUrl**（网关路径常含租户标识）。

未知 provider 名报 `provider_unknown`，声明了 kind 不支持的能力报 `provider_kind_unavailable`，未知模型名报 `provider_model_unknown`；都不会静默退回 OpenAI。

### 3.4 模型切换

| 方式 | 用法 |
| --- | --- |
| TUI 内 | `/model`（打开选择器）、`/model <id>`（切当前 provider 的模型）、`/model @provider <id>`（跨 provider）、`/provider`（列出已配置 provider） |
| CLI flag | `--model <id>`（切模型 id，保持 provider） |
| CLI `-c` | `-c model.provider=deepseek`、`-c model.id=chat`（或裸字符串 `-c model=chat` 等价于切 model id） |

注意区分：

- `--provider <scripted|openai>` 只接受这两个字面量，语义是「怎么到达模型」（scripted 假执行 vs 真实端点），**不是**「选择哪个配置好的 provider」。当 `model` 已经选了 `deepseek` 时，`--provider openai` 不会把它改名成 deepseek。
- 选配置好的 provider 用 `model.provider`（或 `-c model.provider=...`、Codex 别名 `-c model_provider=...`）。
- 模型切换从**下一个 Turn** 生效，运行中的 Turn 不受影响。
- 联网搜索按当前 provider 路由：`deepseek` 走主动 API（无需配置）；声明 `webSearch: { "mode": "active", "backend": "kimi" | "glm" | "stepfun" }` 的 provider 走对应主动 API；`tokenlink`、`minimax` 等 `openai-responses` 需显式声明 `webSearch: { "mode": "hosted" }` 才走服务端 hosted `web_search`（不支持 `web_fetch`）；切到未声明搜索能力的 provider 时，开启搜索会报 `web_search_unavailable_for_provider`。

**TUI 切换持久化**：

- 在 TUI 中通过 `/model` 选择器确认，或执行 `/model <id>` / `/model @provider <id>` 切换成功后，Nexora 会把顶层 `model: { provider, id }` 原子写回**用户配置** `~/.nexora/config.jsonc`（若已有 `~/.nexora/config.toml` 则写回其中的顶层 `model`）：
  - 保留其它字段与注释（JSONC 只替换/插入顶层 `model`，不重排整个文件；TOML 仅替换/插入顶层 `model = { provider = "...", id = "..." }`，保留其余内容与注释）；写入前用完整配置 schema 校验合并后的文档，校验失败不覆盖原文件。
  - 临时文件权限 `0600`（同目录创建、fsync 后 rename 覆盖；`~/.nexora` 不存在时创建为 `0700`）；用户配置不存在时创建最小合法配置（`schemaVersion: 1` + `model`）。
  - 持久化只读写用户配置层，**不会修改项目配置** `<workspace>/.nexora/config.jsonc`，且项目配置本身也不允许声明 `model`。
  - 仅成功切换时写入：`/model` 只打开选择器不写，未知模型或缺少凭据被拒绝时不写，`/provider` 不写。
- 持久化后的顶层字段示例（`~/.nexora/config.jsonc`，其它字段与注释保持不变）：

```jsonc
{
  "schemaVersion": 1,
  // 其它配置与注释保持不变
  "model": { "provider": "deepseek", "id": "deepseek-chat" },
  "providers": {
    "deepseek": {
      "kind": "openai-chat",
      "baseUrl": "https://api.deepseek.com/v1"
    }
  }
}
```

- 下次启动时，在未被更高优先级覆盖的情况下自动使用该模型：
  - 显式 CLI `--model <id>`、`-c model.provider=...` / `-c model.id=...`（或 `-c model=...`）优先于持久化的用户层默认值。
  - 选中的 profile（`--profile <name>`、`-c profile=...` 或用户配置 `profile`）在同一 user 层内覆盖顶层 `model`；按既有分层规则，环境变量（`NEXORA_MODEL` / `NEXORA_PROVIDER`）与 CLI 仍高于 user 层。
- 写入失败不影响当前会话：切换仍立即生效并用于下一个 Turn，notice 以 warning 提示未保存并带固定封闭错误码，格式为 `Success: model <provider> / <id> (not saved: <code>)`（如 `model_persist_write_failed`、`model_persist_unreadable`、`model_persist_invalid`、`model_persist_unsupported`、`model_persist_failed`；不含路径或配置内容）。原配置文件保持不动。
- 使用 `config.toml` 时只有在能明确编辑顶层 `model` 且合并后通过完整配置校验时才写入；若结构有歧义或重复定义（如 `model.x`）、两种配置格式同时存在、配置校验失败或权限/符号链接不合法，会返回对应的固定错误码（如 `model_persist_unsupported` / `model_persist_invalid` / `model_persist_unreadable`）且不改写原文件；当前会话仍切换到新模型。

### 3.5 `config` 子命令

```bash
nexora config              # 等价 nexora config read
nexora config read [--workspace <path>] [--state-dir <path>]
nexora config schema       # 打印严格 JSONC 配置 schema
nexora config trust  --workspace <path> --hash <sha256>
nexora config revoke --workspace <path>
```

- `read`（默认）：打印分层后的有效配置、每个值的 origin（来源层）、项目 trust 状态、`allowModelNetwork`/`allowMcpNetwork` 的有效布尔值、`configRevision`、当前 schema 版本。provider 只显示名称/kind/模型 id/凭据引用，MCP 只显示 server 形状。
- `schema`：打印完整配置 schema（JSON Schema 2020-12 风格），无参数。
- `trust`：信任某个项目配置，必须给出 `--hash <sha256>`（64 位十六进制），哈希与当前文件内容不符则拒绝。只读命令不会隐式建立 trust。
- `revoke`：撤销对某工作区项目配置的信任。

### 3.6 trust（项目信任）

项目配置「checkout 即生效」是危险的（可能启动命令、重定向端点）。因此 Nexora 对项目配置做**内容绑定信任**：

- 项目配置只有在 `~/.nexora/trust.json` 里记录了「workspaceRoot + configPath + 内容 sha256」且三者完全匹配时，才会作为 `project` 层参与合并。
- 未信任的项目配置：`exec`/`tui`/`app-server` 运行时报 `project_config_untrusted`；`config read` 会显示 `trust: untrusted`。
- 信任绑定的是**内容**：文件改动后哈希变化，需要重新 `config trust --hash <新哈希>`。
- 撤销用 `config revoke --workspace <path>`。

> 注意：项目配置即使被信任，也**不能**声明 `providers`/`mcp`/`model`/`stateDir`/凭据/网络同意/commands，也不能提权；这些属于安全边界，不能靠 trust 绕过。

---

## 4. 三种使用方式

### 4.1 `exec`（headless，无界面）

```bash
# 真实模型（需 --allow-model-network）
nexora exec --allow-model-network "任务描述"

# 只读脚本预览（默认 provider=scripted，非真实模型）：位置参数是文件路径
nexora exec <path>
nexora exec --workspace <path> --cwd <path> --state-dir <path> <path>

# 假执行预览（side-effect-free，离线，不受用户配置的 OpenAI 选择影响）
nexora exec --fake <prompt>

# 版本化 JSONL 输出（稳定候选 jsonl/v1）
nexora exec --jsonl --allow-model-network "任务描述"

# 图片输入（仅 OpenAI 类 provider，可重复 --image，最多 4 张）
nexora exec --provider openai --model <id> --allow-model-network \
  --image docs/architecture.png "解释这张图里的模块关系"

# scripted 工具调用预览（只支持 apply_patch，需 --allow-apply-patch）
nexora exec --allow-apply-patch --scripted-tool-call '{"name":"apply_patch","arguments":{...}}'
```

`exec` 常用 flag：

| flag | 说明 |
| --- | --- |
| `--jsonl` | 在最终结果行之前流式输出 jsonl/v1 协议行 |
| `--fake` | 离线假执行预览，要求 prompt，不接受 MCP/图片/apply_patch/node_exec |
| `--scripted-tool-call <json>` | 只支持 `apply_patch`，需 `--allow-apply-patch`；未验证 durability 时 fail closed |
| `--image <path>` | 附带有界图片（PNG/JPEG/WebP，单张 ≤ 512 KiB，合计 ≤ 1 MiB，每轮最多 4 张）；仅 OpenAI 类 provider |
| `--workspace <path>` | 工作区根 |
| `--cwd <path>` | 工具相对工作目录 |
| `--state-dir <path>` | 状态目录 |

`exec` 没有交互式审批：默认**只读**，写/进程工具必须在同一次 invocation 显式开启（见 [5. 工具与安全](#5-工具与安全)）。

### 4.2 TUI（交互式）

```bash
nexora tui --allow-model-network [--workspace <path>] [--cwd <path>] [--state-dir <path>] [--thread <id>] [--image <path> ...]
```

需要 TTY；非 TTY 下运行报 `tui_requires_tty`（提示改用 `nexora exec --jsonl`）。`--image <path>` 可重复，在启动时附带图片（要求模型支持图片输入；格式/大小/数量上限见 [4.4 图片输入](#44-图片输入)）。

**斜杠命令**（输入框以 `/` 开头）：

| 命令 | 说明 |
| --- | --- |
| `/model` | 打开模型选择器（j/k 或方向键移动，Enter 切换，Esc 取消）；`/model <id>`、`/model @provider <id>`。成功切换后把顶层 `model` 持久化到用户配置（见 [3.4 模型切换](#34-模型切换)） |
| `/provider` | 列出已配置的 provider |
| `/attach <path>` | 附加图片 |
| `/image <path>` | 附加图片（`/attach` 的别名） |
| `/detach` | 清空已附加图片（包括输入框中的 `[Image #N]` 占位） |
| `/paste-image` | 从剪贴板附加图片（等价 `Ctrl+V`，在输入框光标处插入 `[Image #N]` 占位） |
| `/help` | 列出命令及来源 |
| `/mcp` | 列出 MCP server，或 `/mcp login <name>` 授权 |
| `/skill` | 按名称插入 skill |
| `/rule` | 列出 `~/.nexora/rules` 下的规则 |
| `/scroll-speed <n>` | 设置滚轮每格滚动行数（范围 1–1000，默认 3） |
| `/update` | 检查并更新到最新/适用版本（见 [1.4 版本检测与更新](#14-版本检测与更新)） |

**快捷键**：

| 按键 | 说明 |
| --- | --- |
| `Ctrl+R` | 恢复（resume）一个线程 |
| `Ctrl+C` | 第一次中断当前 Turn，第二次请求资源关闭/退出 |
| `Home` / `Ctrl+A` | 光标移到行首 |
| `End` / `Ctrl+E` | 光标移到行尾 |
| `Ctrl+W` | 删除到上一个词首 |
| `Ctrl+K` | 删除到行尾 |
| `Ctrl+U` | 删除行首到光标 |
| `↑` / `↓` | 召回更旧/更新的已发送文本（多行时先移动光标；modal/picker/slash 候选等场景保持原行为） |
| `Tab` | 接受并填入本地输入历史候选（ghost 后缀；无 modal/slash/`@` 浮层且输入前缀匹配历史时生效，不自动提交、光标移至末尾）；`/` 与 `@` 浮层内保持原有 `Tab` 确认行为 |
| `Shift+Tab` | 切换审批绕过（等价 `/permissions` 的 Bypass approvals；不触发候选填入） |
| `Esc` | 临时关闭输入历史候选（不修改已输入文本与历史）；modal/picker/浮层打开时保持各自取消行为 |
| `Ctrl+V` | 从剪贴板粘贴图片（等价 `/paste-image`；在输入框光标处插入 `[Image #N]` 占位；modal/slash 候选/`@` 浮层打开时不触发） |
| `@` | 打开文件选择器（行首或空白后触发）：选图片会附加，选其他文件插入 `@path`；`↑`/`↓` 选择、`Enter`/`Tab` 确认、`Esc` 取消 |
| `Ctrl+G` | 进入/退出对话区浏览模式（`j`/`k` 或 `←` / `→` 移动焦点与选择光标，`Shift+←` / `Shift+→` 扩展选区，`Enter` 展开/折叠聚焦的工具卡片，`y` 复制当前条目，`Shift+Y` 复制完整对话，`Esc` 退出） |
| `Shift+←` / `Shift+→` | 扩展选区（输入区；对话区 Ctrl+G 浏览模式） |
| 鼠标左键拖选 | 在对话区或输入区选中并高亮文本（只选中，不自动复制） |
| 鼠标右键 | 复制当前活动选区（无选区时 no-op；modal 打开时忽略） |
| 鼠标滚轮 | 按终端显示行滚动 transcript（行数受 `/scroll-speed` 控制） |
| `PgUp` / `PgDn` | 按终端显示行向上/向下翻页 transcript（半屏） |
| `Ctrl+Home` / `Ctrl+End` | 跳到历史最旧/最新一行 |
| `Enter`（输入框为空且已向上滚动） | 跳回对话底部并恢复跟随最新输出（浏览模式下 `Enter` 用于展开/折叠工具卡片） |

滚动速度也可用环境变量预设：`NEXORA_SCROLL_SPEED`（优先）或 `CLAUDE_CODE_SCROLL_SPEED`，非法值被忽略、不会导致启动失败。

**对话历史与滚动**：

- **完整历史保留**：对话区展示当前线程的全部已提交历史，不再按 2000 字符截断单条消息，也不只保留最后 50 条；历史消息、推理摘要、工具输入/输出与 `apply_patch` diff 均完整保留，流式临时文本也完整累积显示（不再按 8000 字符截断）。
- **工具卡片展开/折叠**：折叠态保持单行摘要，并提示被折叠的正文行数；在 `Ctrl+G` 浏览模式中聚焦工具卡片后按 `Enter` 展开，可查看完整工具输入、输出与 `apply_patch` diff，再按 `Enter` 折叠。
- **按显示行滚动**：视口按终端实际显示行切片，中文长段落折行后可连续滚动，不会重复或跳行；顶部/底部隐藏提示显示真实的显示行数。滚轮与 `PgUp`/`PgDn` 均以显示行为单位移动；向上滚动时按 `Enter`（输入框为空）或 `Ctrl+End` 可跳回底部。
- **选择与复制同源**：鼠标拖选、键盘浏览选择与复制均与渲染共用同一套显示行布局；选中右键复制当前选区，浏览模式下 `y` 复制当前条目、`Shift+Y` 复制完整对话（纯文本）。选择、复制与渲染的行边界和中文折行位置保持一致。

**文本选择与复制（先选中，右键复制）**：

- **对话区（历史记录）**：鼠标左键拖选只选中并高亮文本，**不再自动复制**；按 `Ctrl+G` 进入浏览模式后，`←` / `→` 移动选择光标，`Shift+←` / `Shift+→` 扩展选区，`y` 复制当前条目，`Shift+Y` 复制完整对话纯文本。选中后在对话区点击鼠标右键复制当前选区。
- **输入区（composer）**：`Shift+←` / `Shift+→` 扩展选区，鼠标左键拖选同样有效，选中的文本以反白显示；右键复制当前选区。普通移动或编辑（方向键移动、输入、删除等）会清除选区。
- **活动选区与失效场景**：对话区与输入区同一时刻仅有一个活动选区；在另一区域重新选择会替换当前选区。右键时没有活动选区则 no-op；任一 modal 打开时忽略选择与复制操作。
- **剪贴板与反馈**：复制复用现有剪贴板写入通道（系统剪贴板命令如 `pbcopy`，不可用时以 OSC 52 兜底），成功或失败通过 notice 提示。
- **与其他快捷键的关系**：`Ctrl+V` 图片粘贴与 `↑` / `↓` 输入历史等既有快捷键保持原有行为；输入区发生普通移动或编辑时选区会被清除。

**输入历史（`↑` / `↓`）**：

- 已发送的用户文本会记录到 `<stateDir>/tui-input-history.json`（默认 `~/.nexora/tui-input-history.json`，可用 `--state-dir` 改变位置），仅存于本机状态目录、为私有文件（权限 `0600`）。
- 在输入框按 `↑` 召回更旧的一条、按 `↓` 召回更新的一条，继续按 `↓` 可回到当前草稿。多行输入时，光标不在第一行则 `↑` 先上移光标、不在最后一行则 `↓` 先下移光标，到达首/末行后才切换历史。
- 记录范围：只保存已发送的文本；**不记录**以 `/` 开头的 slash 命令，也不保存图片 bytes 或附件。历史召回只恢复文本，不恢复附件，图片需重新用 `/attach`（或 `/image` / `/paste-image` / `@` 选择器）附加。
- 上限与去重：最多保留 100 条；单条超过 32K 字符会被截断；连续重复的发送内容只保留一条。
- 隐私与清理：历史仅写入本地 `<stateDir>/tui-input-history.json`，不写入日志、遥测或协议 JSONL；要清理输入历史，删除该文件即可。
- 以下场景 `↑` / `↓` 保持原有行为、不触发历史召回：`/model` 选择器等 modal/picker、slash 命令候选列表、工具聚焦/审批等占用方向键的交互态。

**输入区占位与候选文案（ghost）**：

- **空闲占位**：空闲且输入框为空时显示 `Ask nexora anything · @ reference resources · / commands & skills`；运行中仍显示 `working…`；modal/picker/slash 候选/`@` 浮层打开时隐藏，开始输入后也隐藏。
- **候选展示（Phase 1）**：没有 modal/slash/`@` 浮层、且输入内容前缀匹配本地输入历史时，输入框显示弱化的 ghost 后缀候选；候选不是已输入文本，`Enter` 只提交用户实际输入，不会提交候选。
- **`Tab` 填入**：`Tab`（不带 `Shift`）接受候选并把完整文本填入输入框（不自动提交，光标移到末尾）。
- **`Esc` 临时关闭**：按 `Esc` 临时关闭当前候选，保留已输入文本与历史记录；继续编辑后若再次匹配可重新出现。
- **优先级与不冲突**：`↑` / `↓` 历史召回、`Shift+Tab` 审批绕过、`/` 与 `@` 浮层既有 `Tab` 行为均保持不变；候选仅在无浮层的普通输入状态生效。
- **范围**：候选仅属于本地展示层，不额外请求模型，也不改变任何协议。

TUI 还支持：自定义命令（把 markdown 放进 `~/.nexora/commands/`，子目录变成 `:` 命名空间，如 `opsx/propose.md` → `/opsx:propose`；也可沿用 `~/.codex/prompts/*.md`，来源标注 `[user]`/`[codex]`，用 `nexora commands list` / `nexora commands show <name>` 只读查看）、底栏状态行（`tui.statusLine` 可配置字段）、语义化配色（`NO_COLOR`/`TERM=dumb`/非 TTY 自动退化为纯文本）。

### 4.3 `app-server`（experimental）

```bash
nexora app-server --allow-model-network [--workspace <path>] [--state-dir <path>] [--thread <id>]
```

通过 **stdio** 提供 JSON-RPC/NDJSON 服务，供宿主程序（如 IDE/编辑器插件）驱动。需要 stdin 连接，否则报 `app_server_requires_stdio`。

> **不纳入 1.0**：app-server 仍是 experimental，不发布稳定 schema，不承诺跨 revision 兼容。协议入口为 `nexora protocol schema`（见 [8.4 协议 schema](#84-协议-schema)）。

### 4.4 图片输入

图片只在一次请求中携带 base64；会话事实源保存 artifact 引用与 metadata，不保存 base64。三个入口（`exec`/`tui`/`app-server`）共用同一套上限与结构校验：每轮最多 4 张、单张 512 KiB、合计 1 MiB，只接受静态 PNG/JPEG/WebP，且要求当前模型具备图片能力（`imageInput`）。

```bash
# exec：可重复 --image；有图片时可以省略任务文本
nexora exec --provider openai --model <id> --allow-model-network \
  --image docs/architecture.png "解释这张图里的模块关系"

# TUI：启动时附带图片（可重复；要求 image-capable 模型）
nexora tui --allow-model-network --image docs/architecture.png
```

**TUI 内的图片入口**：
- `Ctrl+V` 或 `/paste-image`：从系统剪贴板附加图片。macOS 支持 `PNGf` 及 TIFF/JPEG/GIF/HEIC/BMP/JP2/PICT 等位图转换与 file URL；Linux 用 `wl-paste`/`xclip`；Windows/WSL 通过 PowerShell。粘贴成功后会在输入框光标处插入 `[Image #N]` 占位。
- `/attach <path>`（别名 `/image <path>`）：按路径附加图片。
- `@` 文件选择器：在输入框行首或空白后输入 `@` 触发，实时过滤项目文件；选中图片文件会附加为图片，选中其他文件会在输入框插入 `@path`。
- 粘贴图片文件路径：粘贴文本每行都是图片路径（绝对、相对 cwd、引号包裹、`file://`，可多行）时自动附加为图片，不插入路径文本；混有普通文本时按普通文本粘贴。
- `[Image #N]` 占位是普通输入文本，可编辑/删除；删除或破坏占位会立即移除对应附件并重新编号，`/detach` 清空所有占位与附件；提交时清除占位文本并按剩余顺序发送附件（仅占位时可作为 image-only Turn 发送）。
- 提示：macOS 截图默认保存为文件；要直接复制到剪贴板请用 `Ctrl+Cmd+Shift+4`，或先复制图片再按 `Ctrl+V`。

- `nexora exec --image` 仅适用于 OpenAI 类 provider；文件在创建 storage 与任何出站请求之前完成有界读取与结构校验，失败退出码为 2。`nexora tui --image` 在启动前校验格式/大小/数量与模型 `imageInput`，失败退出码 2。
- app-server 的 `turn/start` 接受 `images: [{ "dataBase64": "..." }]`，要求 canonical base64；非图片字节、超量或模型无图片能力都会在创建 Turn 前拒绝。
- 图片预算超限会触发既有的 durable compaction，只保留当前 Turn 的图片与工具调用配对；没有 summarizer 时不生成视觉摘要。
- 结构检查不解码像素，也不构成对恶意图片内容的保证；GC、export、公开 JSONL 与 app-server 快照都不会输出图片 bytes、路径或 hash。

### 4.5 自定义命令（`/commands`）

把 markdown 文件放进 `~/.nexora/commands/`（子目录变成 `:` 命名空间，如 `opsx/propose.md` 即 `/opsx:propose`），或沿用 `~/.codex/prompts/*.md`；在 TUI 输入框键入 `/` 即可在候选里看到（`[user]`/`[codex]` 标注来源）。

- `/commands` 打开自定义命令选择器（command picker）：列出所有可用自定义命令（user 层 `~/.nexora/commands/**/*.md` 与 compat 层 `~/.codex/prompts/*.md`；项目层 `.nexora/commands` 按 ADR-0049 不读取），显示命令名、来源 `[user]`/`[codex]`、description 与 argument-hint。用 `j`/`k` 或 `↑`/`↓` 移动，`Enter` 选择，`Esc` 取消。
- 选中后把 `/${name} ` 动态插入输入框（composer），**不会自动发送**；用户补全参数后按回车，走现有自定义命令展开与执行流程。`/commands` 与直接输入 `/name args` 两种用法并存。
- 每次打开 picker 会调用一次 refresh 重新扫描命令目录（1s 节流）。若命令目录为空，picker 显示空状态提示并指向 `nexora commands list` 查看诊断。
- 选中后按参数展开，作为**一条普通用户消息**发给模型；它不改变权限、审批或沙箱，也不支持 `` !`cmd` ``、`@file` 或 `allowed-tools`。
- 模板可用 `$ARGUMENTS`、`$1`…`$9`；**没有占位符时参数会追加在末尾**（`ARGUMENTS: ...`）。
- `/help` 列出命令与来源；`nexora commands list` / `nexora commands show <name>` 只读查看。
- 不想读 Codex 目录：用户配置里设 `"commands": { "codexPrompts": false }`（项目配置不允许）。项目目录里的命令暂不读取。

详见 [ADR-0049](./adr/ADR-0049-custom-commands.md)。

---

## 5. 工具与安全

### 5.1 只读工具

默认只读。内建只读工具有：

- `read_file`：读取工作区文件
- `list_files`：列举目录（条目数超过预算时返回 `truncated: true`，调用方收窄 `path`/`maxDepth`）
- `search_text`：文本搜索（坚持「覆盖完整或失败」）
- `read_user_content`：读取用户目录内容（如 `~/.nexora/AGENTS.md` 用户规则）

只读工具的「权限」仍是策略/审批意义上的，**不是 OS 沙箱**（见 [5.5 沙箱边界](#55-沙箱边界)）。

### 5.2 写工具 `apply_patch`

写工具只有 `apply_patch` 一个，支持替换/更新、新建、删除和移动（重命名）文件。要在**同一次 invocation** 上同时给出三个开关：

```bash
nexora exec --allow-model-network \
  --allow-apply-patch \
  --accept-process-crash-durability \
  --accept-metadata-loss \
  "把 README 的命令示例补全"
```

| 开关 | 含义 |
| --- | --- |
| `--allow-apply-patch` | 注册并允许 `apply_patch`（权限仍是 `workspace-write`，仍需审批） |
| `--accept-process-crash-durability` | 接受「进程崩溃」档；OS 崩溃/断电时 `executionStarted` 可能丢失而修改已落盘，恢复无法区分「没执行」和「执行过但没记录」 |
| `--accept-metadata-loss` | 接受 patch 可能改变文件的 ACL/xattr/timestamps |

三者缺一不可：只给 `--allow-apply-patch` 会报 `openai_write_tools_require_durability_acceptance`（提示补 `--accept-process-crash-durability`）；不给 `--accept-metadata-loss` 时审批层会拒绝（`cli_metadata_loss_denied`）。新增的 create/delete/move 也必须满足同样的三层开关与审批，不能绕过 metadata loss 或 durability 确认。

输入是 `{ "changes": [...] }`，每个 change 支持以下操作（字段名如下）：

| 操作 | 字段 | 说明 |
| --- | --- | --- |
| 替换/更新（默认） | `relativePath`、`expectedSha256`、`find`、`replace`（可选 `op: "update"`） | 在既有文件中把唯一的 `find` 替换为 `replace`；`expectedSha256` 必须匹配原文件 preimage |
| 新建 | `op: "create"`、`relativePath`、`content` | 新建文件；目标路径必须不存在 |
| 删除 | `op: "delete"`、`relativePath`、`expectedSha256` | 删除既有文件；`expectedSha256` 必须匹配待删除文件的 preimage |
| 移动/重命名 | `op: "move"`、`relativePath`、`expectedSha256`、`destinationPath` | 把源文件移动到 `destinationPath`；`expectedSha256` 必须匹配源文件 preimage，目标路径必须不存在 |

示例（可直接作为 `apply_patch` 输入示意；`expectedSha256` 格式为 `sha256:<64 位十六进制>`）：

```json
{
  "changes": [
    {
      "relativePath": "src/config.ts",
      "expectedSha256": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      "find": "timeout: 30",
      "replace": "timeout: 60"
    },
    {
      "op": "create",
      "relativePath": "src/new-file.ts",
      "content": "export const ready = true;\n"
    },
    {
      "op": "delete",
      "relativePath": "src/old-file.ts",
      "expectedSha256": "sha256:2222222222222222222222222222222222222222222222222222222222222222"
    },
    {
      "op": "move",
      "relativePath": "src/draft.ts",
      "expectedSha256": "sha256:3333333333333333333333333333333333333333333333333333333333333333",
      "destinationPath": "src/final.ts"
    }
  ]
}
```

约束：

- `create` 与 `move` 的目标路径必须不存在；`move` 的 `destinationPath` 同样不能已存在。
- `delete` 与 `move` 必须提供 `expectedSha256`；更新操作同样必须提供。重复执行时 preimage/目标不存在校验会在写入前失败，而不是二次写入。
- 目标父目录必须已存在；`apply_patch` 不会自动创建缺失的父目录。
- `relativePath` 与 `destinationPath` 都是相对 workspace root 的路径，禁止绝对路径、`..` 逃逸或经 symlink/junction 逃出 workspace。
- metadata loss 与 durability 规则不变（见 [ADR-0021](./adr/ADR-0021-structured-patch.md)、[ADR-0031](./adr/ADR-0031-durability-contract.md)、[ADR-0060](./adr/ADR-0060-apply-patch-file-operations.md)）：`--accept-metadata-loss` 与 `--accept-process-crash-durability` 仍需显式确认；多文件 patch 不是事务，部分失败按既有 partial/rollback 语义处理。

### 5.3 durability 档概念

`stateDir` 所在文件系统的 durability 能力决定写工具的可用性：

| 档 | 覆盖 | 平台/文件系统 |
| --- | --- | --- |
| `os-crash` | 进程崩溃 + OS 崩溃/断电 | macOS APFS |
| `process-crash` | 进程崩溃 | Linux ext2/3/4/xfs/btrfs |
| `none` | 无保证 | Windows、网络盘/FUSE/同步盘等 |

`--accept-process-crash-durability` 是对「检测到的档所不覆盖的场景」的风险确认，不改变实际档位。`nexora doctor` 与 TUI 状态行会显示实际档位。

### 5.4 审批策略与免确认

**审批策略**（`approvalMode`，默认 `on-risk`）：

| 值 | 含义 |
| --- | --- |
| `always` | 一切副作用都需审批 |
| `on-risk` | 有风险副作用（write/process/network）需审批，无副作用自动放行 |
| `never` | 拒绝一切副作用（**不是**「全部自动同意」） |

Codex 兼容别名：`--ask-for-approval <untrusted|on-request|on-failure>` 与配置 `approval_policy` 映射为 `untrusted→always`、`on-request→always`、`on-failure→on-risk`；Codex 的 `never` 与 `granular` 无忠实对应，报 `CONFIG_UNSUPPORTED_KEY`。

**权限档**（`permissionProfile`）：

| 值 | 允许的副作用 |
| --- | --- |
| `untrusted` | 只读（`none`/`read`） |
| `workspace-write` | 只读 + 写文件 |
| `dangerous-host-access` | 全部（含 process/network） |

Codex 兼容别名：`--sandbox <read-only|workspace-write|danger-full-access>` 与配置 `sandbox_mode` 映射到上述三档。

**免确认**（危险）：

```bash
nexora exec --allow-model-network --dangerously-bypass-approvals "任务"
```

- `--dangerously-bypass-approvals`（也接受 Codex 全名别名 `--dangerously-bypass-approvals-and-sandbox`）：自动批准**每一次**工具调用，无确认、无沙箱隔离，可能产生不可逆副作用。
- 它**只存在于本次 invocation**，从不持久化、项目配置无法设置；它把策略强设为 `dangerous-host-access` + `on-risk` 并自动批准所有调用。
- 它**不会**注册 `apply_patch`：写文件仍需 `--allow-apply-patch` + `--accept-process-crash-durability`。
- **它不是 OS 沙箱**。

### 5.5 受控 shell（`--allow-node-exec`）

```bash
nexora exec --allow-model-network --allow-node-exec "任务"
```

- 注册结构化 `node_exec` 工具：`shell: false` 的 argv 执行、有界输出与超时、进程树清理。
- 无崩溃恢复幂等保证；`process` 副作用需要 `dangerous-host-access` 权限并在 `on-risk` 下**逐次人工审批**。
- 子进程只继承白名单环境变量，不会拿到 `OPENAI_API_KEY` 等凭据。

### 5.6 沙箱边界（重要）

Nexora 是纯 Node 实现，**没有 OS 沙箱**：

- 文件权限约束是「逻辑路径检查 + 策略/审批」，不是 OS 隔离。
- 同用户下的恶意本地进程竞态（TOCTOU）首版不防御（见 `THREAT_MODEL.md` §3.3）。
- 所有风险副作用（写文件、进程、网络）最终都经过策略 + 审批，这是唯一安全网。

### 5.7 联网搜索（`web_search` / `web_fetch`）

联网搜索让模型获取实时信息（最新文档、依赖变更、错误排查、时效性事实），通过两个只读工具暴露给模型：

| 工具 | 作用 | 结果 |
| --- | --- | --- |
| `web_search` | 在网页索引中发现候选 URL，返回候选 + 标题 + 摘要 | 带来源标注（`[source: url]`）的结果列表 |
| `web_fetch` | 抓取选中的具体页面（http/https），剥离样式转 Markdown | 带来源标注（URL 回显）的正文 |

目前支持以下路由（provider 可通过 `webSearch` 声明搜索能力）：

| provider / 配置 | 形态 | 暴露的工具 | 凭据 |
| --- | --- | --- | --- |
| `deepseek`（未声明 `webSearch` 时自动匹配） | 主动 API（DeepSeek 官方 Search/Fetch API） | 本地 tool `web_search` / `web_fetch` | 复用 `DEEPSEEK_API_KEY`（或 `providers.deepseek.credential.env`） |
| 任意 provider + `webSearch: { "mode": "active", "backend": "kimi" }` | 主动 API（Kimi `POST /v1/tools/search` + `/v1/tools/fetch`） | 本地 tool `web_search` / `web_fetch` | 复用该 provider 的 credential（如 `MOONSHOT_API_KEY`） |
| 任意 provider + `webSearch: { "mode": "active", "backend": "glm" }` | 主动 API（GLM `POST /web_search` + `/reader`） | 本地 tool `web_search` / `web_fetch` | 复用该 provider 的 credential（如 `ZHIPUAI_API_KEY` / `ZAI_API_KEY`） |
| 任意 provider + `webSearch: { "mode": "active", "backend": "stepfun" }` | 主动 API（StepFun `POST /v1/search`，仅搜索） | 仅本地 tool `web_search`（`capabilities.fetch=false`，**不注册 `web_fetch`**） | 复用该 provider 的 credential（如 `STEP_API_KEY` / `STEPFUN_API_KEY`） |
| 任意 `openai-responses` provider（如 `minimax`）+ `webSearch: { "mode": "hosted" }` | server-side hosted `web_search`（MiniMax Server Tools Beta） | 不注册本地工具，请求 `tools` 追加 `{"type":"web_search"}`；**不提供 `web_fetch`** | 复用该 provider 的 credential（如 `MINIMAX_API_KEY`） |
| `tokenlink`（hy4 / hy4-flash 等，需 `openai-responses`） | server-side hosted `web_search`（需 provider 配置 `webSearch: { "mode": "hosted" }`） | 不注册本地工具，向模型请求 `tools` 追加 `{"type":"web_search"}`；**不支持 `web_fetch`** | 复用 `TOKENLINK_API_KEY` |

`webSearch` 的 `backend` 枚举预留了 `wsa`（适配器尚未实现）；声明了未注册 backend 时运行时报 `web_search_backend_unavailable`（不会静默回退 DeepSeek）。其它未声明搜索能力的 provider（或 tokenlink 未声明 hosted）开启 `--allow-web-search` 时报 `web_search_unavailable_for_provider`。

**用法**（deepseek 场景）：

```jsonc
// ~/.nexora/config.jsonc
{
  "schemaVersion": 1,
  "model": { "provider": "deepseek", "id": "deepseek-chat" },
  "providers": {
    "deepseek": {
      "kind": "openai-chat",
      "baseUrl": "https://api.deepseek.com/v1",
      "models": [{ "id": "deepseek-chat", "contextWindowTokens": 65536 }]
    }
  }
}
```

```bash
export DEEPSEEK_API_KEY=sk-...

# 每次 invocation 显式 --allow-web-search（或在用户配置持久化 allowWebSearch: true）
nexora exec --allow-model-network --allow-web-search "查一下最新的 React 19 有哪些破坏性变更"
```

**用法**（Kimi / GLM 主动 API 场景，按 provider 声明 `webSearch.mode = "active"`）：

```jsonc
// ~/.nexora/config.jsonc
{
  "schemaVersion": 1,
  "model": { "provider": "kimi", "id": "<model-id>" },
  "providers": {
    "kimi": {
      "kind": "openai-chat",
      "baseUrl": "https://api.moonshot.cn/v1",
      "credential": { "env": "MOONSHOT_API_KEY" },
      "webSearch": { "mode": "active", "backend": "kimi" },
      "models": [{ "id": "<model-id>" }]
    },
    "glm": {
      "kind": "openai-chat",
      "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
      "credential": { "env": "ZHIPUAI_API_KEY" },
      "webSearch": {
        "mode": "active",
        "backend": "glm",
        "searchEngine": "search_std"
      },
      "models": [{ "id": "<model-id>" }]
    }
  }
}
```

```bash
export MOONSHOT_API_KEY=...   # Kimi；GLM 使用 ZHIPUAI_API_KEY / ZAI_API_KEY
nexora exec --allow-model-network --allow-web-search "查一下最新的 React 19 有哪些破坏性变更"
```

- Kimi backend 默认请求 `https://api.moonshot.cn/v1/tools/search` 与 `/v1/tools/fetch`，可用 `webSearch.baseUrl`（根地址如 `https://api.moonshot.cn`）覆盖；`web_fetch` 返回 Markdown。
- GLM backend 默认 `https://open.bigmodel.cn/api/paas/v4/web_search` 与 `/reader`，可用 `webSearch.baseUrl` 覆盖（国际站如 `https://api.z.ai/api/paas/v4`）；`searchEngine` 可选 `search_std`（默认）/`search_pro`/`search_pro_sogou`/`search_pro_quark`。
- `kimi` / `glm` provider 实际模型 id 与模型服务 baseUrl 请按各自账号配置；上面 `<model-id>` 只是占位。

**用法**（StepFun 主动 API / MiniMax hosted，补充配置片段）：

```jsonc
// ~/.nexora/config.jsonc 的 providers 中
"stepfun": {
  "kind": "openai-chat",
  "baseUrl": "https://api.stepfun.com/v1",
  "credential": { "env": "STEP_API_KEY" },
  "webSearch": { "mode": "active", "backend": "stepfun", "category": "programming" },
  "models": [{ "id": "<model-id>" }]
},
"minimax": {
  "kind": "openai-responses",
  "baseUrl": "https://api.minimax.cn/v1",
  "credential": { "env": "MINIMAX_API_KEY" },
  "webSearch": { "mode": "hosted" },
  "models": [{ "id": "MiniMax-M2.1" }]
}
```

- StepFun `category` 可选 `programming` / `research` / `gov` / `business`；`baseUrl` 默认 `https://api.stepfun.com`（如已以 `/v1` 结尾则 backend 只拼 `/search`），仅注册 `web_search`，不注册 `web_fetch`。
- MiniMax 通过通用 `openai-responses` hosted 路径接入（默认国内站 `https://api.minimax.cn/v1`，国际站 `api.minimax.io` 待核实）；不注册本地 `web_search` / `web_fetch`，不提供 `web_fetch`；Server Tools 为 Beta，`pause_turn` 多轮续跑尚未支持，`annotations` 来源仅保留正文输出。

**用法**（tokenlink 场景，hosted server-side 搜索）：

```jsonc
// ~/.nexora/config.jsonc
{
  "schemaVersion": 1,
  "model": { "provider": "tokenlink", "id": "hy4" },
  "providers": {
    "tokenlink": {
      "kind": "openai-responses",
      "baseUrl": "https://api.tokenlink.example/v1",
      "credential": { "env": "TOKENLINK_API_KEY" },
      "webSearch": { "mode": "hosted" },
      "models": [
        { "id": "hy4", "contextWindowTokens": 128000 },
        { "id": "hy4-flash", "contextWindowTokens": 128000 }
      ]
    }
  }
}
```

```bash
export TOKENLINK_API_KEY=sk-...

nexora exec --allow-model-network --allow-web-search "查一下最新的 React 19 有哪些破坏性变更"
```

开关与路由：

- `--allow-web-search` 是出站确认：可由命令行 flag 给出，也可在用户配置 `~/.nexora/config.jsonc` 持久化 `allowWebSearch: true`（类比 `allowMcpNetwork`）；项目配置写它会被拒绝（`CONFIG_POLICY_VIOLATION`）。环境变量和项目 trust 不能代替。
- 路由按当前 `model.provider` 决定，不会静默跨 provider 回退：
  - `model.provider = "deepseek"` 且未配置 `webSearch`：自动走 DeepSeek 主动 API，无需 `webSearch` 配置块。
  - 任意 provider 配置 `webSearch: { "mode": "active", "backend": "kimi" | "glm", ... }`（或旧配置 `deepseek` active）：走对应主动 API 后端，注册本地 `web_search`（及后端声明 `fetch` 时的 `web_fetch`）；凭证使用该 provider 的 `credential.env`（默认 `<PROVIDER>_API_KEY`）。
  - `model.provider = "tokenlink"`（`openai-responses`）：需在该 provider 配置显式声明 `webSearch: { "mode": "hosted" }`；开启开关后请求 `tools` 追加 `{"type":"web_search"}`，由服务端执行搜索，不注册本地 `web_search`/`web_fetch`，也不支持 `web_fetch`。
  - 声明了尚未实现的 `mode: "active"` backend（如 `wsa`）：报 `web_search_backend_unavailable`（退出码 1），不会静默回退。
  - 其它 provider，或 tokenlink 未声明 hosted：报 `web_search_unavailable_for_provider`（退出码 1）。
- 通用兜底（Tavily / Brave / SearXNG）留待后续实现（见 [ADR-0058](./adr/ADR-0058-web-search.md) 决策 5）。

成本与次数上限：

- DeepSeek Search/Fetch 按 **$0.75/1000 成功请求**计费（复用模型 key，无额外订阅）。每次 Turn 有次数上限：`web_search` 最多 **5** 次、`web_fetch` 最多 **10** 次（两个工具共享同一份预算，按 invocation 计数）。超限时工具返回错误码，不会继续外呼刷账单。
- Kimi / Moonshot 主动 API：Basic Search ¥0.01/次、Search Pro ¥0.015/次、Fetch ¥0.01/次（按官方定价页口径，国际站不同，以账号账单为准）；复用 provider 的 `MOONSHOT_API_KEY`。
- GLM 智谱主动 API：`search_std` ¥0.01/次、`search_pro` ¥0.03/次、`search_pro_sogou`/`search_pro_quark` ¥0.05/次；Web Reader `/reader` 单价未公开，按控制台账单为准；复用 provider 的 `ZHIPUAI_API_KEY` / `ZAI_API_KEY`。
- StepFun 阶跃星辰主动 API：`POST /v1/search` 按官方定价 **0.04 元/次**；仅搜索，无官方 REST fetch（不注册 `web_fetch`，需要抓取时另行引入通用抓取/MCP）；复用 provider 的 `STEP_API_KEY` / `STEPFUN_API_KEY`。
- MiniMax 联网搜索（Server Tools，**Beta**）：Responses `web_search` 约 **¥0.03/次** + 模型 token，复用 provider 的 `MINIMAX_API_KEY`；当前通过 `openai-responses` + `webSearch: { "mode": "hosted" }` 接入，真实事件/`pause_turn` 续跑与计费口径以网关实测为准。
- tokenlink hosted 搜索费用按 TokenHub 联网搜索口径约 **7 元/千次（hy4）/ 12 元/千次（hy4-flash）**（最终计费以网关确认为准），复用 `TOKENLINK_API_KEY`；调用次数可从响应的 `usage.tool_usage.web_search_call` 观测。
- tokenlink hosted 模式暂未透传 `search_source` / `search_context_size` 等搜索参数。

安全（ADR-0058 决策 6）：

- `sideEffect` 归为 `read`（只读网页，不产生副作用），**不是** `network`；出站由独立 `--allow-web-search` 开关控制。
- `web_fetch` 只接受 http/https 且无内嵌用户名/密码的 URL，复用 `bounded-fetch`（redirect error、credentials omit、超时）；tokenlink hosted 模式 Phase 1 不提供 `web_fetch`。
- 搜索结果/正文有大小上限，超限截断；内容以「带来源引用」形式进入 context，不混入系统提示。tokenlink hosted 非流式响应暂未返回 `annotations`，来源依赖正文中的链接，需要人工核对引用。
- 网页内容**不进**本地日志、遥测或公开 JSONL（redaction）。

错误码：

| 错误码 | 含义 |
| --- | --- |
| `web_search_unavailable_for_provider` | 当前 provider 未声明可用的搜索能力（如 tokenlink 未声明 `webSearch.mode = "hosted"`），或缺少对应搜索路由 |
| `web_search_backend_unavailable` | provider 声明了 `webSearch.mode = "active"`，但对应 backend 尚未实现/未注册 |
| `web_search_credential_missing` | 对应 provider 的搜索凭据缺失或不可用（如 `DEEPSEEK_API_KEY` / `MOONSHOT_API_KEY` / `ZHIPUAI_API_KEY`） |
| `web_search_http_error` | 搜索/抓取 API 返回非 2xx |
| `web_search_invalid_response` | 搜索/抓取 API 响应格式非法 |
| `web_search_aborted` | 请求被取消或超时 |
| `web_search_limit_exceeded` | 本轮 `web_search` 次数超上限（5 次） |
| `web_fetch_limit_exceeded` | 本轮 `web_fetch` 次数超上限（10 次） |
| `web_search_failed` / `web_fetch_failed` | 后端调用失败或网络错误 |

---

## 6. MCP 扩展

### 6.1 配置 MCP server

MCP server 通过用户配置 `~/.nexora/config.jsonc` 的 `mcp.servers` 字段，或显式 `--mcp-config <path>` 文件接入。**项目配置不能声明 MCP**（避免 checkout 即执行命令）。

stdio（本地进程）：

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

Streamable HTTP（远程，需 `--allow-mcp-network`）：

```jsonc
{
  "schemaVersion": 1,
  "mcp": {
    "servers": [
      { "name": "api", "url": "https://mcp.example.com/mcp", "readOnly": true, "auth": { "type": "oauth" } }
    ]
  }
}
```

或独立的 MCP 文档文件（严格 JSON，schemaVersion 1），通过 `--mcp-config` 传入：

```bash
nexora exec --allow-model-network --mcp-config ./mcp.json "用 MCP 工具查找文件"
```

字段说明：

| 字段 | 说明 |
| --- | --- |
| `name` | 唯一名称，`^[a-z][a-z0-9_-]{0,31}$` |
| `command` / `args` / `env` | stdio 进程启动（`env` 只继承白名单变量） |
| `url` / `headers` | HTTP 端点（远程必须 `https:`，`http:` 仅 loopback） |
| `readOnly` | **你的断言**，不是服务器自报 annotation；不标 `readOnly` 的工具按 `process` 处理，需要 `dangerous-host-access` + 逐次审批 |
| `timeoutMs` | 每工具超时，**毫秒**（默认 30000，范围 1000–120000）。Codex 的 `tool_timeout_sec` 是**秒**，由兼容层 `round(秒×1000)` 折叠 |
| `tools` | 工具名白名单（原始 MCP 工具名，非命名空间名）；缺省暴露全部，每 server 最多 64 个 |
| `disabledTools` | 禁用名单（Codex 别名 `disabled_tools`） |
| `auth` | HTTP server 的 OAuth 配置（`type: "oauth"`，可选 `clientId`/`scope`/`callbackPort`） |

限制：每文档最多 8 个 server；工具名带命名空间 `mcp__<server>__<tool>`；参数在客户端按 JSON Schema 2020-12 校验（不做类型强制/默认值/format 检查）；schema 无法编译的工具不注册。`--mcp-config` 与用户配置同时存在时，前者**完全覆盖**后者。

### 6.2 `mcp` 子命令

```bash
nexora mcp status --config <path>    # 只读查看配置（不启动服务、不输出 URL/环境值/header 值）
nexora mcp add <name> <url>          # 记录 HTTP server（自动探测 OAuth）
nexora mcp add <name> --command <cmd> [args...]   # 记录 stdio server
nexora mcp login  <server> --allow-mcp-network [--config <path>] [--no-open] [--callback-port <n>]
nexora mcp logout <server> [--config <path>]      # 仅清除本地凭据，不撤销 token
```

- `mcp add`：把 server 写进 `~/.nexora/config.jsonc`（保留其它字段/注释字节不变；同名覆盖）。对 HTTP server 只做 RFC 9728 well-known 探测以决定是否加 `auth: { type: "oauth" }`；不发起业务请求、不启动进程。**不要求** `--allow-mcp-network`。
- `mcp status`：只读展示 name/kind/readOnly/timeoutMs/白名单，以及每个 OAuth server 的 `authStatus`（`none`/`needs-login`/`authenticated`）。不发请求、不打印 token。

### 6.3 OAuth 与 `--allow-mcp-network`

含 HTTP server 时，运行时**必须**给出 `--allow-mcp-network`（也可在用户配置里持久化 `allowMcpNetwork` 或 `network_access: true`）。缺失时报 `mcp_network_not_allowed`（退出码 2），不发任何请求。

登录流程（`nexora mcp login <server> --allow-mcp-network`）：

- 授权码 + PKCE（S256）流程；目标必须是带 `auth.type: "oauth"` 的 HTTP server，否则报 `mcp_server_not_found` / `mcp_server_not_http` / `mcp_server_not_oauth`（退出码 2）。
- 授权 URL 只打印到 **stderr**；默认自动调用系统浏览器（失败不致命），`--no-open` 只打印不开浏览器。
- 回调只绑定 `127.0.0.1`，端口默认随机；`--callback-port <n>`（1024–65535）或 `auth.callbackPort` 可固定。整次登录 5 分钟超时。
- 成功时 stdout 只有一行不含秘密的 JSON（`authStatus: "authenticated"`）；失败是 stderr 上的固定码（`mcp_oauth_failed`，可带原因如 `mcp_login_denied`/`mcp_login_timeout`/`mcp_login_port_in_use`）。
- 令牌保存在 `~/.nexora/mcp-oauth/`（目录 0700、文件 0600），**不写进配置**。登录后 `exec`/`tui`/`app-server` 直接使用已保存令牌，运行时不会打开浏览器或等待输入；未登录时报 `mcp_auth_required: run nexora mcp login <server>`。
- `mcp logout` 只清本地凭据（`remoteRevocation: false`），**不撤销** token（RFC 7009 撤销未实现）。

---

## 7. 线程管理

`thread` 子命令管理持久化线程（journal + SQLite 投影）。`--state-dir <path>` 可指定状态目录。

```bash
nexora thread list [--state-dir <path>] [--limit <n>]           # 列出线程（默认 50，上限 500）
nexora thread show <threadId> [--state-dir <path>]              # 查看单个线程摘要
nexora thread search <query> [--state-dir <path>] [--limit <n>] # 搜索线程文本与工具名（查询 ≤ 256 字符）
nexora thread resume <threadId> [--state-dir <path>]            # 重开线程、恢复不确定工作并报告状态
nexora thread archive <threadId> [--state-dir <path>]           # 归档（只接受读）
nexora thread delete <threadId> --yes [--state-dir <path>]      # 永久删除（需 --yes）
nexora thread export <threadId> --out <path> [--include-artifacts] [--state-dir <path>]
nexora thread repair [--list] [--state-dir <path>]              # 列出残留锁候选
nexora thread repair <threadId> [--state-dir <path>]            # 打破一个已确认停止属主的锁
```

子命令说明与示例：

| 子命令 | 用途 | 示例 |
| --- | --- | --- |
| `list` | 列出投影线程摘要 | `nexora thread list --limit 20` |
| `show` | 显示一个线程的摘要（threadId、watermark、lifecycle、activeTurnId、turn 列表） | `nexora thread show <threadId>` |
| `search` | 按 query 搜索线程文本与工具名 | `nexora thread search "apply_patch"` |
| `resume` | 重开持久化线程、恢复不确定工作并报告状态 | `nexora thread resume <threadId>` |
| `archive` | 标记为 archived（之后只接受读） | `nexora thread archive <threadId>` |
| `delete` | 永久删除线程、artifact 与投影行（marker-first 可重入删除） | `nexora thread delete <threadId> --yes` |
| `export` | 导出一个线程快照（含记录数与 artifact 数；`--include-artifacts` 带 artifact） | `nexora thread export <threadId> --out ./export` |
| `repair` | `--list` 列出「记录的 owner pid 已不存在」的残留锁候选；对指定线程打破死属主锁 | `nexora thread repair --list` |

注意事项：

- `delete` 必须 `--yes`，否则退出码 2；`export` 必须 `--out`。
- 线程不存在时（`thread_not_found`）退出码 1。
- 线程锁有严格 fencing：进程崩溃后 `.nexora-lock` 残留，所有新 writer fail closed；`repair <threadId>` 会校验属主 pid 确实已停止才打破锁（`thread_lock_held` 表示属主仍存活）。首版无自动 stale takeover，详见 `RECOVERY_RUNBOOK.md` §6。
- 归档线程不可 resume（`thread_archived`）。
- `gc` 会跳过持锁线程（`skippedLocked`）。

---

## 8. 诊断与运维

### 8.1 `doctor`

```bash
nexora doctor                  # 单行机器输出（等价 --json）
nexora doctor --human          # 人类可读排版
nexora doctor --json           # 显式机器输出
nexora doctor --bundle ./diag.json   # 生成 0600 脱敏 bundle（可分享）
nexora doctor --state-dir <path>     # 显式指定状态目录
nexora doctor --mcp-config <path>    # 检查显式 MCP 文档
```

`doctor` 是**只读、无副作用**的诊断：不打开/迁移 SQLite、不解析远端凭据、不取 Thread 锁、不 spawn `rg`/`git`、不写 state 目录。

共 **20 项检查**（17 项核心 + 3 项 MCP），`--bundle` 时额外追加 1 项 `bundle`：

- 安装：`node`（要求 ≥22.13.1）、`platform`、`tui-runtime`
- 配置：`config`（provider/trust/layers，配置损坏时作为 `fail` 项报告而非提前退出）
- 凭据：`credential`、`credential-source`、`keychain`（只报来源与状态，永不输出值）
- 状态：`state-dir`（权限）、`storage`、`journal`（manifest 与末段尾行）、`thread-lock`、`projection`、`disk`（低于 1 GiB 告警）
- MCP：`mcp`、`mcp-servers`、`mcp-oauth`（只读，不启动 server、不发请求）
- 环境：`logs`、`search`（rg）、`git`、`sandbox`

退出码：全部 `ok` 为 0，任一 `fail` 为 1；`warn` 不影响退出码。`--bundle` 只保留 invocationId、事件名、级别、白名单字段与固定 errorCode，不含 Thread/Turn 标识、路径或日志正文。

### 8.2 本地日志

日志默认关闭，从不写入 stdout/stderr：

```bash
export NEXORA_LOG_LEVEL=debug   # off（默认）| debug | info | warn | error
```

- 每次 invocation 一个文件：`~/.nexora/logs/<时间戳>-<invocationId>.log`；目录 0700、文件 0600，单文件 1 MiB 后停止写入，目录内保留 20 个文件。
- 不记录 prompt、文件正文、patch、工具参数/输出或图片 bytes；`authorization`、`apiKey`、`token` 等键与 `Bearer …`、`sk-…`、私钥块、base64 data URL 会被擦除。
- 项目配置不能开启/关闭/重定向日志；日志目录不安全或写入失败只关闭本次日志，不影响 Turn 或退出码。

### 8.3 遥测（opt-in）

默认不导出任何 trace/metric。需要时显式提供 OTLP/HTTP 端点：

```bash
export NEXORA_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
export NEXORA_OTEL_SERVICE_NAME=nexora   # 可选
```

导出 `nexora.turn` → `nexora.model.request` / `nexora.tool.execute` 的 span，以及 turn/model/tool 时长、重试次数与 token 用量指标。属性只允许操作字段，不含 Thread/Turn/Step/Call ID 之外的路径、prompt、工具参数与输出。有界（512 span / 128 series 缓冲），失败只计数、不影响退出码，CLI 退出最多等 1.5 秒。

### 8.4 协议 schema

```bash
nexora protocol schema          # 全部已冻结的公共协议（等价 schema all）
nexora protocol schema jsonl    # 稳定候选 jsonl/v1（别名 jsonl/v1）
nexora config schema            # 配置文档 schema
```

`jsonl/v1` schema 为 JSON Schema 2020-12，`$id` 固定、`additionalProperties: false`，7 种事件类型一一对应；v1 内只增不减：新增事件或字段会同步更新 schema，删除、重命名或语义变化进入 v2。app-server 是 experimental，无稳定 schema，不承诺跨 revision 兼容。

### 8.5 恢复

本地状态（journal、SQLite 投影、凭据文件、配置、锁）损坏时的定位与恢复步骤见 [RECOVERY_RUNBOOK.md](./RECOVERY_RUNBOOK.md)。要点：

- journal 尾部半行会由恢复路径自动截断；中间损坏必须 fail closed，**没有** CLI 修复命令。
- `projection.sqlite` 只是投影，可安全删除重建（journal 是唯一事实源）；`nexora thread list` 会触发按需重建。
- 收集诊断用 `nexora doctor --bundle <path>`，不要直接打包原始 `~/.nexora` 目录。

---

## 9. 退出码

`nexora --help` 与 README 输出同一张表（1.0 前为候选，可能调整）：

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功 |
| `1` | 运行时失败：工具、projection 或存储错误 |
| `2` | 用法或参数/配置校验失败 |
| `130` | 被 Ctrl+C 中断 |

典型场景：

- `0`：`--help`/`--version`、`exec` 完成、`config read`、`doctor` 全 ok 等。
- `1`：模型请求失败（`model_turn_failed`）、`thread_not_found`、投影不可用、写工具被拒等运行时错误。
- `2`：未知命令、未知 flag、`--provider` 给非法值、`openai_model_required`、`model_network_not_allowed`、`project_config_untrusted`、`mcp_*` 用法错误、`CONFIG_*` 配置错误等。
- `130`：由 interrupt coordinator 统一映射的 Ctrl+C 中断（TUI 中第一次 Ctrl+C 中断当前 Turn；第二次请求资源关闭）。`nexora mcp login` 被 Ctrl+C 中断也返回 130，且不留半写凭据。

---

## 10. 常见问题与故障排查

### 10.1 凭据未配置

| 症状（stderr） | 原因 | 解决 |
| --- | --- | --- |
| `credential_missing` | 环境变量 `<PROVIDER>_API_KEY` 未设置（且无 Keychain 条目/显式注入） | `export DEEPSEEK_API_KEY=sk-...`（或对应 provider 变量），或 `NEXORA_KEYCHAIN=1` 下写入 Keychain |
| `credential_invalid` | 凭据存在但格式非法（Authorization 头校验失败） | 检查 key 是否被污染/截断 |
| `nexora auth status` 显示 `status: missing` | 本地凭据未就绪 | 先配置环境变量，再用 `nexora auth status` 复核（只报来源与状态，不验远端、不输出值） |

`nexora auth status [--json]` 按配置列出每个 provider 的 `status` 与 `envName`。

### 10.2 模型不可用

| 症状 | 原因 | 解决 |
| --- | --- | --- |
| `openai_model_required` | 选了真实 provider 但没显式指定模型（模型 id 来自 defaults 或为空） | 用 `--model <id>` 或配置 `model.id` |
| `model_network_not_allowed` | 真实模型需每次显式 `--allow-model-network` | 加 `--allow-model-network` |
| `provider_unknown` | `model.provider` 指向未在 `providers` 里声明的名称 | 检查 `providers` 配置或拼写 |
| `provider_kind_unavailable` | 模型描述符声明了该 `kind` 不支持的能力 | 去掉冲突的 `capabilities`，或换 kind |
| `provider_model_unknown` | provider 未列出该模型（且能力/预算需显式声明时） | 在 `providers.<name>.models[]` 补声明 |
| `model_request_failed` / `model_turn_failed` | 请求失败（http/transport/超时/重试用尽） | 检查网络、endpoint、`baseUrl`；`NEXORA_LOG_LEVEL=debug` 看日志 |

### 10.3 写工具被拒

| 症状 | 原因 | 解决 |
| --- | --- | --- |
| `openai_write_tools_require_durability_acceptance` | 给了 `--allow-apply-patch` 但缺 durability 确认 | 加 `--accept-process-crash-durability` |
| `cli_metadata_loss_denied` | 缺 `--accept-metadata-loss` | 加 `--accept-metadata-loss` |
| `cli_exec_denied` | 非只读工具未显式启用/审批未通过 | 写文件加 `--allow-apply-patch`；进程加 `--allow-node-exec` |
| `allow_apply_patch_sandbox_conflict` | `--allow-apply-patch` 隐含 `workspace-write`，与显式 `--sandbox`/`-c` 不同档冲突 | 去掉冲突的 `--sandbox` 或 `-c permissionProfile=...` |
| `allow_node_exec_sandbox_conflict` | `--allow-node-exec` 隐含 `dangerous-host-access`，与更低的显式档冲突 | 同上 |
| Windows / 非白名单文件系统写失败 | `durability: none`，拒绝写工具 | 换到 APFS/ext4 等白名单本地文件系统 |

### 10.4 MCP 未登录 / 网络

| 症状 | 原因 | 解决 |
| --- | --- | --- |
| `mcp_auth_required: run nexora mcp login <server>` | OAuth server 未登录/令牌过期 | `nexora mcp login <server> --allow-mcp-network` |
| `mcp_network_not_allowed` | 含 HTTP server 但缺 `--allow-mcp-network` | 加 `--allow-mcp-network`（或在用户配置持久化 `allowMcpNetwork: true`） |
| `mcp_server_not_found` / `mcp_server_not_http` / `mcp_server_not_oauth` | login 目标不符 | 确认 server 名与 `--config` 文档，且是带 `auth.type: "oauth"` 的 HTTP server |
| `mcp_oauth_failed (mcp_oauth_store_insecure)` | 凭据文件/目录权限过宽 | 修复 `~/.nexora/mcp-oauth/` 权限（目录 0700、文件 0600）后重新 login |
| `mcp_oauth_failed (mcp_oauth_store_corrupt)` | 凭据文件内容损坏 | `nexora mcp logout <server>` 后重新 `login` |
| `mcp_config_unreadable` / `mcp_config_invalid` / `mcp_config_limit_exceeded` | MCP 文档读取/解析/超限失败 | 检查 `--mcp-config` 文件或用户配置 `mcp.servers` |

### 10.5 配置错误

| 症状 | 含义 | 解决 |
| --- | --- | --- |
| `CONFIG_INVALID` | 文档格式/结构/权限/大小非法，或两种格式并存 | 修正或删除对应层配置文件，`nexora doctor --human` 复核 |
| `CONFIG_SCHEMA_UNSUPPORTED` | `schemaVersion` 高于当前支持版本 | 升级 nexora |
| `CONFIG_UNSUPPORTED_KEY` | 认得但不支持的 Codex 键（仅报键名） | 从配置移除该键 |
| `CONFIG_POLICY_VIOLATION` | 项目层写入禁止字段，或试图提权 | 移除项目层违规字段（这是安全边界，不要靠 trust 绕过） |
| `project_config_untrusted` | 项目配置存在但未被信任 | 检查后用 `nexora config trust --workspace <path> --hash <sha256>`，或 `config revoke` |
| `configured_model_not_supported_by_scripted_surface` | scripted 预览下配置了真实模型名 | 用 `--provider openai` 或 `--fake` 的默认模型 |
| `cli_override_conflict` | 两个 CLI 来源（flag 与 `-c`）对同一设置意见不一致 | 统一到一种写法 |

### 10.6 其它高频

| 症状 | 说明 |
| --- | --- |
| `tui_requires_tty` | TUI 需要 TTY，非交互环境改用 `nexora exec --jsonl` |
| `app_server_requires_stdio` | app-server 需要 stdin 连接 |
| `sqlite_projection_unavailable` | 投影不可用（只影响索引，journal 不受影响）；见 `RECOVERY_RUNBOOK.md` §3 |
| `thread_lock_held` | 目标线程锁的属主进程仍存活，不能 repair；确认进程已停止后再 `thread repair` |
| `thread_not_found` | 线程不存在或状态目录为空 |
| `CLI arguments exceed the configured limit` | 参数超过 256 个或合计 64 KiB |
| `JSONL stream faulted (backpressure_overflow)` | JSONL 背压溢出，从存储重新同步后继续 |

---

## 附：命令全集速查

```text
nexora exec           headless 执行（默认只读脚本预览；--provider openai + --model + --allow-model-network 走真实模型）
nexora tui            交互式 TUI（需 TTY；无参数运行 nexora 等价于此）
nexora app-server     experimental JSON-RPC/NDJSON 服务（stdio）
nexora doctor         只读诊断（20 项检查）
nexora config         配置 read/schema/trust/revoke
nexora protocol       协议 schema（schema [jsonl|all]）
nexora mcp            MCP status/add/login/logout
nexora auth           凭据状态（status）
nexora thread         线程 list/show/search/resume/archive/delete/export/repair
nexora gc             有界保留清理（--dry-run / --state-dir）
nexora commands       自定义命令 list/show
nexora update         版本检查与全局更新（--check 仅检查）
```

`nexora --help` 打印同一份命令表与全部选项说明。
