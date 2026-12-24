# ADR-0016：JSONC 配置分层、项目 Trust 与配置版本

## 状态

Accepted

阶段 6 在本地 macOS 验收（类型检查、完整普通 Vitest、空缓存离线 pack/install）通过后接受；不据此宣称跨平台验收完成。

## 实施状态

已实现严格 JSONC 文档（当前 `schemaVersion: 1`）、六层合并（defaults/user/trusted project/env/CLI/per-turn）、逐叶 origin 与有效配置 hash；用户文件 `~/.nexora/config.jsonc`、项目文件 `<workspace>/.nexora/config.jsonc`，项目不搜索父目录；项目配置通过内容与 realpath 绑定的显式 hash 信任，变化后重新授权；项目不能设置 provider、`stateDir`、MCP server、凭据、endpoint 或提权。

版本处理：0.0.1-beta.1～beta.5 已发布（2026-12-18～2026-12-23），但磁盘文档始终只有一个版本 `schemaVersion: 1`（常量 `currentConfigSchemaVersion`，在 `application/config/schema.ts`）；beta.1 之后仅新增可选字段（`webSearch`、`allowWebSearch`），未发生真实 schema 迁移。已落地内存迁移链框架（`MigrationChain` + config 接线，`configMigrationChain` 当前为空，见 `docs/STAGE_8_MIGRATION_ROLLBACK.md`），**写盘迁移仍未实现**。1.0 兼容面冻结前配置格式（含 Codex 兼容键、`profile`/`profiles`、模型参数与压缩阈值等）仍直接在 v1 上修改，不为内部迭代升版；1.0 冻结后若出现“已发布格式必须变更”，先升 v2 并同时提供前向迁移，写盘迁移另需满足下文三项条件。读取时：缺失或非整数版本 → `CONFIG_INVALID`；高于当前版本 → `CONFIG_SCHEMA_UNSUPPORTED`；低于当前版本 → 经 `applyConfigMigrations` 内存迁移，缺步骤报 `CONFIG_MIGRATION_MISSING`（fail-closed）；等于当前版本原样解析。不会改写你的文件。`CONFIG_SCHEMA_UNSUPPORTED`、`CONFIG_MIGRATION_MISSING` 与 `CONFIG_INVALID` 在错误码上分离。

`config.toml`（与 Codex 同形的 TOML 配置）作为第二种磁盘格式并行支持，见下文“TOML 配置文件”一节：`adapters/config/toml.ts` 是零依赖的严格 TOML 1.0 解析器，发现、trust 与 `nexora config` 对两种格式使用同一套安全不变量。

## 背景

配置同时承担三件互相冲突的事：给用户一个可编辑的持久层、让项目能声明自己的偏好、又不让一个不受信任的仓库改变凭据、存储位置或权限。早期实现只有 defaults + 环境变量和少量 CLI flag，没有文件层，也没有"这个值从哪来"的可解释性。

另外，配置文件一旦落盘就会长期存在。任何"读到不认识的字段就忽略"或"自动改写用户文件"的做法都会让升级路径变成不可回滚的隐式行为。

## 决策

### 严格子集 + 逐层校验

- 磁盘文档必须有正整数 `schemaVersion`，当前唯一版本为 `1`；更高版本报 `CONFIG_SCHEMA_UNSUPPORTED`，更低版本走内存迁移链（缺步骤报 `CONFIG_MIGRATION_MISSING`），不改写磁盘。
- 字段是封闭集合：`provider`、`stateDir`、`modelName`、`modelParameters`、`retryPolicy`、`contextBudget`、`permissionProfile`、`approvalMode`、`mcp`、`model`、`providers`、`tui`，外加 Codex `config.toml` 同名别名（见下节）。
- `tui.statusLine` 只是呈现偏好（底栏字段顺序），允许出现在用户与项目层，不影响任何执行行为；字段名是封闭枚举，拼错即 `CONFIG_INVALID`。
- `model`（`{provider, id}`）是模型选择的正式表达，`provider`/`modelName` 保留为兼容别名，由 resolver 归一化为其投影。
- `providers` 只允许用户层：声明 provider 等于声明请求发往哪里，项目不得通过被打开而改变它。
- JSONC 允许注释和尾逗号；重复键、危险键（`__proto__` 等）、非法 UTF-8、未知字段、秘密字段一律拒绝。
- 每层先独立校验，再按叶覆盖；来源逐叶保留，revision 对有效值计算 canonical hash。
- 解析上限：128 KiB、32 层、4096 节点与固定字符串上限。

### Codex 键对齐：别名只折叠到既有字段，认得但不支持的键显式报错

目标是让 nexora 配置能写下 Codex `config.toml` 的全部顶层键（逐键清单与源码依据见 `docs/CODEX_CONFIG_ALIGNMENT.md`，基线 `openai/codex` main @ e5839cbc 的 108 个 `ConfigToml` 字段）。三类处理，没有第四类“静默忽略”：

- **别名映射**：`model`（字符串 = `modelName`；对象仍是 `{provider,id}`）、`model_provider`、`model_context_window`（→ `contextBudget.contextWindowTokens`）、`mcp_servers`（→ `mcp.servers`，子集见对齐文档）、`tui.status_line`（→ `tui.statusLine`）、`sandbox_mode`、`approval_policy`（`on-request`→`always`、`on-failure`→`on-risk`、`untrusted`→`always`）。别名在解析时折叠为既有规范字段，因此不引入新的有效配置状态，也不改变有效配置 hash；别名与规范字段同时出现必须一致，否则 `CONFIG_INVALID`。`approvals_reviewer = "user"`、`web_search = "disabled"` 恰好等于 nexora 的固定行为，接受后丢弃。
- **认得但不支持**：其余 Codex 键（含 `tui.*`、`mcp_servers.<id>.*` 的不可表达子键）统一抛 `CONFIG_UNSUPPORTED_KEY`。错误只携带来自封闭词表的键名（`mcp_servers.<id>.<field>` 用模板写法，不含用户命名的服务器名），不含值、路径；`configFailureMessage` 输出 `CONFIG_UNSUPPORTED_KEY key=<name>`。拼写错误或 nexora 不认识的键仍是 `CONFIG_INVALID`，两者可区分。
- **语义冲突，宁拒不映射**：`approval_policy = "never"` 与 `granular` 不接受。Codex 的 `never` 既不是“全部自动批准”（提权请求被拒、危险命令 Forbidden），也不是“拒绝一切副作用”（沙箱内命令照常运行，`core/src/exec_policy.rs` 的 `AskForApproval::Never => Decision::Allow`）；nexora 的 `never` 拒绝所有非 `none` 副作用，任一方向的映射都会改变操作者写下的含义，放行型映射还需要新的审批模式，属权限模型变更，须单独决策。`projects.<path>.trust_level` 同理：Codex 按路径信任，接受 `trusted` 会绕过下文的内容 hash 绑定。

项目层的新增限制：`model_provider`、`mcp_servers` 与 `mcp`/`providers`/对象形式的 `model` 同级，出现即 `CONFIG_POLICY_VIOLATION`（Codex 允许项目层 `mcp_servers`，nexora 不允许，理由见下文“把 MCP server 也放进项目配置”）；字符串形式的 `model` 等价 `modelName`，允许。Codex 自己在项目层静默剔除的键（`openai_base_url`、`model_providers`、`notify`、`otel` 等；`profile(s)` 已由 ADR-0046 实现）在 nexora 里按能力状态报 `CONFIG_UNSUPPORTED_KEY`，不静默剔除。因此升到 `schemaVersion: 4`：别名折叠到既有字段，有效配置与其 hash 不变，所以 3 → 4 是恒等迁移；升版的目的是让旧版 Nexora 读到使用这些键的文件时报 `CONFIG_SCHEMA_UNSUPPORTED`（需要升级），而不是误导性的 `CONFIG_INVALID`。版本 3 的文件内容没有变化，仍按版本 4 读取。

后续：`model_reasoning_effort`、`model_reasoning_summary`、`model_verbosity`、`service_tier`、`model_auto_compact_token_limit`（及 `_scope = total`）、`model_post_turn_compact_threshold_percent` 已从“认得但不支持”转为别名映射（折叠为 `modelParameters`/`contextBudget` 的新增叶子，项目层规则与 `service_tier` 的例外见 ADR-0047）。

### 项目 Trust 绑定内容而非路径

- 项目配置默认不生效；`trust` 需要显式 `--workspace` 与已查看的 `sha256`。
- 信任记录绑定 realpath + 内容 hash；任何一方变化都要求重新授权。
- 项目层禁止 `provider` 与 `stateDir`，权限只能收紧；`never` 按真实 policy 的拒绝语义比较，不视为免审批。
- `trust.json` 写入使用独占锁、备份、同目录同步与原子替换；回滚无法确认时保留锁和证据并 fail closed，不自动 stale takeover。
- 读取使用只读 fd、复核 inode/size/mtime/ctime，拒绝 symlink 与不安全类型；用户文件与 trust 在 POSIX 校验私有权限与 ownership。Windows 只做路径/类型检查，不宣称 ACL 证据。

### TOML 配置文件

- 用户层 `~/.nexora/config.toml` 与项目层 `<workspace>/.nexora/config.toml` 与 `config.jsonc` 地位相同：同样的目录/文件位置、只读 fd、inode/size/mtime/ctime 复核、拒绝 symlink 与多硬链接、用户层私有权限、128 KiB 上限、非法 UTF-8 拒绝，项目层仍不搜索父目录。
- **同一层同时存在 `config.jsonc` 与 `config.toml` 是配置错误**（`CONFIG_INVALID`），不择一、不合并：静默选择会让操作者看不到的文件隐藏或夹带设置。两层可以各用不同格式。
- TOML 没有 `schemaVersion`（与 Codex 一致）。加载时缺省视为当前版本并在内存中注入；文件显式写了 `schemaVersion` 时原样交给 `parseConfigDocument`，按既有规则处理（其它整数版本 `CONFIG_SCHEMA_UNSUPPORTED`、非整数/非正数 `CONFIG_INVALID`）。TOML 文档先解析成与 JSONC 同形的纯数据，再走同一个 `parseConfigDocument`，因此未知字段、秘密字段、项目层禁止字段与“权限只能收紧”的规则对两种格式完全一致。
- 解析器 `parseToml(text)`（文档）与 `parseTomlValue(text)`（单个值，供 `-c key=value`）：bare/quoted/dotted key、基本/字面字符串（含多行与行尾续行）、十进制/十六进制/八进制/二进制整数（含 `_`）、浮点（含 `inf`/`nan`）、布尔、混合嵌套数组、表、内联表、表数组；日期时间只做合法性校验并返回原文字符串。拒绝重复键、重复/冲突的表定义（含 dotted key 与 header 互相扩展、内联表与静态数组被封闭）、`__proto__`/`constructor`/`prototype` 键、控制字符、孤立代理项、BOM。上限与 JSONC 同级：128 KiB（UTF-8 字节）、32 层、4096 节点、单字符串 64 KiB。所有失败收敛为固定的 `CONFIG_INVALID`，不回显路径或内容。
- 有意偏离“完整 TOML”：超出 JS 安全整数范围的整数一律拒绝（不静默丢精度）；溢出为无穷的浮点字面量拒绝（显式 `inf` 允许，但后续 schema 校验会拒绝非有限数）；不接受 TOML 1.1 的放宽（内联表换行、`\e`、省略秒）。
- Trust 对 TOML 同样生效：`trust.json` 的 `configPath` 必须恰好等于 `<root>/.nexora/config.jsonc` 或 `<root>/.nexora/config.toml`，hash 绑定该文件的原始字节与 realpath。信任不跨格式迁移——把 `config.jsonc` 换成内容等价的 `config.toml` 会使信任失效，需要重新授权。`nexora config trust --hash` 对 TOML 项目文件可用，`nexora config` 的 `project.configPath` 指明受信文件，`configFormats` 报告每层实际读取的格式。

### 命令行覆盖层

- `-c key=value`（`--config`，可重复）与 `--sandbox`/`--ask-for-approval` 只在 `exec`/`tui`/`app-server` 生效，构成 CLI 层补丁，优先级高于环境变量，逐叶 origin 为 `cli`。其它命令收到这些 flag 是用法错误（退出码 2）。
- `-c` 的 value 用 `parseTomlValue` 解析，失败回退为字符串（Codex 习惯）；key 为点路径。补丁与配置文件走同一个 `parseConfigPatch`：别名折叠、未知键拒绝、`CONFIG_UNSUPPORTED_KEY` 词表、范围与跨字段限制一致，`-c` 没有第二套校验。
- `-c` 是用户显式调用，等同 CLI 层，可设置 provider/model/MCP 等用户层字段；但不能设置 consent 字段（`CONFIG_POLICY_VIOLATION`），consent 只能走各自的专用 flag 或用户层配置。项目层文件的禁止字段与权限收紧检查先于 CLI 层执行，CLI 覆盖无法掩盖。
- `-c` 与专用 flag 对同一设置给出不同值是错误（`cli_override_conflict`），不静默择一；`--allow-apply-patch` 隐含 workspace-write，与显式的其它 CLI 层沙箱冲突同样报错（`allow_apply_patch_sandbox_conflict`）。

### 版本错误与文档错误分离

- 缺失或非整数 `schemaVersion` → `CONFIG_INVALID`（文档坏了）。
- 可读但不受支持的整数版本 → `CONFIG_SCHEMA_UNSUPPORTED`（版本不认识）。
- JSONC 语法错误 → `CONFIG_JSONC_INVALID`（仅在直接解析入口可见；文件加载边界统一收敛为 `CONFIG_INVALID`，但版本码例外保留）。

### 1.0 冻结前只有一个版本，不做真实迁移

- 0.0.1-beta.1～beta.5 已发布，但 config `schemaVersion` 一直为 1；beta.1 之后仅新增可选字段（`webSearch`、`allowWebSearch`），未发生真实 schema 迁移，也不存在需要兼容的真实旧版本用户文件。
- 已落地内存迁移链框架（`configMigrationChain` 当前为空）与构造 v1→v2→v3 fixture 的迁移/回滚/完整性演练（`STAGE_8_MIGRATION_ROLLBACK.md`）；没有真实版本迁移，也没有写盘迁移。
- 1.0 冻结前对配置格式的改动仍直接作用于 v1，不升版。早期开发期写出的文件（版本号不是 1）会被拒绝，需要手动把 `schemaVersion` 改成 1 并核对字段。
- 1.0 冻结后若必须变更已发布格式：先升到 v2，同时提供前向迁移，并满足 durable backup、同目录原子替换、迁移后严格校验失败回滚三项条件才能启用写盘迁移。
- 项目配置文件永不自动改写：内容变化会使 trust hash 失效，任何修改应由用户在重新授权时显式完成。

## 替代方案

### 忽略未知字段并继续

未采用。拼写错误会静默变成"默认值"，用户无法发现自己配置没生效。

### 自动把旧版本文件改写为新版本

未采用。beta 阶段 `schemaVersion` 一直为 1，没有真实旧版本可迁移，而且隐式改写用户文件在失败时无法回滚；写盘迁移必须先具备备份/原子替换/回滚，且应由显式命令触发。

### 项目配置直接生效

未采用。一个 checkout 就能改变凭据来源、存储位置或权限，等于把供应链风险变成默认行为。

### 把 MCP server 也放进项目配置

未采用。MCP server 要么启动本地进程、要么把仓库内容发到网络上；允许项目声明它，等于"克隆一个仓库就跑任意命令"。`mcp` 只允许出现在用户层，项目层出现即 `CONFIG_POLICY_VIOLATION`，即使该项目已被信任。

### 同层 JSONC 与 TOML 并存时择一

未采用。优先某一种格式会让另一个文件悄悄失效（或在被信任的项目里夹带内容），而合并两个文件会让一次加载的有效配置不再对应任何一份可审阅的文档。

### 为 TOML 引入第三方解析依赖

未采用。配置解析器是信任边界的一部分，需要与 JSONC 同级的上限、重复键与危险键规则，并保持 ADR-0044 之后的运行时依赖 allowlist 不变；自行实现的严格子集经官方 spec 形态用例覆盖。

### 用路径而不是内容 hash 绑定信任

未采用。路径相同内容可被替换，信任必须绑定用户实际查看过的字节。

### 只报 `CONFIG_INVALID`

未采用。运维无法区分"文件写坏了"和"版本太新"，前者要修文档，后者要升级工具。

## 后果

- 新增字段必须同时更新 schema 与文档；1.0 冻结前直接改 v1，不升版；版本号不是 1 的文件不会被静默容忍。
- 新增 Codex 别名必须同时更新 `docs/CODEX_CONFIG_ALIGNMENT.md` 与 `application/config/codex-compat.ts` 的封闭词表；`codex-compat.test.ts` 内置上游 108 键清单做对账，上游新增键会在复核时暴露。
- 在文件加载边界（`adapters/config/config-files.ts`）保留 `CONFIG_SCHEMA_UNSUPPORTED`、`CONFIG_MIGRATION_MISSING` 与 `CONFIG_UNSUPPORTED_KEY`，其它 `ConfigError` 会收敛为通用错误。
- 1.0 冻结后若升版，旧版 Nexora 读到新文件会报 `CONFIG_SCHEMA_UNSUPPORTED` 而不是猜测。
- `config read` 只输出 MCP 服务器的形状（名称、kind、readOnly、timeout、白名单、环境变量与 header 的**名称**），不输出命令行、URL 或任何值。
- 已具备内存迁移链框架（当前为空）与构造 fixture 的演练，但没有真实版本迁移与写盘迁移能力；1.0 冻结后需要变更格式时先补真实 v2 迁移步骤、备份/原子替换/回滚实现与测试。
- 项目配置的每次修改都需要重新 trust，这是刻意的摩擦。
- Windows 的权限证据弱于 POSIX，文档与 doctor 不宣称对等。
- 同一层不能再同时保留 `config.jsonc` 与 `config.toml`；迁移格式时必须先移走旧文件。
- 自行实现的 TOML 解析器由 `toml.test.ts` 的有效/无效用例集守护；新增 TOML 语法行为必须同时增加用例。

## 验证

1. `test/application/config/schema.test.ts`：版本缺失/非整数 → `CONFIG_INVALID`；`2`/`5`/`99` → `CONFIG_SCHEMA_UNSUPPORTED`；未知字段与秘密字段拒绝；`mcp` 块接受合法服务器、拒绝 MCP 文档同样拒绝的形状、可重复解析（分层每次 resolve 都会重解析）。
2. `test/application/config/schema.test.ts` 的版本用例：接受 v1；更高版本（`2`/`5`/`99`）报 `CONFIG_SCHEMA_UNSUPPORTED`；更低版本走内存迁移，缺步骤报 `CONFIG_MIGRATION_MISSING`；发布的 JSON schema 的 `schemaVersion` 为 `const: 1`。
3. `test/adapters/config/config-files.test.ts`：分层、trust、权限、symlink、上限、版本码保留与不泄露内容。
4. `test/cli-commands.test.ts`：v2 文件 → exit 2 + `CONFIG_SCHEMA_UNSUPPORTED` 且文件未被改写；v1 文件按 `schemaVersion: 1` 报告，磁盘内容保持不变。
5. `test/application/config/codex-compat.test.ts`：108 键全覆盖且无重叠；每个不支持键抛 `CONFIG_UNSUPPORTED_KEY` 且不含值/键名泄露；`approval_policy` 各取值映射与 `never`/`granular` 拒绝；`model`/`model_provider`/`model_context_window` 的映射、冲突与项目层限制；`mcp_servers` 映射、排序稳定、`enabled`/`required`、不可表达字段、与 `mcp` 一致性、项目层拒绝、不冻结调用方输入；`tui.status_line` 别名与不支持的 `tui.*`。
6. `test/cli/configuration.test.ts`、`test/cli/doctor.test.ts`：origin/trust 报告与未信任项目告警；用户层 `mcp` 生效且 `config read` 不含命令、URL 或值；项目层 `mcp` 即使已信任也拒绝。
7. `test/cli/mcp.test.ts`：用户配置里的 server 会被启动；HTTP server 仍需 `--allow-mcp-network`；`--mcp-config` 完全覆盖用户层；`exec --fake` 不启动任何配置的 server。

7. `test/adapters/config/toml.test.ts`：TOML 1.0 有效/无效用例（键、字符串、数字、日期时间、数组、表、内联表、表数组、重复/冲突定义、危险键、控制字符、上限）与 `parseTomlValue`。
8. `test/adapters/config/config-files.test.ts`（TOML 一节）：无 `schemaVersion` 加载、显式版本规则、双格式冲突、混合格式、symlink/多硬链接/非常规文件/权限/路径替换拒绝、错误不回显内容。
9. `test/adapters/config/trust-store.test.ts`（TOML 一节）：TOML 项目授权、内容变化（含空白）后失效、跨格式不继承、`configPath` 白名单、symlink/权限拒绝、撤销。
10. `test/cli-commands.test.ts`：`nexora config` 报告 TOML 来源、`config trust` 对 TOML 项目生效、双格式冲突 exit 2。
11. `test/cli/config-overrides.test.ts`：`-c` 点路径展开、TOML 值与字符串回退、重复键后者覆盖、非法 key、consent 拒绝、项目层检查不被掩盖、origin 与 revision 与专用 flag 等价、`--sandbox`/`--ask-for-approval` 映射与错误、与 `-c`/`--allow-apply-patch` 的冲突、各命令对 flag 的接受/拒绝、参数闸门、help 输出。

## 复审条件

- 1.0 兼容面冻结之后，需要变更已发布的配置格式（此时引入真实 v2 与迁移步骤）。
- 需要启用磁盘迁移（必须补充备份、原子替换、回滚与发布矩阵验证）。
- 项目配置需要增加新的可设置字段，或需要放宽权限收紧规则。
- Windows ACL 支持进入范围。
- trust 存储需要多人/多工作区共享语义。
