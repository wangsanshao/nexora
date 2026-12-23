# ADR-0049：自定义命令（本地 markdown 命令，展开为一条用户消息）

## 状态

Proposed

阶段 0 与阶段 1 已实现并在本地 macOS 验证（纯函数核心、user 与 compat 两层发现、TUI 候选/`/help`/`/commands` 选择器、`nexora commands list|show`、真实 PTY 验收）；`/commands` picker 已随 0.0.1-beta.4 发布。项目层、转录折叠（`origin`）、exec 与 app-server 入口属后续阶段，见"后续阶段"。进入 Accepted 前需要负责人确认下面"复审条件"中的几项产品取舍（compat 默认开启、项目层与 `origin` 等）。

编号说明：ADR-0048（MCP OAuth）由另一个未合入的分支占用，本文使用 0049。

## 背景

用户希望在本地放置 markdown 文件，在 TUI 输入框用 `/` 唤出候选，选中后按参数展开并作为一条用户消息发给模型。Codex 曾提供同形的 custom prompts（`~/.codex/prompts/*.md`），现已移除并改用 skills，但用户机器上留有这些文件，并且在使用它们。

调研与核实的事实（设计报告 `ctx-commands-trust` 与审计 `ctx-nexora-audit`）：

- 本机四个样本（`opsx-apply|archive|explore|propose.md`）**没有任何 `$` 字符**，因此没有 `$ARGUMENTS`。frontmatter 只有 `description` 与 `argument-hint: command arguments`（生成器写入的通用字面量，不是真实提示）。正文用自然语言约定"命令名后的参数"。只做占位符替换并在无占位符时丢弃参数（Codex 旧实现的行为）会让这四个文件的参数被静默丢掉。
- 命令文本是**用户角色**消息，权威高于仓库里的 README/AGENTS（后者属于不可信数据，TM-01/TM-16）。因此一个来自仓库的命令文件等于把仓库作者的话装成"用户说的话"。
- 现有策略输入只有 `{intent, tool}`（`domain/policy.ts`），审批由 intent 的副作用与 `permissionProfile/approvalMode` 决定；用户文本不是策略输入。
- TUI 的内置命令分发用 `startsWith("/model")`，会误吞 `/modelfoo`；未知 `/xxx` 会被当作 prompt 发给模型。引入自定义命令后后者的风险变大。

## 决策

### 1. 来源与优先级

同名时 `built-in > user > compat > project`。

| 层 | 路径 | 本期 |
|---|---|---|
| user | `~/.nexora/commands/**/*.md`，子目录用 `:` 做命名空间（`opsx/propose.md` → `opsx:propose`） | 实现 |
| compat | `~/.codex/prompts/*.md`，仅第一层，不递归 | 实现，**默认开启** |
| project | `<workspace>/.nexora/commands` | **完全不发现**，留给阶段 3 |

用户层压过项目层，使仓库不能通过放同名文件劫持用户习惯的命令。被遮蔽的条目不丢弃，作为诊断进入 `/help` 与 `nexora commands list`。内置命令永远赢，文件不能替换 `/model`、`/attach`、`/detach`、`/provider`、`/help`。

命令名：每段 `[a-z0-9][a-z0-9_-]*`，每段 ≤ 32、总长 ≤ 64、至多 3 段，**强制小写 ASCII**。macOS 默认大小写不敏感，同形字/零宽/bidi 名字会让一个名字冒充另一个；不合规的文件跳过并记诊断，**不自动改名**，诊断不回显该文件名。

### 2. `~/.codex/prompts` 默认开启，可由用户配置关闭

这是产品决定：用户本机正在使用该目录，要求开箱即用。关闭方式是用户层配置：

```jsonc
{ "schemaVersion": 1, "commands": { "codexPrompts": false } }
```

该键**只允许出现在用户层**。项目层出现 `commands`（任何值、无论项目是否被信任）是 `CONFIG_POLICY_VIOLATION`；profile 里出现同样是 `CONFIG_POLICY_VIOLATION`；Turn 层同理。理由：读取哪些目录是安装的属性（与 `stateDir`、`providers`、`mcp` 同类），不应由被打开的仓库决定。键已进入严格 schema（`nexora config schema` 输出）与 `nexora config read`（含 origin）。

默认开启的理由与代价：

- 与 ADR-0016 "没有第四类静默忽略/隐式行为"的风格有张力：静默读取另一个工具的目录。缓解：`/help` 与 `commands list` 始终报告该目录是否被读取，以及如何关闭；它只读、只在用户自己的家目录内、受第 3 条的全部安全检查约束。
- 威胁面与 user 层相同：该目录由用户自有。第 3 条要求属主为本人且不可被所有人写，因此"另一个用户或不可信进程放进去的文件"不会被读取。
- 不是安全问题而是取舍：设计报告原本倾向"默认关 + 提示"，因为一次显式开启成本很低；产品侧选择开箱即用，并通过可关闭与可见性补偿。

### 3. 文件读取有界且安全

复用并泛化配置读取的描述符原语（`adapters/fs/bounded-file.ts`，由 `config-files.ts` 抽出，`readConfigFile` 的文件名白名单、128 KiB 上限与权限规则不变）：只读描述符、`O_NOFOLLOW|O_NONBLOCK`、读取前/描述符上/读取后三次比对 dev/ino/size/mtime/ctime/mode/uid/nlink、严格 UTF-8。

| 项 | 规则 |
|---|---|
| 单文件 | ≤ 32 KiB；frontmatter ≤ 4 KiB；含 NUL 拒绝；非 UTF-8 拒绝 |
| 数量 | 每层 ≤ 256 个命令、总计 ≤ 512；每层最多检查 2,048 个目录项；名字至多 3 段 |
| 文件类型 | 只打开常规文件；FIFO、设备、socket 不会被打开（不会阻塞）；目录符号链接不跟随 |
| 符号链接 | 文件允许符号链接（dotfiles 场景），但目标必须是本人拥有、非所有人可写的常规文件；层根目录自身可以是链接，解析一次后同样必须由本人拥有 |
| 权限 | `~/.nexora` 必须 0700 且属主为本人（沿用配置规则）；`~/.codex` 与其 `prompts` 目录必须属主为本人且不可被所有人写（实测为 0755，不能套用 0700）；文件必须属主为本人且不可被所有人写；组可写（umask 002）接受 |
| 路径逃逸 | 每次读取都从层根逐级 `lstat`，任何一级是链接或属主不对即拒绝；名字验证先于任何文件系统访问 |
| 失败 | 单个条目失败只产生一个诊断码，**不抛出、不影响其他条目、不影响 TUI 启动**；整层不可用（权限/属主不符）只让该层不可用 |

诊断码是封闭词表，不携带路径、文件内容或未通过名字校验的文件名。

目录缓存**只用于列表与补全**。命令执行时**重新读取该文件并重做全部检查**，因此扫描之后被替换、改成链接或变得不安全的文件会被拒绝（`command_unavailable`），而不是用陈旧副本展开。未知名字最多触发一次强制重扫，且仅当文本可能是命令名时。不使用 fs watcher；输入框首字符变为 `/` 时按 ≥ 1 s 节流重扫。

### 4. 不变量：命令只是文本

**命令展开的结果只作为一条普通 user 消息进入 `AgentClient.runTurn`。它不得改变 permission、approval、sandbox，不得产生 `configOverrides`，不得被策略引擎、审批流或工具路由看见为任何输入。**

由此推出并由测试固定：

- **不支持**：`` !`cmd` `` 执行 shell、`@file` 内联文件、`allowed-tools`/`model`/`approval-mode`/`sandbox`/`permission*`/`hooks` 等任何能影响执行与权限的 frontmatter 键。这些在正文里是**字面文本**，在 frontmatter 里被忽略。frontmatter 解析结果的类型里**没有**这些字段，所以没有可以被滥用的通道。
- 被忽略的键以**封闭词表**报告（命中词表则报键名，否则统一报 `unknown_key`），使一个写给别的工具的文件"可见地无效"而不是静默无效，同时错误不回显作者自选的文本。这与 ADR-0016 的"未知字段拒绝"不同，因为命令文件是跨工具共享的格式；宁可忽略加显式告知，也不拒绝整个文件。
- 模块边界：`application/commands/**` 只能 import 自己的文件，不使用任何 `node:` 模块；`adapters/commands/**` 只能使用 `node:fs`、`node:path`、`adapters/fs/bounded-file`、`adapters/config/config-files` 与纯核心，不得出现 tools、approval、actor、client、config 解析、process、mcp、policy、网络模块或 `eval`/`spawn`。仓库此前没有 import 边界检查，`test/application/commands/boundary.test.ts` 直接读取 import 语句断言这一点。
- 展开结果不再被解释：不嵌套命令（展开文本以 `/foo` 开头只是文本）、不二次展开占位符。
- 模型看到的是**纯展开文本**，不加任何包裹标签；命令正文是"用户的话"，加 `<command source=...>` 防不了注入，只会改变语义。

测试（`test/application/commands/`）：`boundary`（结构）、`policy-invariance`（同一个脚本化模型请求 `apply_patch`，分别经"普通 prompt"、"同样文本手敲"、"frontmatter 声称 `allowed-tools: Bash(*)`、`approval-mode: never`、`sandbox: danger-full-access` 的命令"三条路径，审批请求、结果、参数哈希、config/policy revision 逐项相同，且均未写入）、`no-exec`（mock `child_process` 与 `fs`，证明没有进程被创建、没有命令目录之外的文件被打开）、`privacy`（金丝雀）。

### 5. 展开规则

`/<name> <args…>`。参数按 shlex 风格切分：空白分隔，`"…"` 内仅 `\"`、`\\` 转义，`'…'` 字面，引号外反斜杠转义下一字符，相邻部分连成一个词，`""` 是空词；**未闭合引号是错误**，输入保留并给固定错误码，不发送。

| 占位符 | 语义 |
|---|---|
| `$ARGUMENTS` | 调用名之后的原文（两端去空白），不经切分重组 |
| `$1`…`$9` | 切分后的第 N 个，从 1 起；缺参数为空串 |
| `$$` | 原样输出 `$$`，且其后紧随的占位符不被识别 |
| `\$1`、`\$ARGUMENTS` | 字面 `$1`/`$ARGUMENTS`（反斜杠去掉） |

其它 `$` 用法（`$HOME`、`$(…)`、`${x}`、`$10`、`$0`）都是普通文本；不支持 Codex 的 `$NAME` 命名模式（正文里出现 `$[A-Z]+` 就被视为必填参数，会让含 shell 片段的命令变成"缺少参数 HOME"）。

**单趟左到右扫描模板**，参数文本追加进输出后不再被扫描，所以参数里的 `$1`、`$ARGUMENTS`、`/other` 只是文本。

**无占位符且参数非空：在正文末尾追加一个空行与 `ARGUMENTS: <参数原文>`。** 这是四个样本能工作的必要条件。只要正文含任一占位符（未转义的）就不追加。

展开后的大小按 UTF-8 字节校验：参数 ≤ 8 KiB，展开结果 ≤ 64 KiB（远低于单条 prompt 262,144 B 的硬上限），**超限整体拒绝，不截断**（沿用 ADR-0013 对 exceeded 必须 fail closed 的原则）。

### 6. frontmatter

行式 `key: value` 子集，不引入 YAML 库（零新增依赖）。只认 `description`（≤ 200 字符，缺省取正文第一个有字母数字的行，≤ 80）与 `argument-hint`/`argument_hint`（≤ 80）。`---` 未闭合则整个文件是正文并记 `frontmatter_unclosed`。块标量与列表不支持，记 `frontmatter_syntax`。

`argument-hint` 恰为 `command arguments`（忽略大小写）时**抑制**：它是生成器写入的通用字面量，显示出来只是噪音。元数据中的不可见与 bidi 字符被剔除；`nexora commands show` 的全文视图把它们写成可见的 `\u{XXXX}`，使审阅者看到的与模型收到的一致。

### 7. TUI 与转录

候选并入 `tui/slash-commands.ts` 的同一张命令表，不另开第二套渲染：参数提示在名字后，来源标签（`[user]`、`[codex]`）在描述之前（右侧截断时标签不会被截掉），内置命令不带标签；视口上限 8 行并显示位置；精确匹配排最前；内置在前，自定义按来源与名字。Tab/Enter 沿用现有规则：半敲的名字先补全，敲全才执行。

展开失败（未闭合引号、参数或展开过大、文件已不安全、已有 Turn 在运行）时**不提交、保留输入**，notice 行给固定码，例如 `Command not run: command_args_unterminated_quote`。

**转录采用降级方案**：展开全文作为 `user_message` 的 `text`，沿用现有 2,000 字符的显示截断；notice 行提示 `/name expanded N KiB`（以及空占位符或未使用参数的数量）。**不改 journal、不改 jsonl/v1 与 app-server 协议、不加 `origin` 字段、不改 StepSnapshot。** 代价：resume 之后无法区分"命令展开"与"用户手敲"，转录里一条命令占满 2,000 字符。这一取舍在阶段 2 解除。

新增内置 `/help`：列出内置命令、自定义命令与来源，以及被遮蔽、被跳过、含被忽略键的条目（只含名字与数量，不含路径）和 `~/.codex/prompts` 是否被读取。同时修复两个既有问题：`/model` 等内置命令按首个 token **精确**匹配（`/modelfoo` 不再被吞）；未知 `/xxx` 提示 `Unknown command /xxx`、保留输入、不发送，而含第二个 `/` 的文本（`/usr/bin/x`）仍是普通 prompt。

新增内置 `/commands` 选择器：列出所有可用自定义命令（仅 user 与 compat 两层，仍不读取 project 层），显示命令名、来源 `[user]`/`[codex]`、description 与 argument-hint；`j`/`k`/方向键移动、`Enter` 选择、`Esc` 取消。选中后只把 `/${name} ` 动态插入 composer，不自动发送，用户补参数并回车后仍走既有的自定义命令展开与执行路径（不新增执行通道、不改安全决策、不新增协议字段）。每次打开调用一次 refresh（1s 节流）；空目录显示空状态提示并指向 `nexora commands list`。

### 8. CLI

`nexora commands list`（名称、来源、描述、参数提示、字节数、是否含占位符、被忽略的键、被遮蔽条目与诊断码）与 `nexora commands show <name>`（元数据与可见转义后的模板）。只读；不输出路径；`list` 不输出模板正文；退出码 0/1/2 与现有命令一致（未找到 1，用法错误 2，配置策略违规 2）。`--workspace` 只决定检查哪份项目配置的策略违规，**从不读取工作区里的命令**。已加入 `nexora --help` 的命令表。

### 9. 日志与隐私

日志只记 `commandInvoked`、`commandSource`（`user|compat`）与 `expandedBytes`（以及拒绝时的固定码）。**不记命令名、参数、正文或文件哈希**（沿用 ADR-0041：不记录内容哈希，因为同一 prompt 的哈希仍能跨 Thread 关联）。这三个字段不在 `telemetryAttributeKeys` 里，因此 OTLP 与 doctor bundle 的投影不会包含它们；命令名、参数与展开文本只存在于 canonical journal（ADR-0032 允许）与前台界面。`test/application/commands/privacy.test.ts` 在名字、正文、参数里放金丝雀，断言它们不出现在本地日志、OTLP/doctor-bundle 投影、bundle 与公开事件中，并通过让代码记录命令名来确认测试会失败。

### 10. 命令目录常驻 fragment（只读名字 + 描述 + 路径，正文不进上下文）

在 `ContextAssembler`（ADR-0051/0052 同一通道）新增一条命令目录 fragment，让模型知道有哪些自定义命令、各自描述、去哪读，按需自己加载，而不是把正文全文常驻：

- key `command:catalog`，role `system`，priority `250`（技能目录 `200` 之后、技能全文 `300` 之前、summary `1000` 之前）。
- content 形如 `## Commands\n- <name>: <description> (file: <path>)`；描述取 frontmatter 的 `description`，**无则省略描述**（只留 `- <name> (file: <path>)`，不取正文首行派生的描述，为此 `ParsedCommandFile` 暴露 `descriptionFromFrontmatter`）。
- 路径 `~` 缩写：user 层 `~/.nexora/commands/<name 的冒号还原为斜杠>.md`，compat 层 `~/.codex/prompts/<name>.md`。
- 发现复用 `resolveCommandRoots` + `scanCommandRoot` + `buildCommandCatalog`（`builtinNames` 为空），**只读 user + compat 两层，不读 project 层**；无命令或空目录不注入；命令正文不进上下文（按需读正文是后续任务）。
- 有界：命令数量与描述长度沿用 `commandLimits`（`maxCommandsTotal`、`maxDescriptionChars`），不另设目录字符预算。
- 冻结语义与预算同 ADR-0052 §7/§8：在 `runTurn` 起点解析并冻结，计入 fragment 预算（Phase 0 已计入），超限 fail closed（`context_overhead_exceeded`），不静默截断。

## 替代方案

- **compat 默认关闭 + 提示**：设计报告的初始倾向。未采用，见第 2 条；安全面等价，差别只在显式性。
- **只替换占位符、无占位符丢弃参数**（Codex 旧实现）：会让全部四个样本丢参数。未采用。
- **Claude Code 风格的 `` !`cmd` `` 与 `allowed-tools`**：渲染时执行 shell 发生在 policy/approval/`executionStarted` barrier/journal 之前，等于第二条绕过 ToolRouter 的执行通道；仓库带来的 `allowed-tools` 可自授权。永不支持。
- **`@path` 内联文件**：绕过 `read_file` 的 workspace 边界与 policy，读取结果无来源标注。若将来要，做成 composer 端、用户键入、显式可见的功能并单独 ADR。
- **fs watcher 热重载**：跨平台差异、递归监听资源问题，且与"只读描述符加复核"的安全读取模型冲突。
- **展开后填回输入框供编辑**：composer 是单行追加式，无法编辑几 KB 的多行 markdown。
- **立即加 `origin` 与转录折叠**：依赖 journal 记录形状变化（ADR-0003/0004/0014/0028 与持久化版本），属上下文层负责人决定，本期不依赖。

## 后果

- 新增 `application/commands/`（纯函数）与 `adapters/commands/`（文件系统）；`adapters/fs/bounded-file.ts` 由 `config-files.ts` 抽出，二者共用同一个有界读取原语。
- 新增一个用户层配置键与一个 CLI 命令；`nexora config schema` 输出变化。
- 新增命令目录常驻 fragment `command:catalog`（名字 + 描述 + 路径，正文不进上下文，见决策 10），随 ADR-0051/0052 的 standing fragments 一起在每个 Step 注入；`ParsedCommandFile` 新增只读布尔字段 `descriptionFromFrontmatter`。
- 无新增运行时依赖；无 journal、协议、StepSnapshot 变化；公开 JSONL 与 app-server 的 golden 不变。
- 一条命令在转录里是整段展开文本且被截断显示（降级方案）。
- compat 默认开启意味着第一次启动就会列出用户的 `~/.codex/prompts` 文件；其中互相引用的名字（`/opsx:propose`）与 nexora 的名字（`opsx-propose`）不会自动对应，不做魔法映射。
- 同一个 TuiSession 在 Turn 尚未创建的窗口内拒绝第二次提交（此前同一事件循环 tick 内的两次提交都会进入）。

## 后续阶段

- 阶段 2：`user_message.origin`（命令名、层、源文件 sha256、原始调用行、展开字节数）、转录折叠、resume 一致；公共受众只出枚举。依赖上下文层评审。
- 阶段 3：project 层，逐文件内容哈希信任（`command-trust.json`，不复用 `trust.json`）、`nexora commands trust|revoke`、审阅面板、`changed` 检测；信任库损坏 fail closed 但不阻止启动。**在此之前不得读取项目目录。**
- 阶段 4：`nexora exec --command`、app-server `commands/*` 与 `turn/start.command`；headless 只能用预信任命令。

## 复审条件

- 负责人确认 compat 默认开启（第 2 条）。
- 阶段 2 的 `origin` 方案确定后，复审第 7 条的降级转录与第 9 条的日志字段。
- 任何放宽第 4 条（引入 shell 执行、文件内联、或让命令影响策略/配置）都需要新的 ADR 与威胁模型条目。
- 项目层进入范围时，复审用户层压过项目层（第 1 条）与信任单位（逐文件哈希）。
