# ADR-0046：配置 profile / profiles（层内预合并）

## 状态

Accepted（已实现；本地 macOS `pnpm check` 通过）

## 背景

Codex 的 `profile = "<name>"` 与 `[profiles.<name>]` 把一组可覆盖的配置键命名为一个单元，用选择而不是逐键改写来切换（例如“便宜模型 + 只读”与“强模型 + 可写”）。`docs/CODEX_CONFIG_ALIGNMENT.md` 把这两个键列为“需新增能力”，此前一律报 `CONFIG_UNSUPPORTED_KEY`。

调研结论（`openai/codex` main @ e5839cbc）：

- `ConfigProfile`（`config/src/profile_toml.rs`，`deny_unknown_fields`）是 `ConfigToml` 的一个子集：`model`、`model_provider`、`approval_policy`、`approvals_reviewer`、`sandbox_mode`、`web_search`、`model_reasoning_*`、`model_verbosity`、`service_tier`、指令/环境上下文开关、`tools`、`features`、`analytics`、`windows`、`tui.session_picker_view`、`oss_provider` 等；没有 `mcp_servers`、`model_providers`、`projects`、`profile(s)`，即 profile 不能嵌套，也不能重新定义基础设施。profile 里的键覆盖同名顶层键，没有设置的键沿用顶层。
- 项目层：`PROJECT_LOCAL_CONFIG_DENYLIST`（`config/src/loader/mod.rs:88-103`）静默剔除项目配置里的 `profile` 与 `profiles`（以及 `model_provider`、`model_providers`、`otel` 等）。
- 该提交里，配置文件内的 `profile = "<name>"` 已被标记为遗留并拒绝（`core/src/config/mod.rs:3612`），选择改由 `--profile <name>` 叠加 `<name>.config.toml`（user 层叠加在基础 user 层之上）。也就是说 Codex 自己的现行模型同样是“profile 是 user 层内的一次叠加”，而不是新的一层。
- Codex 的 profile 与 `projects.<path>.trust_level` 没有交互：信任决定项目层是否加载，profile 不参与。nexora 的信任绑定内容 hash（ADR-0016），同样与 profile 正交。

## 决策

### profile 是层内的一次预合并，不是新的一层

`ConfigLayer` 仍是 `defaults / user / project / environment / cli / turn`。一个 profile 属于定义它的那一层：

```
user 基础值 → user 的 profiles.<选中> → project 基础值 → project 的 profiles.<选中> → environment → cli → turn
```

- profile 的值覆盖**同一层**的基础值；之后更高层照常覆盖。项目层基础值因此仍能覆盖 user profile 的值，user profile 不能越过项目层之上的 environment/cli。
- 实现上每个 profile 是该层的一个独立 **step**，与基础值走同一条管线：项目层禁止字段检查 → `stripInvocationConsent` → `mapPolicyAliases` → 合并 → 项目层 `assertProjectPolicy`。因此 profile 不能绕过任何已有规则，也不需要为 profile 复制规则（`model_provider` 依赖低层 model id 的解析、`sandbox_mode` 与 `permissionProfile` 的一致性检查都沿用同一代码）。
- profile 与基础值各自先折叠别名再合并：层内的 `sandbox_mode = "read-only"` 与 profile 里的 `permissionProfile = "workspace-write"` 不构成“别名与规范字段冲突”，profile 的值按优先级覆盖。同一份文档里的别名冲突规则（同一个对象内别名与规范字段必须一致）不变。

### 选择

`profile`（字符串）在以下来源声明，优先级从高到低：

1. `resolveConfig({ profileOverride })`：留给 CLI `--profile` 与 `-c profile=...`（cli-align 任务接入；本任务不改 `cli/configuration.ts` 的参数解析），记为来源 `cli`。
2. `cli` / `environment` 层 patch 中的 `profile`。
3. user 层的 `profile`。

选中的名字在 user 与 project 两层的 `profiles` 里各自查找：哪层定义了就在哪层展开；两层都没有定义该名字 → `CONFIG_INVALID`（不静默忽略，也不回退到默认）。未选择 profile 时 `profiles` 表只做校验，不影响有效配置。

**项目层不能选择 profile**：`profile` 出现在项目层是 `CONFIG_POLICY_VIOLATION`。项目 profile 可以定义，但由操作者（user 层、环境、CLI）选择；否则一个被信任的仓库可以替操作者激活 user 层里为别的场景准备的宽松 profile（项目层的“只能收紧”只比较项目层前后的差值，看不到这种由项目触发的 user 层展开）。这比 Codex 的“静默剔除”更严，但保留了“项目可以带一份 profile 供操作者按名字选用”的用途。`profiles` 只允许出现在 user 与项目层；`profile` 只允许出现在 user / environment / cli；其它层（含 `turn`）出现即 `CONFIG_POLICY_VIOLATION`。

### schema

- `profile`：字符串，`^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`（不含点，避免 TOML `[profiles.a.b]` 的歧义）；`__proto__` / `constructor` / `prototype` 显式拒绝。
- `profiles`：对象，至多 16 个条目（比 128 KiB / 32 层 / 4096 节点的文件上限更严；同 `providers` 的上限），键是 profile 名，值是一个“部分配置”。
- 部分配置（profile body）的键集合 = 当前顶层字段集合（`fields` 表，包括以后新增的行）去掉 `profile` / `profiles`，值用同一套解析器、同一套别名折叠、同一套交叉限制校验。因此新增的、可覆盖的字段自动对 profile 生效，不需要再登记一次。
- profile 里出现 Codex 的“认得但不支持”键 → `CONFIG_UNSUPPORTED_KEY`（沿用封闭词表，只报键名）；profile 里嵌套 `profile` / `profiles` → `CONFIG_INVALID`；nexora 不认识的键 → `CONFIG_INVALID`。
- `profile` / `profiles` 从 `codex-compat.ts` 的“认得但不支持”词表移到“已支持”词表（对账：9 + 99 = 108 变为 11 + 97 = 108）。
- 不升 `schemaVersion`：两个键都是新增可选键，旧文档不含它们；有效配置的形状与 revision 的计算方式不变。较旧的 nexora 读到使用这两个键的文件会得到 `CONFIG_UNSUPPORTED_KEY key=profile(s)`，信息是准确的。

### 安全不变量

- **profile 不是基础设施的定义处**。profile body 里出现 `stateDir`、`providers`、`mcp`、`mcp_servers` 是 `CONFIG_POLICY_VIOLATION`（任何层）：存储位置、可联网的端点与会启动进程的 server 不应因为“选了一个名字”而改变，Codex 的 `ConfigProfile` 同样没有这些键。profile 仍可以选择 user 层已定义的 provider（`model`、`model_provider`、`provider`）。
- **consent 不进 profile**：`allowModelNetwork`、`allowMcpNetwork`、`network_access` 出现在 profile body 里是 `CONFIG_POLICY_VIOLATION`（任何层）。同意是一次调用的显式确认，不能藏在一个名字后面；顶层 consent 的行为（剥离、仅 user 层）不变。
- **项目层 profile 与顶层同规则**：项目层 profile body 里的 `provider`、`model`（对象）、`model_provider` 等项目层禁止字段是 `CONFIG_POLICY_VIOLATION`；**所有**项目 profile 都做这次检查，不论是否被选中，避免“先不报错，选中时才暴露”。
- **权限只能收紧**：选中的项目 profile 与项目基础值各自作为一个 step，分别对项目层之前的有效配置做 `assertProjectPolicy`；profile 不能把权限放宽到项目层之前的基线之上。
- 错误信息不含值、路径、profile 名；origins 与 `nexora config` 展示的 profile 名来自已通过 `^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$` 校验的字符串。

### 有效配置、origins 与 revision

- 展开后的 patch 去掉 `profile` / `profiles` 再合并，所以 `EffectiveConfig` 不含它们；effective-config revision 是展开后有效值的 canonical hash。两个名字不同但展开结果相同的 profile 产生相同的 revision，换名字不改变行为也就不改变 revision。
- `origins[key]` 变为 `{ layer, profile? }`：值来自 profile 时多一个 `profile` 字段（即 `profiles.<name>`）；`provider` / `modelName` 的两半归属沿用既有规则，并带上 profile。
- `ResolvedConfig.profile`（仅在选择了 profile 时存在）：`{ name, source: "cli" | "environment" | "user", layers }`，`layers` 是实际展开了该名字的层（`user`、`project` 之一或两者）。`nexora config` 输出该对象；未选择时不输出该字段。
- 导出 API：`resolveConfig({ ..., profileOverride })`、`ResolvedConfig.profile`、`planConfigSteps`（`application/config/profiles.ts`）。

## 替代方案

### profile 作为独立的新层

未采用。profile 只在定义它的层内生效，新增一层会改变 origins 的取值集合、`assertProjectPolicy` 的比较基线与每个消费 `ConfigLayer` 的地方，并且无法表达“项目层 profile 受项目规则约束”。

### 把 profile 在文档解析阶段合并进基础值

未采用。选择来自 CLI/环境，解析阶段不知道；并且合并后丢失来源，无法在 origins 中显示 `profiles.<name>`，`model_provider` 这类依赖低层状态的别名也无法在层内正确解析。

### 允许项目层选择 profile / 项目层 profile 可引用 user 层 profile

未采用，理由见“选择”：项目触发 user 层展开会绕过“权限只能收紧”的比较。

### profile 内允许 `providers` / `mcp` / `stateDir`

未采用，见“安全不变量”。若以后需要“profile 化的 provider 定义”，应作为单独决策，并保持仅 user 层。

### 静默剔除项目层 profile（Codex 行为）

未采用。与 ADR-0016 一致：不静默忽略，项目层写 `profile` 报 `CONFIG_POLICY_VIOLATION`。

## 后果

- 与 ADR-0016 的关系：ADR-0016 / `CODEX_CONFIG_ALIGNMENT.md` 曾把 `profile(s)` 列为“Codex 项目层静默剔除、nexora 报 `CONFIG_UNSUPPORTED_KEY`”的键。本 ADR 之后，`profile` / `profiles` 属于已支持键：项目层可以定义 `profiles`，但写 `profile` 报 `CONFIG_POLICY_VIOLATION`；ADR-0016 其余内容（信任、禁止字段、只能收紧）不变。

- 新增到 `fields` 表的可覆盖字段自动成为 profile 可用字段；不应该被 profile 覆盖的新字段（尤其是新的基础设施类字段）必须加入“profile 禁止键”列表（`application/config/profiles.ts`），并更新本文。新增的项目层禁止字段同样自动覆盖项目 profile，因为 profile 走同一条项目检查。
- `ResolvedConfig.origins` 的值多一个可选字段；只读 `.layer` 的消费者不受影响。
- 与 cli-align 的接口：它只需把 `--profile` / `-c profile=...` 的值传给 `resolveConfig({ profileOverride })`，并把 `readCliConfiguration` 返回值里的 `profile` 透传给展示层即可。
- 展开发生在每次 `resolveConfig`；每次 resolve 对 user/project 两个文档都重新解析（与既有行为一致）。

## 验证

`test/application/config/profiles.test.ts`：user / project profile 展开与优先级（user profile < project 基础值 < cli）、`profileOverride` 与 `profile` 的来源优先级、未知 profile、嵌套 profile、项目层 `profile` 与项目 profile 越权（forbidden 字段、放宽权限）、consent 与 `stateDir/providers/mcp/mcp_servers` 在 profile 内的拒绝、Codex 不支持键、数量与名字上限、origins 带 `profile`、revision 只取决于展开后的有效值、别名（`sandbox_mode` / `model_provider`）在 profile 内的折叠、`parseToml` 读 `[profiles.x]` 的往返；`codex-compat.test.ts` 的对账更新为 11 + 97；`test/cli-commands.test.ts`（或 configuration 测试）覆盖 `nexora config` 展示 profile。
