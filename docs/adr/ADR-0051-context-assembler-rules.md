# ADR-0051：ContextAssembler 与用户层常驻指令注入（Phase 1）

## 状态

Proposed

Phase 1 已实现并有定向测试覆盖（`~/.nexora/AGENTS.md` 与 `~/.nexora/rules/*.md`、Turn 级冻结、预算 fail closed、role=system 映射）；保留 Proposed，待负责人确认后升 Accepted；项目层规则仍留后续。

## 背景

`StepSnapshot.context.fragments` 已经是一等公民（ADR-0007、ADR-0013、ADR-0050），Phase 0 补齐了通道的五项底层能力（运行时上限、fragment/工具规格计入预算、priority 排序、adapter role 契约、material 同步接入点）。但 `CapturedContextFragment` 目前仍只有 compaction summary 一个写入者。

本任务要注入的常驻内容在用户层**分为两类、语义分开**：

1. **项目指令（project instructions）**——`~/.nexora/AGENTS.md` 单文件，描述"这个项目如何运作"；
2. **规则（rules）**——`~/.nexora/rules/*.md` 目录，每条 `.md` 文件是一条独立规则。

审计（`ctx-nexora-audit`）的方案 C 结论与 Codex 源码调研（`ctx-codex-study` §3 AGENTS.md）给出如下关键事实：

- Codex 的 AGENTS.md 按"用户 → 线程 → 项目"三层合并，项目层"项目根到 cwd 逐目录取一个文件"，单文件上限默认 `project_doc_max_bytes = 32768`（32 KiB），未信任项目不加载项目文档。
- Nexora 的 material source 是同步函数（`step-snapshot-capture.ts:40-42`），不能在每个 Step 里读文件；动态注入必须在 Turn 级**预解析并冻结**，否则同一 Turn 内多个 Step 可能读到不同内容（审计 G3）。
- 规则是常驻约束，压缩后不能静默失效；只能走 fragment 通道（不进 `planContextCompaction`，`priorFragments` 原样保留）。

## 决策

### 1. ContextAssembler：Turn 级预解析并冻结（G3）

`ContextAssembler`（`application/context/context-assembler.ts`）在 `AgentClient.runTurn` 的起点（`#ensureThread` 之前）解析规则目录与项目指令文件并生成 fragment 快照，把结果冻结进一个 per-Turn 内存字段；同步的 `#material` 在后续每个 Step 里只读这份冻结值并把它合并到 `context.fragments`。**同一 Turn 内多个 Step 看到的规则内容一定一致**：源文件在 Turn 中途变化不影响本次 Turn；下一次 Turn 重新解析得到新的 `contentHash`。

- `#material` 绝不读文件。排序（priority 升序、同 priority 按 key）仍由 `captureStepSnapshot` 的 `orderContextFragments` 在捕获时统一完成（ADR-0050 §3）。
- fragment 大小与工具规格已由 actor 的 context budget 计入，生产者只需给出 `{ key, role: "system", priority, content, contentHash }` 并遵守 `RUNTIME_STEP_SNAPSHOT_LIMITS`。
- 解析是同步的（规则读取用的是同步有界原语），但调用点位于 async 的 `runTurn` 起点，将来接入异步来源（技能目录、MCP）时可直接 `await`。

### 2. 两类用户层来源：项目指令与规则目录

用 `homeDirectory` 解析路径，不硬编码；`homeDirectory` 来源沿用现有 configuration 的用法——CLI 在 `surfaceOptions` / `exec` 处传 `configuration?.homeDirectory ?? homedir()`。`AgentClient` 只在 `homeDirectory` 显式提供时才读规则；不提供则不注入（测试默认不碰真实 home）。

两类来源都默认可信（用户自有，位于私有 `~/.nexora` 目录），无需 trust。文件必须为当前用户所有且非 world-writable；`.nexora` 目录本身是私有配置目录（0700）。

#### 2a. 项目指令：`<home>/.nexora/AGENTS.md`（单文件）

`AGENTS.md` 是"这个项目如何运作"的单一指令文件，语义上区别于规则目录里逐条拆分的规则。它保持一期已合入的行为不变：

| 字段 | 值 |
| --- | --- |
| key | `rule:user:AGENTS.md` |
| role | `system` |
| priority | `100`（固定，`< COMPACTION_SUMMARY_FRAGMENT_PRIORITY = 1000`，形成稳定、可被 prompt cache 命中的前缀） |
| content | 文件正文，NFC 归一化后存储（与 `hashText` 的 NFC 哈希一致） |
| contentHash | `hashText(content)`（沿用现有短哈希约定） |

#### 2b. 规则目录：`<home>/.nexora/rules/*.md`

每个 `.md` 文件是一条规则，各自一个 fragment，注入字段如下：

| 字段 | 值 |
| --- | --- |
| key | `rule:user:<name>`（`name` 为可选 frontmatter `name`，缺省为文件名保留 `.md` 后缀，见下） |
| role | `system` |
| priority | `90`（排在项目指令 `100` 之前） |
| content | 规则正文（有 frontmatter 时为其后的 body；无 frontmatter 时为整个文件），NFC 归一化后存储 |
| contentHash | `hashText(content)`（沿用现有短哈希约定） |

##### 2b-i. 可选 frontmatter

`rules/*.md` 支持可选 frontmatter（首行 `---`、结尾 `---`，行式 `key: value`），风格与 SKILL.md（ADR-0052）对齐，但字段语义不同。**无 frontmatter 时行为与一期完全一致**：整个文件是正文、文件名当 name、`enabled` 默认 true，现有纯正文 rules 不被破坏。

| 字段 | 必填 | 约束 | 语义 |
| --- | --- | --- | --- |
| `name` | 否 | ≤ 64 字符，单行清洗（去引号、首尾空白、折叠不可见字符） | 用于 fragment key `rule:user:<name>`（不含 `.md`）；缺省或清洗后为空时用文件名（保留 `.md`） |
| `description` | 否 | ≤ 1024 字符，仅元数据 | 本期不注入正文，仅解析为元数据保留 |
| `enabled` | 否 | 布尔（`true`/`false`，大小写不敏感），默认 `true` | `false` 时该规则整体跳过不注入，记录一条 warn（`disabled`，不含正文/路径） |

未知字段忽略。结构非法（首行 `---` 但无结尾 `---`、非 `key: value` 行、`enabled` 非布尔值）或 `name` 超 64 字符时，该规则整体跳过并记录（`invalid_frontmatter` / `name_too_long`），绝不使 Turn 失败。

##### 2b-ii. name 冲突防护

两条规则解析出相同最终 key，或 `name` 等于 `AGENTS.md`（与项目指令 key `rule:user:AGENTS.md` 冲突）时，跳过该规则并记录（`context.rule.name_conflict`，只含 name/reason，不含路径/正文），不使 Turn 失败。去重按最终 key，按文件名序先到者保留。

目录扫描是**有界且确定**的：

- **最多 `maximumUserRuleFiles = 8` 个文件**：按文件名排序（UTF-16 code-unit 序）后取前 8 个，其余忽略并记录 `too_many_files`，不使 Turn 失败。
- **按文件名排序**保证稳定顺序（排序用文件名而非 frontmatter `name`），结果不依赖 `readdir` 顺序；同 priority（90）下 fragment 最终顺序由 `orderContextFragments` 的 key 排序决定。
- **跳过**：符号链接（目录内不跟随）、非常规文件（目录/设备/FIFO/socket，静默跳过）、非 UTF-8 文件（跳过并记录 `not_utf8`）、隐藏文件（`.` 前缀，静默跳过）；非 `.md` 后缀的文件不是规则，静默跳过。
- 单文件上限同 `AGENTS.md`（32 KiB），超限整条跳过并记录 `too_large`，不截断。

#### 2c. 注入顺序（fragment 稳定顺序）

合并后的稳定顺序为：

```
rules(90) → 项目指令 AGENTS.md(100) → 技能目录 skill:catalog(200，若已合入) → 显式技能 skill:<name>(300) → compaction summary(1000)
```

本任务只实现前两者，但顺序带必须与现有 `ContextAssembler` 合并逻辑兼容：规则在 summary 之前的既有语义不变（规则是常驻约束，压缩后不能失效）。

#### 2d. 项目层：本期完全不读取

**项目层（`<workspace>/.nexora/...`）本期完全不读取**。理由：项目文件由"打开哪个仓库"决定，属于跨信任边界的外部文本，必须与项目 trust（ADR-0016）一起做"内容 + realpath 绑定、变更后重新授权"；在 trust 语义定稿前默认注入项目文档会构成提示注入面。留待后续与 trust 一起实现。

### 3. 有界读取与失败处理

单文件读取复用 `adapters/fs/bounded-file.ts`（`readCheckedFile` + `decodeStrictUtf8` + `optionalStat`）与 `configurationHome`，公共的"单文件有界读取 + 失败映射"原语抽到 `adapters/context/rule-file-read.ts`，`user-rule-file.ts`（AGENTS.md）与 `user-rule-directory.ts`（rules/）共用：

- 大小/字节有界；非常规文件（目录/设备/FIFO/socket）不打开；`AGENTS.md` 的叶子符号链接解析一次、且只指向当前用户所有、非 world-writable 的常规文件，而 `rules/` 目录内的符号链接一律跳过（不跟随）；严格 UTF-8（非 UTF-8 拒绝）；打开前后与读后做 identity 复验（`O_NOFOLLOW` + 前后 fstat 比较）。
- **读取失败或超限时跳过该规则并记录（`context.rule.skipped`，只含 reason，不含路径与正文），绝不使 Turn 失败**。`rules/` 目录不存在、为空或不可读同样不注入 rules fragment、不报错；`AGENTS.md` 行为不变（缺失静默，其余失败记录 reason）。

### 4. 单文件上限：整条跳过，不截断

单文件上限 `maximumUserRuleFileBytes = 32 KiB`（32768 字节），与 Codex 项目文件默认上限一致，也等于 `RUNTIME_STEP_SNAPSHOT_LIMITS.maxFragmentBytes`，保证"文件上限内必能装进单个 fragment"。`AGENTS.md` 与 `rules/*.md` 同享此上限。

**超限时整条跳过并记录，不截断。** 理由：

1. 截断会把规则从中间切断，产生一条**残缺但看起来仍生效**的指令，静默改变模型行为且难以发现；整条跳过是 fail-closed、可观测（日志 + 下次 Turn 内容变化）的降级。
2. 规则是用户的常驻意图，被截断的规则几乎必然误导模型，比"没有规则"更糟。
3. 与"读取失败/超限即跳过"的语义统一：任何不完整的来源都不注入，避免引入"部分注入"这一第三种状态。

规则文件**全文计入** fragment（Phase 0 已把 fragment 计入预算与 snapshot 上限），不做额外的预算侧截断；固定开销超窗口时 fail closed（ADR-0050 §2），不静默丢弃。

### 5. 空文件 / 无文件 / 无目录

- 空文件（0 字节，或仅 BOM）不注入 fragment。
- `~/.nexora/AGENTS.md` 不存在、目录不存在或不可读均不注入、不报错。
- `~/.nexora/rules` 目录不存在、为空或不可读均不注入 rules fragment、不报错；目录内被跳过的单条规则不影响其余规则注入。

## 替代方案

- **项目层规则同时实现**：需要先确定项目 trust 的绑定/重授权语义（ADR-0016 尚未覆盖"规则文件"这类内容），默认启用构成跨信任边界注入面。推迟。
- **超限截断**：见决策 4，截断产生残缺规则，静默改变行为；整条跳过更可观测、fail-closed。
- **规则放进 user_message 文本（方案 A）**：会被 head-drop 丢弃、被摘要器当成用户话复述，压缩后规则静默失效；fragment 通道天然规避（ADR-0050）。
- **只记路径 + 哈希，不记全文**：违反 ADR-0007"快照能审计模型实际所见"，源文件被改/删后无法还原（审计 §4）。
- **给 fragment 增字段（`kind/source/sourceHash/trust`）**：改 snapshot schema，旧二进制读新 journal fail closed，且产品形态未定，过早（审计方案 B vs C）。
- **rules 目录不设上限**：无界目录会让一次 Turn 的固定开销随用户文件数增长，破坏 prompt cache 稳定性与预算可预期性；8 条上限框定开销（见后果）。

## 后果

- 用户可在 `~/.nexora/AGENTS.md` 写项目指令、在 `~/.nexora/rules/*.md` 逐条写规则，规则随每个 Step 的 snapshot 全文落盘、replay 时重校验 `contentHash`，压缩后不失效。
- 每个 Step 仍复制规则全文，成本被"每文件 32 KiB 上限 × 最多 8 条规则 + 1 个 AGENTS.md"与 snapshot 总量 512 KiB 上限框定；大内容 artifact 化留后续 Phase。
- 无新 journal 记录类型、无 jsonl/v1 或 app-server 协议变化、无 storage schema 变化、无新依赖、golden 三套零改动。
- 隐私：规则文件里的意外 secret 会像 compaction summary 一样进入受保护的状态目录 journal（ADR-0032 允许保存恢复所需内容），但**不得**进入日志/遥测/公开协议——本实现只在 `context.rule.skipped` 里记 reason，绝不记正文或路径。

## 验证

- `test/adapters/context/user-rule-file.test.ts`：AGENTS.md 发现与有界读取（大小上限、非 UTF-8、符号链接、不存在、空文件）。
- `test/adapters/context/user-rule-directory.test.ts`：rules 目录扫描（8 条上限与排序、符号链接/非常规/非 UTF-8/隐藏文件跳过、单文件超限、无目录/空目录）。
- `test/adapters/context/rule-file-read.test.ts`：rules frontmatter 解析（name/description/enabled 各字段、缺省值、未知字段忽略、非法值、缺 closing `---`）。
- `test/application/context/context-assembler.test.ts`：key/role/priority/contentHash（`rule:user:<name>` 且 90，AGENTS.md 仍是 100）、NFC、无文件/空文件/无目录不注入、可注入 reader、顺序（rules 在 AGENTS.md 前）、name 覆盖 key 与冲突去重。
- `test/application/client/agent-client-rules.test.ts`：冻结语义（多 Step 一致、源文件中途变化不影响）、fragment 顺序（rules → AGENTS.md → summary）、预算计入 fail closed（超限不静默截断）、adapter 请求体 role=system、无文件不注入、fake provider 断言 `ModelRequest.snapshot.context.fragments` 顺序与内容。
- `pnpm typecheck`、`pnpm vitest run` 全绿；`jsonl-v1-stream.jsonl`、`app-server-stream.ndjson`、`projection-schema-v1.json` 零 diff。

## 复审条件

- 需要项目层规则 / 技能 / MCP instructions 时，回到本 ADR 扩展来源清单与 trust 绑定。
- fragment 体积需求超过"几十 KiB"（多来源规则、大技能正文）时，评估 artifact 化与 fragment schema 扩展。
- 需要对外暴露"注入了哪些来源"时，评估 jsonl/v1 的 additive 事件（仅 key + contentHash + bytes，不发正文）。
