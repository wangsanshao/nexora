# ADR-0016：JSONC 配置分层、项目 Trust 与版本迁移

## 状态

Accepted

阶段 6 在本地 macOS 验收（类型检查、完整普通 Vitest、空缓存离线 pack/install）通过后接受；不据此宣称跨平台验收完成。

## 实施状态

已实现严格 JSONC 文档（当前 `schemaVersion: 3`）、六层合并（defaults/user/trusted project/env/CLI/per-turn）、逐叶 origin 与有效配置 hash；用户文件 `~/.nexora/config.jsonc`、项目文件 `<workspace>/.nexora/config.jsonc`，项目不搜索父目录；项目配置通过内容与 realpath 绑定的显式 hash 信任，变化后重新授权；项目不能设置 provider、`stateDir`、MCP server、凭据、endpoint 或提权。

版本处理：`application/config/migrations.ts` 提供前向迁移规划与内存应用。版本 2 增加了可选的 `mcp` 块，其余字段语义不变，因此 1 → 2 是一步只重述版本的迁移；版本 1 的文件仍可读，并在内存中迁移后按版本 2 校验。迁移不写盘。`CONFIG_SCHEMA_UNSUPPORTED` 与 `CONFIG_INVALID` 在错误码上分离。

## 背景

配置同时承担三件互相冲突的事：给用户一个可编辑的持久层、让项目能声明自己的偏好、又不让一个不受信任的仓库改变凭据、存储位置或权限。早期实现只有 defaults + 环境变量和少量 CLI flag，没有文件层，也没有"这个值从哪来"的可解释性。

另外，配置文件一旦落盘就会长期存在。任何"读到不认识的字段就忽略"或"自动改写用户文件"的做法都会让升级路径变成不可回滚的隐式行为。

## 决策

### 严格子集 + 逐层校验

- 磁盘文档必须有正整数 `schemaVersion`，当前为 `3`；版本 1/2 的文件在内存中迁移后读入。
- 字段是封闭集合：`provider`、`stateDir`、`modelName`、`modelParameters`、`retryPolicy`、`contextBudget`、`permissionProfile`、`approvalMode`、`mcp`、`model`、`providers`、`tui`。
- `tui.statusLine` 只是呈现偏好（底栏字段顺序），允许出现在用户与项目层，不影响任何执行行为；字段名是封闭枚举，拼错即 `CONFIG_INVALID`。
- `model`（`{provider, id}`）是模型选择的正式表达，`provider`/`modelName` 保留为兼容别名，由 resolver 归一化为其投影。
- `providers` 只允许用户层：声明 provider 等于声明请求发往哪里，项目不得通过被打开而改变它。
- JSONC 允许注释和尾逗号；重复键、危险键（`__proto__` 等）、非法 UTF-8、未知字段、秘密字段一律拒绝。
- 每层先独立校验，再按叶覆盖；来源逐叶保留，revision 对有效值计算 canonical hash。
- 解析上限：128 KiB、32 层、4096 节点与固定字符串上限。

### 项目 Trust 绑定内容而非路径

- 项目配置默认不生效；`trust` 需要显式 `--workspace` 与已查看的 `sha256`。
- 信任记录绑定 realpath + 内容 hash；任何一方变化都要求重新授权。
- 项目层禁止 `provider` 与 `stateDir`，权限只能收紧；`never` 按真实 policy 的拒绝语义比较，不视为免审批。
- `trust.json` 写入使用独占锁、备份、同目录同步与原子替换；回滚无法确认时保留锁和证据并 fail closed，不自动 stale takeover。
- 读取使用只读 fd、复核 inode/size/mtime/ctime，拒绝 symlink 与不安全类型；用户文件与 trust 在 POSIX 校验私有权限与 ownership。Windows 只做路径/类型检查，不宣称 ACL 证据。

### 版本错误与文档错误分离

- 缺失或非整数 `schemaVersion` → `CONFIG_INVALID`（文档坏了）。
- 可读但不受支持的整数版本 → `CONFIG_SCHEMA_UNSUPPORTED`（版本不认识，需要升级或迁移）。
- JSONC 语法错误 → `CONFIG_JSONC_INVALID`（仅在直接解析入口可见；文件加载边界统一收敛为 `CONFIG_INVALID`，但版本码例外保留）。

### 迁移只前向、只在内存

- `ConfigMigration` 必须满足 `from → from + 1`；缺口、跳版本、回退都判为 unsupported，不猜测。
- 加载时对当前版本做"内存迁移"，不写盘：磁盘文件在用户明确执行写操作前保持不变。
- 每一步都必须能说明它改了什么。版本 2 只增加可选字段，因此 1 → 2 是恒等映射；版本 2 → 3 把 `provider` + `modelName` 折叠成 `model`，残缺的一半保留原样而不是被丢弃。
- 未来的迁移必须同时提供：durable backup、同目录原子替换、迁移后严格校验失败时回滚；三者缺一不得开启写盘迁移。
- 项目配置文件永不自动迁移：内容变化会使 trust hash 失效，迁移应由用户在重新授权时显式完成。

## 替代方案

### 忽略未知字段并继续

未采用。拼写错误会静默变成"默认值"，用户无法发现自己配置没生效。

### 自动把旧版本文件改写为新版本

未采用。没有 legacy 版本可迁移，而且隐式改写用户文件在失败时无法回滚；写盘迁移必须先具备备份/原子替换/回滚，且应由显式命令触发。

### 项目配置直接生效

未采用。一个 checkout 就能改变凭据来源、存储位置或权限，等于把供应链风险变成默认行为。

### 把 MCP server 也放进项目配置

未采用。MCP server 要么启动本地进程、要么把仓库内容发到网络上；允许项目声明它，等于"克隆一个仓库就跑任意命令"。`mcp` 只允许出现在用户层，项目层出现即 `CONFIG_POLICY_VIOLATION`，即使该项目已被信任。

### 用路径而不是内容 hash 绑定信任

未采用。路径相同内容可被替换，信任必须绑定用户实际查看过的字节。

### 只报 `CONFIG_INVALID`

未采用。运维无法区分"文件写坏了"和"版本太新"，前者要修文档，后者要升级工具。

## 后果

- 新增字段必须同时更新 schema、文档与迁移策略；旧版本文件不会被静默容忍。
- 版本 2 之后，旧版 Nexora 读到新文件会报 `CONFIG_SCHEMA_UNSUPPORTED` 而不是猜测；版本 1 的文件在新版本上仍可用，但报告按版本 2 输出。
- `config read` 只输出 MCP 服务器的形状（名称、kind、readOnly、timeout、白名单、环境变量与 header 的**名称**），不输出命令行、URL 或任何值。
- 迁移写盘能力尚未启用；需要时先补备份/原子替换/回滚实现与测试。
- 项目配置的每次修改都需要重新 trust，这是刻意的摩擦。
- Windows 的权限证据弱于 POSIX，文档与 doctor 不宣称对等。

## 验证

1. `test/application/config/schema.test.ts`：版本缺失/非整数 → `CONFIG_INVALID`；`3`/`99` → `CONFIG_SCHEMA_UNSUPPORTED`；未知字段与秘密字段拒绝；`mcp` 块接受合法服务器、拒绝 MCP 文档同样拒绝的形状、可重复解析（分层每次 resolve 都会重解析）。
2. `test/application/config/migrations.test.ts`：注册表连续且止于当前版本、1 → 2 只重述版本、2 → 3 折叠选择并保留残缺的一半、current/newer/malformed 三态、缺口/跳版本/回退判 unsupported、current 返回副本、不可规划时拒绝应用。
3. `test/adapters/config/config-files.test.ts`：分层、trust、权限、symlink、上限、版本码保留与不泄露内容。
4. `test/cli-commands.test.ts`：v4 文件 → exit 2 + `CONFIG_SCHEMA_UNSUPPORTED` 且文件未被改写；v1 文件迁移后按 `schemaVersion: 3` 报告，磁盘内容保持不变。
5. `test/cli/configuration.test.ts`、`test/cli/doctor.test.ts`：origin/trust 报告与未信任项目告警；用户层 `mcp` 生效且 `config read` 不含命令、URL 或值；项目层 `mcp` 即使已信任也拒绝。
6. `test/cli/mcp.test.ts`：用户配置里的 server 会被启动；HTTP server 仍需 `--allow-mcp-network`；`--mcp-config` 完全覆盖用户层；`exec --fake` 不启动任何配置的 server。

## 复审条件

- 出现真实的 v1 之前格式，或需要 v2 字段语义变更。
- 需要启用磁盘迁移（必须补充备份、原子替换、回滚与发布矩阵验证）。
- 项目配置需要增加新的可设置字段，或需要放宽权限收紧规则。
- Windows ACL 支持进入范围。
- trust 存储需要多人/多工作区共享语义。
