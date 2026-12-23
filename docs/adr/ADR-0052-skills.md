# ADR-0052：Skills 作为受限上下文（Phase 1：目录常驻 + 显式 `$name` 全文注入）

## 状态

Proposed

Phase 1 已实现并有定向测试覆盖（`~/.nexora/skills/<name>/SKILL.md` 目录常驻 + `$name` 显式注入、预算 fail closed、`AgentClient` 冻结）；保留 Proposed，待负责人确认后升 Accepted；项目层技能与隐式读文件仍留后续。

## 背景

`StepSnapshot.context.fragments` 已是一等公民（ADR-0007/0013/0050），Phase 1 已通过 `ContextAssembler` 把用户层规则文件 `~/.nexora/AGENTS.md` 作为 Turn 级预解析并冻结的常驻 fragment 注入（ADR-0051）。本任务在同一个通道上接入**技能（Skills）**：一个技能是一份存放在用户目录里的 `SKILL.md`（含 frontmatter 的正文），它不像规则那样全文常驻，而是"目录常驻 + 正文按需注入"。

Codex 源码调研（`ctx-codex-study` §2）给出关键事实：

- `SKILL.md` 有 frontmatter，字段 `name`（可缺省，≤64 字符，清洗为单行）、`description`（必填，≤1024 字符）、未知字段忽略；无 frontmatter 或缺 description 视为 `MissingFrontmatter`/`MissingField`。
- **目录默认常驻**：模型每个窗口开头看到一个 `## Skills` 目录片段，每行 `- name: description (file: path)`（`path` 为 `~` 缩写的家目录路径 `~/.nexora/skills/<name>/SKILL.md`，供模型按需定位读取）；目录预算默认 = 上下文窗口 2%，窗口未知时 **8000 字符**；超限先保证每条的"名字 + 路径行"（牺牲描述），仍超则整条省略并 warning。
- **正文显式按需注入**：用户消息里出现 `$name` 或 `[$name](path)` 链接时，被提及技能的 `SKILL.md` 正文以 `<skill>…</skill>` 包裹成片段注入；单技能正文上限 **8000 字节**（UTF-8 边界截断 + warning）；提及解析排除常见环境变量名（`is_common_env_var`）。
- 隐式调用（模型按目录描述自己决定读哪个技能文件）依赖文件读取工具，属后续阶段。

审计（`ctx-nexora-audit`）的方案 C 结论：技能只注入有界内容，不自动执行代码（ADR-0023 方向）；项目层技能与项目规则一样是跨信任边界的外部文本，必须与项目 trust（ADR-0016）绑定后再做。

## 决策

### 1. 一期只做用户层；目录常驻 + 显式全文两段注入

- 发现目录：`<home>/.nexora/skills/<name>/SKILL.md`，用 `homeDirectory` 解析（`configurationHome`），不硬编码；`AgentClient` 只在 `homeDirectory` 显式提供时才读取（测试默认不碰真实 home）。
- **目录 fragment**：所有**已启用**技能合成一条 fragment，key `skill:catalog`，role `system`，priority `200`（介于规则 `100` 与 summary `1000` 之间），content 形如 `## Skills\n- <name>: <description> (file: <path>)`，`<path>` 为 `~` 缩写的家目录路径 `~/.nexora/skills/<name>/SKILL.md`（由 `homeDirectory + name` 派生，不改磁盘发现）；`enabled: false` 的技能不进入（见决策 2a）。
- **显式全文 fragment**：本 Turn 用户消息里出现 `$<name>`（或 `[$name](path)` 链接）且 `<name>` 匹配已发现**且已启用**技能时，把该技能正文以 `<skill>\n<body>\n</skill>` 包裹注入，key `skill:<name>`，role `system`，priority `300`（目录之后、summary 之前）；多个被提及技能各一条。
- **项目层技能本期完全不读取**，理由与 ADR-0051 §2 项目层规则相同：需要项目 trust 绑定，默认注入构成提示注入面。留待后续与 trust 一起实现。

### 2. SKILL.md frontmatter 解析（手写子集，无 YAML 依赖）

- 前置块：首行 `---`、结尾 `---`，缺一不可（`missing_frontmatter`）；逐行 `key: value`（按首个冒号切分，值两端成对引号剥掉），key 转小写、`_` 归一为 `-`，空行与 `#` 注释跳过，块标量/列表的续行静默跳过。
- 字段：`name`（可缺省→用目录名清洗，**≤64 字符**，超限 `name_too_long`）、`description`（**必填**，缺省/空 `missing_description`，**≤1024 字符**，超限截断加 `…`，复用 `sanitizeDisplayText`）、`enabled`（**可缺省，默认 `true`**；只接受字面量 `true`/`false`，引号剥离后仍只认这两个字面量）。**未知字段忽略**（不映射到配置/策略）。
- 结构性非法行（顶层无冒号）→ `invalid_frontmatter`；`NUL` → `invalid_frontmatter`。
- **解析失败或缺 description 时跳过该技能并记录（`context.skill.skipped`，只含 reason），绝不使 Turn 失败**。

#### 2a. `enabled` 开关语义

`enabled` 是一个显式的"关"开关，与规则层（ADR-0051）的 `enabled` 语义对齐，但语义是**合法的技能被关闭**，不是解析失败：

- `enabled: false` 的技能**不进入目录**（`buildSkillCatalog` 在裁剪之前就排除它，不计入 `truncatedDescriptions`/`omittedSkills`）、**不被 `$name`/`[$name](path)` 提及注入**（`detectSkillMentions` 不把它纳入名字映射），并在解析时记录一条 warn（`context.skill.disabled`，只含 `name` 与 `reason`，不记路径/正文）。
- `enabled` 缺省为 `true`：现有无 `enabled` 字段的技能行为完全不变，默认开启。
- `enabled` 为非法值（非 `true`/`false`）→ **`invalid_frontmatter`**，与其他结构性非法 frontmatter 一致（跳过该技能并记 `context.skill.skipped`，只含 reason）。选择"非法值按无效 frontmatter 跳过"而非"按默认 true 兜底"，是为了让错误配置**可观测地 fail closed**，而不是静默当作开启。

### 3. 目录扫描有界（复用/泛化 bounded-file.ts 与 user-rule-file.ts）

- 技能数量上限 `maximumSkills = 256`（对齐命令 `maxCommandsPerLayer`，超出 `skill_limit_reached`）；目录条目扫描上限 `maximumScannedSkillEntries = 2048`（对齐命令 `maxScannedEntriesPerLayer`，超出 `scan_limit_reached`）。
- 每文件大小上限 `maximumSkillFileBytes = 32 KiB`（对齐规则/命令文件上限，`too_large` 整条跳过，不截断）。
- **只读 `SKILL.md` 一个文件**；技能目录里其他文件不读。
- `skills` 根与每个技能目录必须是真实、当前用户所有、非 world-writable 的目录；**符号链接在目录层与 `SKILL.md` 文件层都不跟随**（`symlink_directory`/`not_regular_file`），与规则的"叶子链接跟随一次"不同——技能是"目录 + 文件"的复合身份，叶子链接会让一个目录别名到另一个技能的正文。
- 严格 UTF-8（`not_utf8`）；打开前后与读后 identity 复验（`O_NOFOLLOW` + 前后 fstat）。
- **无技能目录 / 无 `SKILL.md`：不注入任何技能 fragment；目录不可读不报错**（静默为空）。

### 4. 目录裁剪：先名字、再描述、仍超整条省略

目录内容有上限 `maximumSkillCatalogChars = 8000` 字符（对齐 Codex 未知窗口默认）。每行含 `~` 缩写的路径，路径计入预算。超限时：

1. 完整行 `- <name>: <description> (file: <path>)`；
2. 放不下时牺牲描述，保留 `- <name> (file: <path>)`（名字 + 路径）；
3. 名字 + 路径行也放不下时整条省略。

裁剪是**可观测**的：`context.skill.catalog.trimmed` 记录 `truncatedDescriptions` 与 `omittedSkills`，不静默吞。若没有一条技能行能放下，则不注入目录 fragment（只剩标题是无意义噪声）。

### 5. 显式 `$name` 提及检测

在 `runTurn` 起点（`ContextAssembler` 解析之后、material 冻结之前）检测本 Turn 用户消息文本：

- **sigil 形式** `$<name>`：`$` 后跟 `[A-Za-z0-9][A-Za-z0-9._-]*` 词元，且词元精确匹配（区分大小写）已发现技能名。
- **链接形式** `[$name](path)`：方括号标签（可选 `$` 前缀）匹配技能名。
- **排除常见环境变量名**（`HOME`、`PATH`、`USER`、`SHELL` 等闭集白名单外，见 `skill.ts` 的 `commonEnvironmentVariableNames`）：sigil 命中环境变量名时不解析为技能；链接形式是显式引用，不做该排除。
- **排除 `enabled: false` 的技能**：被关闭的技能不进入名字映射，`$name` 与 `[$name](path)` 都不解析（见决策 2a）。
- 名字带空格/其他字符的技能只能用链接形式引用（sigil 是词元语法）。

### 6. 显式正文 8000 字节上限

单技能正文上限 `maximumSkillBodyBytes = 8000` 字节（对齐 Codex `MAX_SKILL_PROMPT_BYTES`），在 UTF-8 码点边界截断（不切碎多字节字符），截断记录 `context.skill.body.truncated`（含 name，name 已在目录中可见，非敏感路径/正文）。正文为 frontmatter 之后的 body，NFC 归一化后存储（与 `hashText` 一致）。

### 7. 冻结语义（复用 ADR-0051）

规则、目录、显式技能 fragment 都在 `AgentClient.runTurn` 起点一次性解析并冻结进 per-Turn 字段，同步的 `#material` 在每个 Step 只读这份冻结值。**同一 Turn 内规则/目录/显式技能 fragment 全部一致**：源文件中途变化不影响本 Turn，下一次 Turn 重新解析得到新的 `contentHash`。排序仍由 `orderContextFragments` 在捕获时完成（priority 升序、同 priority 按 key）。

### 8. 预算：计入 fragment，超限 fail closed

目录与显式全文都作为 fragment 计入（Phase 0 已把 fragment 计入 token 预算与 snapshot 上限）。固定开销超窗口时 `context_overhead_exceeded`（ADR-0050 §2），**不静默截断**。目录裁剪（决策 4）与正文截断（决策 6）是"来源自身的有界化"，发生在预算判定**之前**，与"预算超限 fail closed"不冲突。

## 替代方案

- **项目层技能同时实现**：需要先确定项目 trust 的绑定/重授权语义，默认启用构成跨信任边界注入面。推迟。
- **隐式调用（模型按描述自己读文件）**：依赖文件读取工具 + 观测（Codex `detect_implicit_skill_invocation` 仅做分析）。一期只做目录 + 显式全文；隐式读文件留后续。
- **目录超限时静默丢弃**：不可观测，模型会以为目录是完整列表。改为 name-first 裁剪 + 显式 warning。
- **正文超限时截断到字节任意位置**：可能切碎多字节字符产生非法 UTF-8。改为码点边界截断。
- **`$name` 不做环境变量排除**：`$HOME`/`$PATH` 等高频词元若恰好与技能名同名会误注入。改为闭集排除。
- **给 fragment 增字段（kind/source/trust）**：改 snapshot schema，旧二进制读新 journal fail closed，过早（审计方案 B vs C）。

## 后果

- 用户可在 `~/.nexora/skills/<name>/SKILL.md` 定义技能：目录常驻（模型每个 Step 都看到），正文在显式 `$name` 提及时按需注入。
- 每个 Step 复制目录 + 被提及技能正文，成本被目录 8000 字符、正文 8000 字节、技能数 256、快照总量 512 KiB 上限框定。
- 无新 journal 记录类型、无 jsonl/v1 或 app-server 协议变化、无 storage schema 变化、无新依赖、golden 三套零改动。
- 隐私：技能正文里的意外 secret 会像规则/摘要一样进入受保护的状态目录 journal（ADR-0032 允许保存恢复所需内容），但**不得**进入日志/遥测/公开协议——本实现只在 `context.skill.*` 记 reason/计数与 name，绝不记正文或路径。

## 验证

- `test/application/context/skill.test.ts`：frontmatter 解析（缺 description / 非法 YAML / 未知字段忽略 / 超长 name / 缺省 name 用目录名 / `enabled` 缺省 true、显式 true/false、非法值 `invalid_frontmatter`）；目录合成与裁剪（每行含 `~` 缩写的 `SKILL.md` 路径、超限先牺牲描述保名字 + 路径、整条省略、`enabled: false` 不进入目录且不计入裁剪）；`$name` 提及检测（sigil、链接、环境变量不误判、不存在的技能名、`enabled: false` 不解析）；8000 字节 UTF-8 边界截断。
- `test/adapters/context/skill-directory.test.ts`：目录扫描有界（数量 / 大小 / 符号链接 / 非 UTF-8 / 无目录 / 空目录）。
- `test/application/context/context-assembler.test.ts` 增补：目录/显式 fragment 的 key/role/priority/contentHash、无技能不注入。
- `test/application/client/agent-client-skills.test.ts`：冻结语义（多 Step 一致、源文件中途变化不影响）、fragment 顺序（规则 → 目录 → 显式技能 → summary → 对话）、预算 fail closed（超限不静默截断）、adapter 请求体 role=system、无技能/空目录不注入、fake provider 断言 `ModelRequest.snapshot.context.fragments`。
- `pnpm typecheck`、`pnpm vitest run` 全绿；`jsonl-v1-stream.jsonl`、`app-server-stream.ndjson`、`projection-schema-v1.json` 零 diff。

## 复审条件

- 需要项目层技能 / 隐式读文件 / 技能声明的 MCP 依赖时，回到本 ADR 扩展来源清单与 trust 绑定。
- fragment 体积需求超过"目录 8k 字符 + 单正文 8k 字节"时，评估 artifact 化与 fragment schema 扩展。
- 需要对外暴露"注入了哪些技能来源"时，评估 jsonl/v1 的 additive 事件（仅 key + contentHash + bytes，不发正文）。
