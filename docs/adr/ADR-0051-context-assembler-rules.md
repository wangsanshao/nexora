# ADR-0051：ContextAssembler 与用户层规则文件注入（Phase 1）

## 状态

Proposed

## 背景

`StepSnapshot.context.fragments` 已经是一等公民（ADR-0007、ADR-0013、ADR-0050），Phase 0 补齐了通道的五项底层能力（运行时上限、fragment/工具规格计入预算、priority 排序、adapter role 契约、material 同步接入点）。但 `CapturedContextFragment` 目前仍只有 compaction summary 一个写入者。

本任务要注入的第一类常驻内容是**用户层规则文件**。审计（`ctx-nexora-audit`）的方案 C 结论与 Codex 源码调研（`ctx-codex-study` §3 AGENTS.md）给出如下关键事实：

- Codex 的 AGENTS.md 按"用户 → 线程 → 项目"三层合并，项目层"项目根到 cwd 逐目录取一个文件"，单文件上限默认 `project_doc_max_bytes = 32768`（32 KiB），未信任项目不加载项目文档。
- Nexora 的 material source 是同步函数（`step-snapshot-capture.ts:40-42`），不能在每个 Step 里读文件；动态注入必须在 Turn 级**预解析并冻结**，否则同一 Turn 内多个 Step 可能读到不同内容（审计 G3）。
- 规则是常驻约束，压缩后不能静默失效；只能走 fragment 通道（不进 `planContextCompaction`，`priorFragments` 原样保留）。

## 决策

### 1. ContextAssembler：Turn 级预解析并冻结（G3）

`ContextAssembler`（`application/context/context-assembler.ts`）在 `AgentClient.runTurn` 的起点（`#ensureThread` 之前）解析规则文件并生成 fragment 快照，把结果冻结进一个 per-Turn 内存字段；同步的 `#material` 在后续每个 Step 里只读这份冻结值并把它合并到 `context.fragments`。**同一 Turn 内多个 Step 看到的规则内容一定一致**：源文件在 Turn 中途变化不影响本次 Turn；下一次 Turn 重新解析得到新的 `contentHash`。

- `#material` 绝不读文件。排序（priority 升序、同 priority 按 key）仍由 `captureStepSnapshot` 的 `orderContextFragments` 在捕获时统一完成（ADR-0050 §3）。
- fragment 大小与工具规格已由 actor 的 context budget 计入，生产者只需给出 `{ key, role: "system", priority, content, contentHash }` 并遵守 `RUNTIME_STEP_SNAPSHOT_LIMITS`。
- 解析是同步的（规则读取用的是同步有界原语），但调用点位于 async 的 `runTurn` 起点，将来接入异步来源（技能目录、MCP）时可直接 `await`。

### 2. 规则文件：一期只做用户层单文件 `<home>/.nexora/AGENTS.md`

- 用 `homeDirectory` 解析路径，不硬编码；`homeDirectory` 来源沿用现有 configuration 的用法——CLI 在 `surfaceOptions` / `exec` 处传 `configuration?.homeDirectory ?? homedir()`。`AgentClient` 只在 `homeDirectory` 显式提供时才读规则；不提供则不注入（测试默认不碰真实 home）。
- 默认可信（用户自有），无需 trust。文件必须为当前用户所有且非 world-writable；`.nexora` 目录本身是私有配置目录（0700）。
- **项目层（`<workspace>/.nexora/AGENTS.md`）本期完全不读取**。理由：项目文件由"打开哪个仓库"决定，属于跨信任边界的外部文本，必须与项目 trust（ADR-0016）一起做"内容 + realpath 绑定、变更后重新授权"；在 trust 语义定稿前默认注入项目文档会构成提示注入面。留待后续与 trust 一起实现。
- 规则内容作为 fragment 注入：

| 字段 | 值 |
| --- | --- |
| key | `rule:user:AGENTS.md` |
| role | `system` |
| priority | `100`（固定，`< COMPACTION_SUMMARY_FRAGMENT_PRIORITY = 1000`，形成稳定、可被 prompt cache 命中的前缀） |
| content | 文件正文，NFC 归一化后存储（与 `hashText` 的 NFC 哈希一致） |
| contentHash | `hashText(content)`（沿用现有短哈希约定） |

### 3. 有界读取与失败处理

读取复用 `adapters/fs/bounded-file.ts`（`readCheckedFile` + `decodeStrictUtf8` + `optionalStat`）与 `configurationHome`，规则与既有 commands/config 读取一致：

- 大小/字节有界；非常规文件（目录/设备/FIFO/socket）不打开；叶子符号链接解析一次，且只指向当前用户所有、非 world-writable 的常规文件；严格 UTF-8（非 UTF-8 拒绝）；打开前后与读后做 identity 复验（`O_NOFOLLOW` + 前后 fstat 比较）。
- **读取失败或超限时跳过该规则并记录（`context.rule.skipped`，只含 reason，不含路径与正文），绝不使 Turn 失败**。目录不存在或不可读同样静默跳过，不报错。

### 4. 单文件上限：整条跳过，不截断

单文件上限 `maximumUserRuleFileBytes = 32 KiB`（32768 字节），与 Codex 项目文件默认上限一致，也等于 `RUNTIME_STEP_SNAPSHOT_LIMITS.maxFragmentBytes`，保证"文件上限内必能装进单个 fragment"。

**超限时整条跳过并记录，不截断。** 理由：

1. 截断会把规则从中间切断，产生一条**残缺但看起来仍生效**的指令，静默改变模型行为且难以发现；整条跳过是 fail-closed、可观测（日志 + 下次 Turn 内容变化）的降级。
2. 规则是用户的常驻意图，被截断的规则几乎必然误导模型，比"没有规则"更糟。
3. 与"读取失败/超限即跳过"的语义统一：任何不完整的来源都不注入，避免引入"部分注入"这一第三种状态。

规则文件**全文计入** fragment（Phase 0 已把 fragment 计入预算与 snapshot 上限），不做额外的预算侧截断；固定开销超窗口时 fail closed（ADR-0050 §2），不静默丢弃。

### 5. 空文件 / 无文件

空文件（0 字节，或仅 BOM）不注入 fragment；`~/.nexora/AGENTS.md` 不存在、目录不存在或不可读均不注入、不报错。

## 替代方案

- **项目层规则同时实现**：需要先确定项目 trust 的绑定/重授权语义（ADR-0016 尚未覆盖"规则文件"这类内容），默认启用构成跨信任边界注入面。推迟。
- **超限截断**：见决策 4，截断产生残缺规则，静默改变行为；整条跳过更可观测、fail-closed。
- **规则放进 user_message 文本（方案 A）**：会被 head-drop 丢弃、被摘要器当成用户话复述，压缩后规则静默失效；fragment 通道天然规避（ADR-0050）。
- **只记路径 + 哈希，不记全文**：违反 ADR-0007"快照能审计模型实际所见"，源文件被改/删后无法还原（审计 §4）。
- **给 fragment 增字段（`kind/source/sourceHash/trust`）**：改 snapshot schema，旧二进制读新 journal fail closed，且产品形态未定，过早（审计方案 B vs C）。

## 后果

- 用户可在 `~/.nexora/AGENTS.md` 写常驻规则，规则随每个 Step 的 snapshot 全文落盘、replay 时重校验 `contentHash`，压缩后不失效。
- 每个 Step 仍复制规则全文，成本被单文件 32 KiB 上限与 snapshot 总量 512 KiB 上限框定；大内容 artifact 化留后续 Phase。
- 无新 journal 记录类型、无 jsonl/v1 或 app-server 协议变化、无 storage schema 变化、无新依赖、golden 三套零改动。
- 隐私：规则文件里的意外 secret 会像 compaction summary 一样进入受保护的状态目录 journal（ADR-0032 允许保存恢复所需内容），但**不得**进入日志/遥测/公开协议——本实现只在 `context.rule.skipped` 里记 reason，绝不记正文或路径。

## 验证

- `test/adapters/context/user-rule-file.test.ts`：发现与有界读取（大小上限、非 UTF-8、符号链接、不存在、空文件）。
- `test/application/context/context-assembler.test.ts`：key/role/priority/contentHash、NFC、无文件/空文件不注入、可注入 reader。
- `test/application/client/agent-client-rules.test.ts`：冻结语义（多 Step 一致、源文件中途变化不影响）、fragment 顺序（规则在 summary 前）、预算计入 fail closed（超限不静默截断）、adapter 请求体 role=system、无文件不注入、fake provider 断言 `ModelRequest.snapshot.context.fragments` 顺序与内容。
- `pnpm typecheck`、`pnpm vitest run` 全绿；`jsonl-v1-stream.jsonl`、`app-server-stream.ndjson`、`projection-schema-v1.json` 零 diff。

## 复审条件

- 需要项目层规则 / 技能 / MCP instructions 时，回到本 ADR 扩展来源清单与 trust 绑定。
- fragment 体积需求超过"几十 KiB"（多来源规则、大技能正文）时，评估 artifact 化与 fragment schema 扩展。
- 需要对外暴露"注入了哪些来源"时，评估 jsonl/v1 的 additive 事件（仅 key + contentHash + bytes，不发正文）。
