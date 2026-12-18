# Nexora 首版威胁模型

> 状态：阶段 0 安全基线；1.0 复审记录见 [§11](#11-10-复审记录阶段-67-落地新增面)。
>
> 本文约束 Nexora 1.0 的设计与后续实现，不表示当前已经具备真实 file/process 工具或任何 OS 隔离能力。实现阶段与启用顺序以 [ROADMAP.md](./ROADMAP.md) 为准，架构红线以 [TECHNICAL_DESIGN.md](./TECHNICAL_DESIGN.md) 为准。

## 1. 范围与安全目标

本文覆盖本地 Coding Agent CLI 的以下路径：用户输入、模型输入/输出、不可信仓库内容、自有文件后端、host process、状态目录与持久化、审批、取消，以及未来 native sandbox backend 的接入边界。

安全目标按优先级为：

1. 未经 schema、policy 和必要审批，不执行真实副作用。
2. 副作用开始前，canonical intent 与 `tool.executionStarted` 已按 durability contract 持久化并通过 barrier。
3. 自有 file backend 不越过已授权 workspace/path 边界。
4. host process 不被描述为 sandbox；用户在执行前持续看到降级状态和完整主机权限风险。
5. 状态未知的副作用不自动重试。
6. 受管凭据不得进入会话存储或公开输出；敏感会话数据默认不进入日志、遥测、公开 JSONL 或诊断包，只有满足 ADR-0032 的显式授权与协议标记后才能跨越对应 audience 边界。
7. 队列、上下文、扫描、工具输出和 artifact 均有硬上限。

阶段 0 只固化边界和验证要求。按照路线图，阶段 2 仅允许无真实副作用的 fake tool；真实 file/process 工具必须等待阶段 3 的“副作用安全基础门槛”全部通过后才能启用。

## 2. 资产

| 资产 | 需要保护的属性 | 主要损害 |
| --- | --- | --- |
| 工作区文件、源码和 Git 状态 | 完整性、有限保密性、可恢复性 | 越权读取、误删、恶意修改、不可审查的部分写入 |
| 工作区外的用户文件 | 保密性、完整性 | host process 读取凭据或修改任意主机文件 |
| 凭据与环境变量 | 保密性、最小暴露 | API key、cookie、token、SSH/云凭据泄漏 |
| Thread journal、artifact、SQLite/WAL/SHM | 保密性、完整性、顺序和可恢复性 | 会话内容泄漏、状态伪造、重复副作用、无法恢复 |
| Approval 与 canonical intent | 完整性、真实性、时效性 | 审批对象与实际执行对象不一致 |
| 工具调用和 terminal output | 一一配对、完整性、持久性 | 重放、重复执行、悬空 call、错误恢复 |
| 主进程与子进程生命周期 | 可控性、可终止性 | 取消后仍运行、孤儿进程继续产生副作用 |
| 模型上下文和用户可见输出 | 完整性、有界性、分众脱敏 | prompt injection、资源耗尽、敏感内容跨边界传播 |
| 用户对安全状态的认知 | 准确性 | 把 policy/approval 或路径校验误认为 OS isolation |

## 3. 攻击者与信任假设

### 3.1 按不可信处理

- **模型输出不可信。** 工具名、参数、命令、路径、URL、解释和风险声明都可能错误、被注入或具有恶意效果。模型不能授予权限，也不能降低风险等级。
- **恶意仓库不可信。** 仓库中的源码、README、AGENTS 类指令、配置、脚本、依赖、Git hook、构建插件、文件名、symlink、hard-link alias 和生成内容都可能诱导模型或执行链越权。
- Provider 网络响应、工具输出、子进程 stdout/stderr、MCP schema/output（进入阶段 7 后）均是不可信外部输入，必须校验、限制大小并按对应 audience 脱敏。
- 项目级配置不能提升权限，也不能设置 credential、Provider base URL、OTel endpoint、MCP command、shell path 等敏感项。

### 3.2 有条件信任

- 用户被视为当前 Turn 的授权主体，但审批必须展示实际 immutable intent，而不是只展示模型的自然语言解释。
- Nexora 自身发布物、锁定依赖和受控运行时代码在供应链验证成立时可信；依赖安装脚本和升级仍需独立供应链控制。
- OS、Node.js、文件系统和权限机制按声明的平台矩阵正常工作；不对已被攻陷的内核、Node runtime 或管理员/root 对手作保证。
- 模型 Provider 按其协议处理发送的数据；发送给 Provider 的仓库内容属于明确的数据出站，不等于本地保密。

### 3.3 首版明确不防御的攻击者

首版**不防御同一 OS 用户下其他本地进程的恶意竞态**。例如，另一进程在 path 检查与打开、preimage 校验与 rename、审批与执行之间替换目录、文件或 symlink。纯 Node 路径检查可以缩小风险，但不能消除目录句柄级 TOCTOU。

该假设不允许 Nexora 忽略可避免的竞态：自有 file backend 仍须在执行前重新检查 realpath、symlink、文件类型、preimage 和 metadata；检测到变化必须重新审批或拒绝。未来 native backend 可通过句柄相对操作和 OS isolation 提升边界。

## 4. 信任与执行边界

```text
用户 / 本地授权客户端
        │
        ▼
Nexora 主进程
  schema → canonical intent → policy → approval
        │
        ├── 自有 file backend
        │     逻辑 workspace/path 约束；不是 OS sandbox
        │
        ├── host process backend
        │     子进程拥有当前用户可获得的主机/网络权限
        │     必须标记 degraded + dangerous-host-access 审批
        │
        └── 未来 native sandbox backend
              只有通过能力探测和版本握手后才可声明 OS isolation

Nexora 主进程 ──► 状态目录 / journal / artifact / SQLite
Nexora 主进程 ──► 模型 Provider（显式网络与数据出站边界）
```

关键边界：

1. **模型边界**：模型只能提出 intent，不能直接调用 backend。
2. **ToolRouter 边界**：所有副作用统一经过 schema、intent、policy、approval、persistence、backend 和 terminal output；不得存在旁路。
3. **自有 file backend 边界**：`workspace-write` 只约束 Nexora 自己实现的文件操作，不能约束任意进程。
4. **host process 边界**：结构化 `program + args[]` 与 raw shell 都运行在主机权限域中；`shell:false` 只减少 shell 注入，不减少程序权限。当前 `node_exec` 最小闭环只实现结构化 argv host process backend/tool，不在 CLI 注册，也不改变该边界。
5. **native backend 边界**：未来 helper 是版本化 `ExecutionBackend`，其可用性、能力和平台保证必须由运行时探测，不得由配置字符串推定。
6. **持久化边界**：canonical session storage 为恢复需要保存敏感内容；日志、公开协议、遥测和 doctor bundle 使用独立、默认脱敏的投影。

更具体的执行承诺见 [SANDBOX_BOUNDARY.md](./SANDBOX_BOUNDARY.md) 和 [ADR-0011](./adr/ADR-0011-node-only-sandbox-boundary.md)。

## 5. 威胁与控制

| ID | 威胁场景 | 必要控制 | 验证证据 |
| --- | --- | --- | --- |
| TM-01 | 模型或仓库 prompt injection 请求越权工具 | 模型输出视为不可信；运行时 schema；ToolRouter 单入口；policy 与审批不能被仓库配置放宽 | 恶意仓库 fixture；未知工具/无效参数产生匹配 terminal output |
| TM-02 | `..`、绝对路径、symlink、junction、hard-link alias 或 realpath 逃逸 workspace | 相对 workspace root 解析；拒绝逃逸；检查最终 realpath、链接类型/数量和文件类型；对 `nlink > 1` 的 regular file 默认拒绝内容读取和修改；仅允许不读取内容的有界 metadata listing，例外必须使用独立的主机文件权限而不能伪装成 workspace-only；执行前复检；扫描深度/条目/字节上限 | traversal、symlink/junction escape、hard-link alias、Windows 路径测试 |
| TM-03 | 审批后路径、参数、cwd、环境、backend 或 preimage 被替换 | 版本化 canonical intent；hash 绑定工具版本、规范化参数、cwd/realpath、preimage、环境变化、policy/backend revision 和 StepSnapshot；执行前重算，不一致则重新审批或拒绝 | approval 后 mutation/race 测试；跨平台 canonical fixture |
| TM-04 | 用户把 host process 当作 workspace sandbox | host backend 持续显示 degraded；明确 `OS isolation: unavailable`；所有真实进程要求 `dangerous-host-access` 审批；`never` 表示拒绝而非批准 | TUI/plain/JSONL 行为测试；无审批时拒绝测试 |
| TM-05 | 恶意构建、Git hook 或子进程访问主机文件/网络 | 不作隔离承诺；默认 host 执行只在降级提示和危险权限审批下允许；环境 allowlist、凭据按需注入、stdin 默认关闭 | 恶意脚本 fixture；环境和提示快照 |
| TM-06 | raw shell 注入或解释差异 | 默认结构化 argv 且 `shell:false`；raw shell 为独立高风险工具；两者均按 host 完整权限审批。当前 `node_exec` 不提供 raw shell/PTY/stdin/env 注入，只接受 `program + argv[]` | POSIX/Windows argv 与 `.cmd/.bat` contract test |
| TM-07 | 模型 response 半截、retry 或崩溃导致重复副作用 | 完整 response 后才处理 tool call；副作用前 `executionStarted` barrier；started 无 terminal output 恢复为 `uncertain`；禁止自动重试 | partial stream、barrier fault injection、恢复测试 |
| TM-08 | 取消后进程树仍运行 | Turn AbortSignal 贯穿工具；有限 grace；跟踪并终止 process tree；只有确认全部停止才写 `cancelled`，否则写 `uncertain` | timeout、双平台进程树、kill 无法确认测试 |
| TM-09 | patch 部分成功或覆盖并发修改 | 全量预检、preimage SHA-256、临时文件同步、同目录 rename、best-effort rollback；明确 `committed/partially_applied/failed_before_commit` | preimage 冲突、partial apply、metadata 与 crash 测试 |
| TM-10 | 敏感内容进入日志、公开 JSONL、OTel 或 doctor | audience-specific projection；中央 redaction；默认不记录 prompt、文件正文、完整参数/输出和凭据 | credential corpus、golden fixture、doctor bundle 检查 |
| TM-11 | state 目录或存储被其他用户读取/路径劫持 | 首次落盘前创建当前用户独享目录；Windows ACL；拒绝不可信 symlink；已知 credential 字段 canonical-storage redaction | 权限/ACL/symlink 三平台测试 |
| TM-12 | 超大仓库、输出、schema 或队列耗尽内存/磁盘 | 单项和全局硬上限；有界队列；输出截断或 durable artifact；磁盘余量与紧急配额；orphan 扫描 | 边界值、超限拒绝、磁盘不足测试 |
| TM-13 | 两进程同时写 Thread，旧 owner 恢复继续写 | 原子 exclusive lock、owner token、单调 fencing generation；每次 append/barrier 验证；无可靠 stale takeover 时人工 repair 且 fail closed | 双进程 lock/fencing、暂停旧 owner 后恢复测试 |
| TM-14 | Provider 或网络泄露未经授权数据 | 只发送构建当前有界 context 所需内容；live smoke 显式凭据与数据出站确认；日志不记录 request body；网络能力与 host process 隔离问题分开陈述 | fake SSE 为默认；受保护 live smoke 审计 |
| TM-15 | 未来 native helper 缺失、版本不兼容或能力不足时静默回退 host | 显式请求 native isolation 时必须 fail closed；能力握手失败不得执行；backend 身份纳入 canonical intent 和审批 | helper absent/version mismatch/capability mismatch 测试 |
| TM-16 | 恶意工具输出反向注入下一次模型请求 | 工具输出视为不可信数据；配对、截断、脱敏并保留来源；不能把输出中的权限声明解释为 policy | 注入 fixture；超长输出与 call/output pairing 测试 |
| TM-17 | 本地命令文件冒充用户指令或借展开越权 | 命令展开结果只是一条普通 user 消息，不进入 policy/approval/sandbox/配置；无 `` !`cmd` ``、无 `@file`、frontmatter 的 `allowed-tools`/`model` 等键被忽略且类型里没有承载字段；只读 user 与 compat 两层，项目层不读取（ADR-0049）；文件有界、属主与权限检查、符号链接受限、使用时重读；命令名/参数/正文不进日志与遥测 | `test/application/commands`：boundary、policy-invariance、no-exec、privacy；`test/adapters/commands` 文件系统安全；PTY 验收 |

## 6. Fail-closed 条件

出现下列任一条件时，相关操作不得执行或继续；不能通过降级为更高权限 backend 来“保证可用”：

1. 用户显式要求 native isolation，但 helper 缺失、版本/能力握手失败或目标平台不受支持。
2. schema 校验失败、工具未知、backend 未注册或 intent 无法规范化。
3. policy 无法求值、approval 缺失/拒绝/过期，或 intent hash 在执行前不匹配。
4. 真实副作用的 `executionStarted` 未成功持久化并通过 durability barrier，或 writer 已进入 terminal failure。
5. Thread lock/fencing 所有权不确定或丢失；遗留 lock 无可靠 stale takeover 协议。
6. 自有 file backend 发现 workspace 逃逸、symlink/junction、内容读取或修改目标存在 hard-link alias、realpath 变化、非允许文件类型、preimage 冲突或无法执行必要复检。
7. host process 不能展示持续降级状态，或不能取得针对 `dangerous-host-access` 的有效审批。
8. 非 TTY 环境遇到需要交互审批且没有独立、明确的预授权机制。
9. 必需的安全上限、状态目录权限/ACL 或敏感数据保护无法建立。
10. 取消或崩溃后无法确认副作用是否停止：记录为 `uncertain`，不得自动重放。

拒绝也必须产生与 tool call 匹配的 terminal output，并保留可审计原因；不得伪装为成功或静默切换 backend。

## 7. 非目标

首版不承诺：

- 使用纯 Node 为 host process 提供 OS 级文件、网络、进程或系统调用隔离；
- 防御同一用户下其他本地进程的恶意竞态或已被攻陷的主机；
- 防御 root/Administrator、恶意内核、恶意 Node runtime 或物理磁盘攻击；
- 多文件 patch 的真正事务性；
- 外部副作用的严格 exactly-once；
- 自动判断任意命令、依赖、构建脚本或模型输出“安全”；
- 对自由文本中的所有 secret 实现绝对检测；
- 阶段 9 之前交付 native sandbox helper；
- 把阶段 2 的 fake tool 视为真实工具安全性的证明。

## 8. 残余风险

即使上述控制全部实现，仍存在：

1. 经用户批准的 host process 可以读取、修改当前用户可访问的主机资源并访问网络。
2. 用户可能因疲劳或模型解释误导而批准危险 intent；审批降低误执行概率，但不是隔离。
3. 纯 Node file backend 仍有同用户恶意 TOCTOU 残余风险。
4. process tree 在平台差异、进程脱离或系统 API 限制下可能无法完全枚举；此时只能报告 `uncertain`。
5. 数据一旦明确发送给模型 Provider，即受 Provider、传输和账户配置控制。
6. canonical session storage 为恢复需要保存文件片段、参数、输出及 Provider opaque state；本机账户被攻陷时这些内容可能泄漏。
7. best-effort rollback 不能保证恢复 patch 前的全部 metadata 或外部观察状态。
8. 文件系统、断电和网络文件系统的 durability 仅在经验证矩阵内成立。

这些风险必须在 UI、headless 诊断和发布 known limitations 中保持可见，不能用“sandboxed”“safe”等无条件措辞概括。

## 9. 阶段验证

### 阶段 0

- 对本文和 sandbox boundary 进行安全评审，逐项确认攻击者、边界、fail-closed 条件和残余风险。
- 完成 Execa process tree、Patch symlink/preimage、Thread lock/fencing、durability 和三平台路径语义 spike。
- 固化 host 降级文案和 ADR-0011；不得以文档完成替代 spike 证据。

### 阶段 1～2

- 用 fake model、fake tool、fake clock 和内存文件系统验证状态机、tool call/output 配对、partial stream 不执行工具以及取消传播。
- 阶段 2 不启用真实文件、进程或网络副作用；可选 live OpenAI smoke 只允许明确授权的模型 API 请求。

### 阶段 3

在真实 file/process 工具启用前，必须先通过路线图定义的副作用安全基础门槛，并至少覆盖 TM-01 至 TM-13、TM-15、TM-16 的适用测试。

### 阶段 4～8

- 用 crash fault injection 验证 barrier、uncertain recovery、artifact 顺序和 lock/fencing。
- 在 TUI、plain、JSONL 和 app-server 各自的 audience projection 中验证提示与脱敏。
- RC/1.0 前对本文进行最终复审，并把残余风险映射到 known limitations 和发布检查表。

## 10. 复审触发

发生以下任一变化时必须复审本文，并视情况新增或替代 ADR：

- 引入、替换或扩大 file/process/network/MCP/插件执行能力；
- 引入 native sandbox helper，或改变其平台、能力、分发、签名、更新与回退策略；
- 改变 permission profile、approval mode、canonical intent 或 backend 选择语义；
- 允许项目配置、仓库指令或远程客户端影响权限；
- 新增真实网络工具、远程执行、daemon、多用户共享状态或云同步；
- 改变 state 目录、journal、artifact、SQLite、retention、导出或凭据存储；
- 发现 sandbox 逃逸、路径逃逸、重复副作用、未终止进程、审批绑定错误或敏感数据泄漏；
- 提升“同一用户下其他进程不会恶意竞态”的信任假设，或已有证据表明该假设不可接受；
- 支持平台、最低 Node 版本或关键依赖发生影响安全语义的变化；
- 每个 RC 以及 1.0 发布前。

## 11. 1.0 复审记录（阶段 6/7 落地新增面）

> 复审日期：2026-12-18。范围：核对阶段 0 的威胁边界在阶段 6/7 落地的新增面（MCP stdio/HTTP/OAuth、per-provider 凭据、os-crash 档、node_exec、Skills、custom commands）之后是否仍成立，并记录漂移与新威胁。
>
> 结论汇总：阶段 0 的核心边界（模型/仓库不可信、host process 无 OS 隔离、纯 Node 不宣称 sandbox、审批绑定 immutable intent、持久化先于副作用、状态未知不自动重试）**仍然成立**。发生一处实质性语义变化——真实 `process` 副作用从"fail closed"改为"gate 放行、交 policy 的 `dangerous-host-access` 审批"（ADR-0053 已在代码落地），以及 macOS + APFS 取得 `os-crash` durability 档。新增面主要落在 MCP（含 OAuth 凭据文件）与 per-provider 凭据，均已由既有控制或新控制覆盖，但引入新的残余风险，已在本节登记。

### 11.1 逐面核对结论

| 新增面 | 阶段 0 边界是否仍成立 | 漂移 / 新威胁 | 必要控制与证据 |
| --- | --- | --- | --- |
| MCP stdio / Streamable HTTP（ADR-0044，Accepted） | 成立，但扩大了"不可信外部输入"面 | MCP server 的工具名、`inputSchema`、输出、错误信息均为不可信输入；`readOnlyHint` 自述不可信，已由操作者配置 `readOnly` 断言取代 | ToolRouter 单入口；Ajv draft 2020-12 客户端校验（不启用类型强制/默认值/删属性/format）；schema 无法编译的工具不注册；白名单 ≤64 工具；`mcp__<server>__<tool>` 命名空间；`revision` 由工具名+schema 哈希派生，schema 变化即换 revision，旧审批失效；HTTP 要求 `--allow-mcp-network`，缺失 exit 2 且零出站 |
| MCP OAuth（ADR-0048，Proposed） | 成立，新增凭据文件与回调监听两个新面 | ① `~/.nexora/mcp-oauth/<key>.json` 是明文 `0600` token 文件，是对 ADR-0017"明文文件存储不提供"的**有意例外**；② `login` 回调服务器暴露 `127.0.0.1` 端口、授权 URL 打印到 stderr 含一次性 `state`；③ 授权服务器 host 由 PRM 动态发现，恶意 MCP server 可指向自选授权服务器 | token 文件目录 `0700`/文件 `0600`/拒绝 symlink/多链接；guarded fetch（`redirect:"error"`、`credentials:"omit"`、bearer 只发 server 同源）；回调只绑 `127.0.0.1`、`Host` 头校验防 DNS rebinding、`state` 常量时间比较、只处理首个匹配请求；PKCE S256 缺失即拒绝；`resource` 绑定；`logout` 仅清本地凭据不撤销（残余风险） |
| per-provider 凭据（ADR-0045 P8） | 成立 | 凭据引用从字面量 `"openai"` 扩成 provider 名；`baseUrl` 可含租户标识；跨 provider 凭据串用风险 | `CredentialRef` 按 provider 读取 `<PROVIDER>_API_KEY`；keychain 按 provider 分条目（`-a <provider>`）；`providers` 仅用户层、项目层 `CONFIG_POLICY_VIOLATION`；`config read` 不打印 `baseUrl`；凭据失败零 HTTP 零 retry |
| os-crash 档（ADR-0057，Accepted） | 成立，更新了 durability 假设 | macOS + APFS 的 `StateDurabilityCapability` 升为 `os-crash`；但 `process`/`network` 不因 os-crash 自动放开；SIGKILL harness 不是 os-crash 证据 | barrier 三要素（file/directory fsync = `F_FULLFSYNC` + 原子 rename）源码级证据；静态矩阵仅 `darwin + APFS(0x1a)`；Linux 待 dm-flakey、Windows 仍 `none` |
| `node_exec`（阶段 3，结构化 argv host process） | 成立，但**启用语义已漂移** | 阶段 0 记为"CLI 不注册 node_exec"；现在 `--allow-node-exec` 可 opt-in 注册，`sideEffect:"process"`，经 `dangerous-host-access` + on-risk 审批 | 仅结构化 `program + argv[]`、`shell:false`、stdin 关闭、环境不整体继承；`cwd` 绑定 workspace realpath 并在执行前 revalidate；输出字节上限；超时/取消无法确认进程树停止时返回 `uncertain` |
| Skills（ADR-0052，Proposed） | 成立 | 用户层 `SKILL.md` 目录常驻 + `$name` 显式全文注入，是新的 prompt-injection 面；但仅用户层、项目层未做 | 目录 8000 字符 / 单正文 8000 字节 / 技能数 256 上限；符号链接不跟随；解析失败跳过不 fail Turn；计入 fragment 预算超限 fail closed；不执行代码 |
| custom commands（ADR-0049） | 成立 | 已被阶段 0 的 TM-17 覆盖 | 见 TM-17 |
| **side-effect gate 语义变化（ADR-0053 已落地于代码）** | **漂移** | `ProductionSideEffectSafetyGate` 对 `process` 由 deny 改为 `allow`（交 policy 审批），放弃 process 的崩溃恢复幂等保证；`network` 仍 deny；`write`（`apply_patch`）仍要求 process-crash durability + allowlist + preimage | 见 §11.2 漂移记录 |

### 11.2 漂移记录（需要在发布前显式确认）

1. **真实 `process` 副作用已由人工审批路径放开**（`application/tools/side-effect-safety-gate.ts`）：`process` 不再返回 `production_side_effect_not_allowed`，改由 policy 层映射 `dangerous-host-access` + on-risk `needs_approval`。这与本文 §1"真实 file/process 工具必须等待阶段 3 副作用安全基础门槛"及 §9 阶段 3 的原始措辞存在张力：实际交付选择是"process 放弃崩溃恢复幂等、以人工审批兜底"（ADR-0053），`network` 仍未放开。§5 的 TM-04/TM-05/TM-06 控制（持续 degraded、`dangerous-host-access` 审批、结构化 argv、`never` 拒绝）仍然约束该路径，但"审批是唯一安全网"这一事实必须保持在 UI/known limitations 中可见。
2. **`node_exec` 已可 opt-in 注册**（`--allow-node-exec`，`provider-runtime.ts` 的 `allowNodeExec`）：[SANDBOX_BOUNDARY.md](./SANDBOX_BOUNDARY.md) §5.2 阶段 0 的"CLI `exec` 不注册 `node_exec`"已过时。边界本身不变（host process 无隔离），但文档应同步为"opt-in 可注册"。
3. **macOS + APFS durability 升为 `os-crash`**：本文 §8 残余风险第 8 条"文件系统、断电和网络文件系统的 durability 仅在经验证矩阵内成立"现已对 macOS + APFS 成立；Linux/Windows 仍按 ADR-0057 保持 `process-crash`/`none`。

### 11.3 新增威胁登记

| ID | 威胁场景 | 必要控制 | 验证证据 |
| --- | --- | --- | --- |
| TM-18 | 恶意 MCP server 通过工具 schema、输出或错误信息诱导越权或注入 | 操作者 `readOnly` 断言不信任 annotation；客户端 Ajv 校验；schema 编译失败不注册；输出截断与来源保留；`revision` 由契约内容派生 | `test/adapters/mcp/*`、`test/application/tools/mcp-config.test.ts` |
| TM-19 | MCP OAuth 凭据文件泄露或被本机同用户进程读取 | 目录 `0700`/文件 `0600`、拒绝 symlink/多链接/非当前用户属主（POSIX）；token 不进日志/journal/遥测/bundle；`mcp status`/doctor 只报计数 | `test/adapters/mcp/oauth/oauth-store.test.ts`、`test/cli/mcp-oauth-cli.test.ts`；Windows 无 ACL 为已知差距 |
| TM-20 | OAuth 回调劫持 / DNS rebinding / 恶意 MCP server 指向自选授权服务器 | 回调只绑 `127.0.0.1`、`Host` 精确匹配、`state` 常量时间比较、只处理首个匹配请求；授权 URL 打印完整 host 供用户确认；`resource` 绑定 + PRM 一致性；不跟随重定向 | `test/adapters/mcp/oauth/login-callback-server.test.ts`、`oauth-login-flow.test.ts`、`oauth-runtime.test.ts` |
| TM-21 | per-provider 凭据串用或 `baseUrl` 泄漏租户标识 | `CredentialRef` 按 provider 独立；`providers` 仅用户层；项目层 `CONFIG_POLICY_VIOLATION`；`config read` 不打印 `baseUrl`；凭据失败零 HTTP | `test/application/config/*`、`test/cli/provider-runtime.test.ts` |
| TM-22 | Skills/命令正文作为 prompt-injection 面 | 仅用户层；有界（8000 字符目录/8000 字节正文/256 技能）；符号链接不跟随；计入 fragment 预算超限 fail closed；不执行代码 | `test/application/context/skill.test.ts`、`test/adapters/context/skill-directory.test.ts` |

### 11.4 复审后仍有效的残余风险（新增/强化）

在本文 §8 之外，阶段 6/7 落地新增以下残余风险，需在 [KNOWN_LIMITATIONS.md](./KNOWN_LIMITATIONS.md) 与发布检查表中保持可见：

1. MCP OAuth token 是磁盘上的明文 refresh token，同一用户下其他进程、备份工具、云同步目录（若 `~` 被同步）都可能读取；Windows 无 ACL 校验。
2. `logout` 仅清除本地凭据，不撤销 token、不删除 DCR 注册；被复制出去的 token 过期前仍有效。
3. 运行时无法区分"凭据被撤销"与"授权服务器不可达"，统一报 `mcp_auth_required`，网络故障时提示会误导用户重新 login。
4. 401/403 后的请求重发是对 ADR-0044"不重发"的有范围收窄，依赖"授权层在执行前拒绝"这一假设，若服务器违背则可能重复副作用。
5. `process` 副作用经人工审批放开后，放弃了崩溃恢复的幂等保证：子进程可能越过父进程存活，取消无法确认时只能记录 `uncertain`。
6. 授权服务器 host 由 PRM 动态发现，`--allow-mcp-network` 仍是布尔同意，无 host allowlist/固定。

### 11.5 复审触发后的后续动作

- [SANDBOX_BOUNDARY.md](./SANDBOX_BOUNDARY.md) §5.2 的 `node_exec` 描述需随本文同步为"opt-in 可注册"（另行文档任务）。
- ADR-0053 仍为 Proposed：其接受（含 process 放开后的验收清单与敏感工具名黑名单）应在 1.0 前完成。
- 残余风险映射到 known limitations 与发布检查表（见 [KNOWN_LIMITATIONS.md](./KNOWN_LIMITATIONS.md)）。
