# 阶段 8 兼容面冻结盘点（JSONL v1 + CLI flags + exit codes）

> 维护：阶段 8 退出条件「JSONL v1 stable：兼容面冻结」「CLI flags 和 exit codes stable」「所有公开兼容面有 golden fixture」的盘点产物。本文逐项列出三类公开兼容面，并为每一项标注状态。路径相对 `packages/nexora/`，除非另有说明。

## 状态标注约定

| 状态 | 含义 |
| --- | --- |
| 已稳定 | 冻结前无需改动，语义与实现一致，有测试/结构保证 |
| 冻结前需决策 | 不是 bug，但冻结前需要团队拍板的语义/词表/范围问题 |
| 冻结前需修复 | 实现与文档/帮助文本存在不一致，冻结前要改 |

---

## 1. JSONL v1 事件 schema

来源：`src/protocol/schema/jsonl-v1.ts`（声明式表生成 JSON Schema 2020-12，`additionalProperties: false`）+ `src/protocol/jsonl/v1/events.ts`（`JsonlV1Event` 类型 + 投影函数）。

- protocol 固定 `nexora.jsonl`，v 固定 `1`；`$id` 固定 `https://nexora.dev/protocol/jsonl-v1.json`。
- 结构保证：`coveredEventTypes` 按 `JsonlV1Event["type"]` 穷举，新增事件类型若不同步更新 schema 表则编译失败（`jsonl-v1.ts:33-41`）。
- 全部字段是 allowlist，不含 prompt / 文本 / 工具参数 / 输出正文。

### 1.1 事件全集（7 种）

公共字段（每种事件都有，`required`）：`protocol`（const `"nexora.jsonl"`）、`v`（const `1`）、`seq`（integer ≥ 1）、`type`（事件名）。

| # | type | 必填字段（除公共字段） | 枚举/取值 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | `turn` | `status`, `threadId`, `turnId` | `status`: `queued` / `completed` / `failed` / `interrupted` / `recoverable` | 已稳定 |
| 2 | `model_item` | `itemType`, `itemId`, `turnId`（可选 `stepId`） | `itemType`: `user_message` / `assistant_message` / `reasoning_summary` / `provider_opaque_state` | 已稳定 |
| 3 | `agent_item` | `itemType`, `itemId`, `turnId`, `textHash` | `itemType`: `user_message` / `agent_message` / `reasoning_summary` | 已稳定 |
| 4 | `tool_call` | `itemId`, `callId`, `callIndex`, `name`, `argumentsHash` | `callIndex`: integer ≥ 0 | 已稳定 |
| 5 | `tool_output` | `itemId`, `callId`, `callIndex`, `status`, `outputHash` | `status`: `cancelled` / `denied` / `error` / `ok` / `uncertain` / `unknown_tool` | 已稳定 |
| 6 | `fault` | `code`, `resyncRequired` | `code`: const `backpressure_overflow`；`resyncRequired`: const `true` | 已稳定 |
| 7 | `result` | `status`, `threadId`, `turnId` | `status`: `completed` / `interrupted` / `failed` / `unknown` | 已稳定 |

### 1.2 字段级盘点

| 事件 | 字段 | 说明 | 状态 |
| --- | --- | --- | --- |
| 公共 | `seq` | 流内行号，从 1 起、无空洞；transport 自身 sequence 保持内部，allowlist 丢弃不造成 stdout 空洞（`events.ts:126-131`） | 已稳定 |
| `model_item` | `stepId` | 可选；仅 committed item 输出，`started` phase 丢弃避免重复行（`events.ts:163-166`） | 已稳定 |
| `model_item` | `itemType=provider_opaque_state` | 预留枚举；scripted/fake provider 声明 `providerOpaqueState: false`，当前不产出 | 已稳定（预留未使用） |
| `agent_item` | `textHash` | 由 `agentItem.appended` 的 `text` 经 `hashText` 派生，从不携带原文 | 已稳定 |
| `agent_item` | `itemType` 映射 | `userMessage`→`user_message`、`agentMessage`→`agent_message`、`reasoningSummary`→`reasoning_summary`（`events.ts:111-115`） | 已稳定 |
| `tool_output` | `status` | 白名单集合 `toolOutputStatuses` 之外的内部状态 drop 而非加宽（`events.ts:117-124, 207`） | 已稳定 |
| `fault` | `code` | `TransportFaultCode = "backpressure_overflow"` 唯一值，类型封闭（`transports/in-process/in-process-transport.ts:6`） | 已稳定 |
| `result` | 生成 | 由 `createJsonlV1Result` 单独构造，非 transport 事件（`events.ts:225-242`）；`exec` 里 `jsonlResultStatus` 把非 completed/interrupted/failed 折叠为 `unknown` | 已稳定 |

### 1.3 JSONL v1 漂移点与决策

- **无修复项**。7 种事件、字段、枚举均与运行时投影闭环一致，schema 测试（`test/protocol/schema/jsonl-v1.test.ts`）对每种事件做「接受投影产物、拒绝多余字段/未知枚举/缺失字段/坏 seq」的双向校验。
- **预留项记录**：`model_item.itemType = provider_opaque_state` 是声明了但尚未被任何 provider 产出的枚举值；冻结后属「v1 只增不减」的允许扩展方向，无需移除。

---

## 2. CLI flags 全集

来源：`src/cli/help.ts`（全局 Options 区）+ `src/cli/command-table.ts`（命令 help 行）+ 各命令解析器（`configuration.ts` / `commands/*.ts` / `surface.ts`）。

### 2.1 全局选项（surface 命令 `exec`/`tui`/`app-server` 接受）

| Flag | 取值/语义 | 状态 |
| --- | --- | --- |
| `-h, --help` | 显示帮助（无参数时等同） | 已稳定 |
| `-v, --version` | 显示包版本 | 已稳定 |
| `--provider <scripted\|openai>` | **端点/传输选择**（scripted 或真实 openai 端点），非 provider 名选择（`resolver.ts:107-115`） | 冻结前需决策（见 2.4-1） |
| `--model <name>` | 显式模型 ID | 已稳定 |
| `--allow-model-network` | 本次调用授权模型数据出站/计费；不可由配置/项目 trust 替代 | 已稳定 |
| `-c, --config <key=value>` | 覆盖一个 config.toml dotted key（可重复；TOML 值，否则当字符串） | 已稳定（见 2.4-2 语义区分） |
| `--sandbox <read-only\|workspace-write\|danger-full-access>` | Codex 词表别名 → 内部 `permissionProfile` | 已稳定（见 2.4-3 词表映射） |
| `--ask-for-approval <untrusted\|on-request\|on-failure>` | Codex 词表别名 → 内部 `approvalMode` | 已稳定（见 2.4-3） |
| `--profile <name>` | 选择 `[profiles.<name>]`，等同 `-c profile=<name>` | 已稳定 |
| `--temperature <n>` | 覆盖采样温度（非负数字） | 已稳定 |
| `--max-output-tokens <n>` | 覆盖输出 token 上限 | 已稳定 |
| `--retry-attempts <n>` | 覆盖重试预算 | 已稳定 |
| `--context-window-tokens <n>` | 覆盖上下文窗口预算 | 已稳定 |
| `--image <path>` | 附加 PNG/JPEG/WebP（可重复；仅 OpenAI） | 已稳定 |
| `--allow-apply-patch` | 注册 `apply_patch`（隐含 workspace-write，与不同 `--sandbox` 冲突） | 已稳定 |
| `--dangerously-bypass-approvals` | 自动批准所有工具；别名 `--dangerously-bypass-approvals-and-sandbox`；仅 invocation、不持久化 | 已稳定 |
| `--allow-node-exec` | 注册 `node_exec`（隐含 dangerous-host-access，需 per-call 审批） | 已稳定 |
| `--accept-process-crash-durability` | 接受进程崩溃 durability 档 | 已稳定 |
| `--accept-metadata-loss` | 接受 patch 可能改变 ACL/xattr/timestamps | 已稳定 |
| `--allow-mcp-network` | 允许 HTTP(S) MCP server（可持久化到用户配置） | 已稳定 |
| `--mcp-config <path>` | 显式 MCP 文档路径（覆盖用户配置的 mcp.servers） | 已稳定 |

### 2.2 exec 专属

| Flag | 语义 | 状态 |
| --- | --- | --- |
| `--jsonl` | 流式输出稳定候选 `jsonl/v1` 行，最后一行是 `result` | 已稳定 |
| `--fake <prompt>` | 离线 fake exec 预览（不读用户配置的 OpenAI 选择） | 已稳定 |
| `--workspace <path>` | 工作区根 | 已稳定 |
| `--cwd <path>` | 工作目录 | 已稳定 |
| `--state-dir <path>` | 状态目录 | 已稳定 |
| `--scripted-tool-call <json>` | 仅 `apply_patch`（需 `--allow-apply-patch`；不能与 `--image` 组合） | 已稳定 |

### 2.3 其它命令专属

| 命令 | Flag | 状态 |
| --- | --- | --- |
| `tui` / `app-server` | `--workspace` `--cwd` `--state-dir` `--thread <id>` | 已稳定 |
| `doctor` | `--state-dir` `--workspace` `--bundle <path>` `--mcp-config` `--human` `--json` | 已稳定 |
| `config read` | `--workspace` `--state-dir` `--provider` `--model` `--temperature` `--max-output-tokens` `--retry-attempts` `--context-window-tokens` | 已稳定 |
| `config trust` | `--workspace` `--hash <sha256>` | 已稳定 |
| `config revoke` | `--workspace` | 已稳定 |
| `thread list/search` | `--state-dir` `--limit <n>` | 已稳定 |
| `thread delete` | `--yes` | 已稳定 |
| `thread export` | `--out <path>` `--include-artifacts` | 已稳定 |
| `gc` | `--dry-run` `--state-dir` | 已稳定 |
| `mcp status/login/logout` | `--config <path>`（MCP 文档路径） | 已稳定 |
| `mcp add` | `<name> <url>` 或 `<name> --command <cmd> [args...]` | 已稳定 |
| `mcp login` | `--allow-mcp-network` `--open` `--no-open` `--callback-port <n>` | 已稳定 |
| `auth status` | `--json` | 已稳定 |

### 2.4 CLI flags 漂移点与决策

1. **`--provider` 取值空间（冻结前需决策）**：`parseConfigurationArgs` 硬编码只接受 `scripted` / `openai`（`configuration.ts:165`），而配置层已支持 `providers` 声明任意 provider 名（README「多 Provider 配置」）。`--provider` 的语义是「如何到达模型」（scripted 或真实端点）而非「选哪个 provider」，`resolver.ts:107-115` 已明确 `--provider openai` 不得重命名已选 `deepseek` 的选择。**决策点**：冻结文档是否要把「`--provider` 仅作端点切换、多 provider 通过 `--model`/配置 `model.provider` 选择」作为正式契约写明，并确认 `--provider` 是否永远不扩展取值。

2. **三种 `--config` 语义（已稳定，需文档化区分）**：`-c/--config key=value`（config.toml key 覆盖）、`--mcp-config <path>`（MCP 文档）、`mcp status/login/logout --config <path>`（MCP 文档，`command-table.ts:177` 用 `ownFlags` 豁免配置覆盖解析）。三者同名不同义，冻结文档需保留本节区分，避免消费者混淆。

3. **两套 policy 词表（已稳定，需文档化映射）**：对外 flag 用 Codex 词表，内部用 nexora 词表，由 `mapPolicyAliases`（`schema.ts:1080-1108`）折叠：
   - `--sandbox`：`read-only`→`untrusted`、`workspace-write`→`workspace-write`、`danger-full-access`→`dangerous-host-access`
   - `--ask-for-approval`：`on-request`→`always`、`on-failure`→`on-risk`、`untrusted`→`always`；`never` 与 `granular` 报 `CONFIG_UNSUPPORTED_KEY`

   这不是漂移（有意的 Codex 兼容层），但冻结清单必须同时列出两套词表，避免把内部 `dangerous-host-access` 误当 CLI 取值。

4. **`--allow-apply-patch` 帮助文本措辞**：帮助文本写「requires --accept-process-crash-durability」，但该门槛仅对 OpenAI 写工具路径生效（`configuration.ts:95` `openai_write_tools_require_durability_acceptance`）；scripted readonly 预览注册 `apply_patch` 只需 `--allow-apply-patch`，durability 在执行时经 `createWriteToolGate` 门禁。语义一致（执行都需 durability 接受），措辞略宽——**冻结前需决策**是否把帮助文本精确化。

---

## 3. exit codes 全集

来源：README「退出码（候选，1.0 前可能调整）」+ `help.ts` `closingSections`（两处同表）+ 各命令返回码。

| 退出码 | 含义 | 状态 |
| --- | --- | --- |
| `0` | 成功 | 已稳定 |
| `1` | 运行时失败：工具、projection 或存储错误 | 已稳定 |
| `2` | 用法或参数校验失败 | 已稳定 |
| `130` | 被 Ctrl+C 中断 | 已稳定 |

### 3.1 exit codes 盘点要点

- 全 CLI 统一为这四个码：入口 `runCliInner` 的未知参数/参数超限/未配置返回 `2`；`prepareCommand` 失败返回 `2`；各命令的解析错误返回 `2`；运行时/存储失败返回 `1`；中断由 `CliInterruptCoordinator` 统一映射 `130`（`exec.ts:306-308`、`tui/index.ts:70`、`app-server.ts:54`、`mcp-login.ts:230` 等）。
- `130` 的进程级测试用可控信号源验证（`test/cli-interrupt.test.ts`），`0/1/2` 有进程级测试（`test/cli-process.test.ts`）。
- projection worker 子进程自身失败用 `process.exitCode = 1`（`sqlite-projection-worker.ts:49`），与主 CLI 码表一致，不新增对外码。

### 3.2 exit codes 漂移点与决策

- **「候选」标注移除（冻结前需决策）**：README 与 `--help` 输出仍写「退出码（候选，1.0 前可能调整）」。冻结条件要求「exit codes stable」，需要团队拍板：确认 `0/1/2/130` 为最终码表后，把「候选」字样从 README 与 `help.ts` 两处移除。**当前实现无任何行为漂移，仅文档/帮助文案待最终确认。**

---

## 4. Golden fixture 覆盖缺口清单

盘点现有 golden fixture 测试对三类兼容面的覆盖，列出缺口与建议顺序。本任务只补齐最关键的 JSONL 事件，其余列清即可。

### 4.1 现有 golden fixture 覆盖

| 兼容面 | 现有测试 | 覆盖内容 |
| --- | --- | --- |
| JSONL v1 byte 级 | `test/protocol/jsonl-v1.test.ts`「matches the golden stream fixture byte for byte」→ `test/fixtures/jsonl-v1-stream.jsonl` | `turn(queued,completed)`、`model_item(user_message)`、`tool_call(read_file)`、`tool_output(ok)`、`agent_item(agent_message)`、`result(completed)` |
| JSONL v1 schema 级 | `test/protocol/schema/jsonl-v1.test.ts` | 7 种事件各一例通过 schema 校验 + 拒绝多余字段/未知枚举/缺失字段/坏 seq |
| JSONL v1 单点 inline | `test/protocol/jsonl-v1.test.ts`「encodes a backpressure fault and a failed result」 | `fault` 与 `result(interrupted)` 的 inline 字符串断言（非独立 fixture 文件） |
| projection schema | `test/adapters/persistence/projection-schema-golden.test.ts` → `test/fixtures/projection-schema-v1.json` | SQLite projection 表结构（非 JSONL） |
| exit codes（进程级） | `test/cli-process.test.ts` | `0`（help/version）、`2`（unknown）、`1`（failed exec），以及 help 文本中的退出码表 |
| exit codes 130 | `test/cli-interrupt.test.ts` | 可控信号源触发 `130`（exec/tui/app-server preflight、mock signals） |
| CLI help 文本 | `test/cli-process.test.ts` / `test/run-cli.test.ts` | 只做「包含」断言（`stringContaining`），无完整 help 文本 golden |

### 4.2 缺口清单与建议顺序

| # | 缺口 | 影响 | 建议顺序 |
| --- | --- | --- | --- |
| 1 | JSONL v1 **byte 级** golden 只覆盖 6 种事件的「happy path」，缺 `fault` 的独立 byte fixture，以及各枚举的非常规值（`tool_output` 的 `error/denied/cancelled/uncertain/unknown_tool`、`turn` 的 `failed/interrupted/recoverable`、`result` 的 `interrupted/failed/unknown`、带 `stepId` 的 `model_item`、`agent_item` 的 `user_message/reasoning_summary`） | 冻结「JSONL v1 stable」需要每种事件及其关键枚举有 byte 级锁定，防止 key 顺序/枚举值漂移 | **P0（本次补齐）** |
| 2 | CLI `--help` 完整输出无 golden fixture（现有测试只 `stringContaining` 部分行） | `help.ts` 是 CLI flags 的唯一对外清单，改动 flags 时没有 byte 级锁防意外增删 | P1 |
| 3 | exit codes 无集中的 golden 清单测试（`0/1/2` 散在 `cli-process.test.ts`，`130` 散在 `cli-interrupt.test.ts`，无单一表驱动用例把 4 个码 + 含义 + 触发路径集中锁定） | 「exit codes stable」需要一处权威断言，避免某命令悄悄引入第 5 个码 | P1 |
| 4 | `protocol schema jsonl` 的打印输出（`protocol.ts`）无 golden fixture | `nexora protocol schema` 是 schema 的机器可读出口，字节输出应锁定 | P2 |
| 5 | 命令专属 flags（thread/gc/doctor/mcp 的 `--limit/--yes/--out/--dry-run/--human/--json/--no-open/--callback-port` 等）无逐项 golden | 这些 flags 已有行为测试（`run-cli.test.ts` / 各命令测试），但无集中清单锁定「help 声明的 flag 集合 == 解析器接受的集合」 | P2 |

---

## 5. 结论与待办汇总

### 已稳定（无需改动）

- JSONL v1 的 7 种事件、全部字段与枚举值（§1）。
- CLI flags 绝大多数项（§2.1–2.3 中标「已稳定」者）。
- exit codes 四个码的实现语义（§3.1，仅文案待拍板）。

### 冻结前需决策

1. `--provider` 取值空间与「端点选择」语义是否正式契约化（§2.4-1）。
2. 是否把 `--allow-apply-patch` 帮助文本精确化（§2.4-4）。
3. 是否移除 README/`--help` 中的「退出码候选」字样（§3.2）。

### 冻结前需修复

- 无（当前实现无行为漂移；上述均为决策项，不涉及运行时改动）。

### 本次任务已补齐的 golden fixture

- 新增 `test/fixtures/jsonl-v1-stream-full.jsonl` + `test/protocol/jsonl-v1.test.ts` 的「matches the full-surface golden stream fixture byte for byte」用例，把缺口 #1 的 7 种事件（含 `fault`、带 `stepId` 的 `model_item`、`tool_output(error)`、`turn(failed)`、`result(failed)`）纳入 byte 级锁定。其余缺口（#2–#5）按建议顺序留待后续。
