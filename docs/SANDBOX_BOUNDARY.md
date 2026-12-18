# Nexora Sandbox 能力边界

> 状态：阶段 0 安全承诺
>
> 本文定义用户可以依赖的执行边界，不表示当前已经实现 file/process 工具或 OS isolation。真实副作用工具只能按 [ROADMAP.md](./ROADMAP.md) 的阶段 3 强制顺序启用。

## 1. 结论

Nexora 的首版运行时是纯 Node.js。首版可以提供自有文件操作的逻辑路径约束、命令执行治理、policy、approval、持久化顺序和取消管理，但**不能仅靠这些机制向 host process 提供 OS 级隔离**。

必须区分三类 backend：

1. **自有 file backend**：由 Nexora 自己打开、读取、检查和修改文件，可实施 workspace/path 逻辑约束。
2. **host process backend**：在当前用户主机权限域中启动真实进程；结构化 argv 和 raw shell 都不受 OS sandbox 约束。
3. **未来 native sandbox backend**：通过版本化 native helper 提供经声明和验证的 OS isolation；属于阶段 9 后续能力，不是首版已有能力。

Policy 和 approval 决定“是否允许尝试某个 intent”，不决定 OS “是否有能力阻止越界”。路径校验、`cwd`、环境 allowlist、`shell:false`、timeout 和进程取消也都不是 OS isolation。

## 2. 术语

- **逻辑约束**：Nexora 自身在调用 OS API 前执行的路径、参数、权限和状态检查。它约束 Nexora 自有代码路径，但不约束任意子进程。
- **OS isolation**：由操作系统强制的文件系统、网络、进程、系统调用或权限隔离；即使被执行代码恶意，也不能越过声明边界。
- **host execution**：子进程直接继承当前用户在主机上的可用权限，除非 OS 或外部容器另有独立约束。
- **degraded sandbox**：当前 backend 没有声明的 OS isolation。它不是错误的同义词，而是必须持续呈现的安全状态。
- **fail closed**：无法满足用户要求的安全边界时拒绝执行，不静默切换到权限更大的 backend。

## 3. Backend 能力矩阵

| 能力 | 自有 file backend | host process backend | 未来 native sandbox backend |
| --- | --- | --- | --- |
| 首版规划 | 阶段 3 才可实现和启用 | 阶段 3 才可实现和启用 | 阶段 9 后评估 |
| 执行主体 | Nexora 主进程中的受控文件适配器 | 当前用户权限下的子进程 | native helper 管理的隔离进程 |
| workspace 逻辑路径约束 | 可以；必须做 root/realpath/symlink/preimage 检查 | 不能保证；`cwd` 不是边界 | 取决于 helper 声明并验证的文件系统策略 |
| workspace 外文件访问 | 自有 backend 应拒绝未授权访问 | 子进程通常可以访问当前用户可访问的任意路径 | 只有 helper 明确提供并通过测试时才可声明阻止 |
| 网络访问 | file backend 本身不需要网络 | 子进程通常可以访问网络 | 只有 helper 明确提供并通过测试时才可声明阻止 |
| 子进程再派生 | 不适用 | 允许，且可能增加取消与跟踪难度 | 由 helper 的进程/系统调用策略决定 |
| Policy / approval | 必须经过 | 必须经过，且风险为 `dangerous-host-access` | 必须经过；isolation 不替代业务授权 |
| OS isolation 声明 | 无 | 无 | 仅能力握手成功且平台验证通过后按具体能力声明 |
| 不可用时行为 | 相关操作拒绝 | 缺少提示或审批时拒绝 | 用户显式要求 native 时必须拒绝，禁止回退 host |

## 4. 自有 file backend 边界

`workspace-write` 仅适用于 Nexora 自己控制的 file/patch backend。该 backend 后续实现时至少必须：

- 从声明的 workspace root 解析路径，拒绝 `..`、绝对路径或其他形式的边界逃逸；
- 检查目标和父目录的 realpath、symlink/junction、hard-link 数量/alias、文件类型与必要 metadata；对 `nlink > 1` 的 regular file 默认拒绝内容读取和修改，仅允许不读取内容的有界 metadata listing；需要例外时必须走独立的主机文件权限，不能仍标记为 workspace-only；
- 对读取大小、遍历深度、条目数、响应字节数和单次 patch 规模设置硬上限；
- patch 在审批前生成包含 realpath、preimage hash、工具版本和 backend revision 的 canonical intent；
- 执行前重新验证路径、链接状态、preimage 和 intent；变化时重新审批或拒绝；
- 写入临时文件、执行适用的文件同步、同目录 rename，并明确 partial apply 与 best-effort rollback；
- 所有真实写入遵循 `executionStarted → durability barrier → execute → terminal output → durability barrier`。

这些控制只覆盖经过该 backend 的操作。只要启动 host process，进程就可以绕过 file backend，直接调用 OS 文件 API。因此不能从“file backend 限制在 workspace”推导出“本次 Agent 会话限制在 workspace”。

纯 Node 文件 API也不能消除同一用户下恶意本地进程制造的目录句柄级 TOCTOU。首版信任假设和残余风险见 [THREAT_MODEL.md](./THREAT_MODEL.md)。

## 5. Host process 边界

### 5.1 权限事实

以下形式都属于 host process：

- `program + args[]` 且 `shell:false`；
- raw shell script；
- Git、编译器、测试框架、包管理器、构建工具；
- 由上述程序加载或派生的 hook、插件、脚本和子进程。

`shell:false` 可以减少一类 shell 字符串注入，但目标程序仍可读取主机文件、访问网络、读取被注入的环境变量并派生进程。`cwd` 只设置起始目录，不限制后续路径访问。

### 5.2 `node_exec` 结构化 host 执行（opt-in）

`node_exec` 是结构化的 host process 工具，仅通过 `--allow-node-exec` 显式注册，默认不暴露：

- 工具名：`node_exec`。
- 输入形态仅支持结构化 argv：`{ "program": string, "argv"?: string[], "cwd"?: string, "timeoutMs"?: number }`。
- 不接受 raw command string，不暴露 `shell:true`，不提供 PTY、交互式 stdin、daemon/session 或任意环境变量注入。
- backend 固定为 host process / Execa，`shell:false`、stdin 关闭、环境默认不继承完整 host env。
- `cwd` 会绑定 workspace 内目录的 realpath 并在执行前 revalidate，但这仍只约束起始工作目录，不限制子进程访问主机其它路径。
- stdout/stderr 有字节上限并会标记 truncation；超时或取消无法证明整棵进程树已停止时返回 `uncertain`，不得写成 confirmed `cancelled`。
- 该工具标记为 `sideEffect: "process"`，风险等级必须是 `dangerous-host-access`；production gate 已放开 `process`（不再 `deny`），执行前仍需 `dangerous-host-access` 权限 + on-risk 审批。
- `--allow-node-exec` 隐含 `dangerous-host-access` permission profile，与更低 tier 的 `--sandbox` 冲突（`allow_node_exec_sandbox_conflict`）；它只负责注册，执行仍需人工审批。fake/scripted 预览不接受该 flag。

`node_exec` 的注册只表示 backend contract、Execa adapter、tool schema、intent binding 与审批闭环已就绪；它不改变 host process 的安全边界，也不允许文档、UI 或用户提示宣称 OS sandbox。

### 5.3 默认允许条件

默认配置下，host process **只有同时满足以下条件才允许执行**：

1. 当前 surface 持续展示 degraded sandbox 状态，明确 `backend=host` 且 `OS isolation=unavailable`；
2. 本次 immutable canonical intent 经过 `dangerous-host-access` 风险审批；
3. 执行前 intent hash 复核通过，审批覆盖的命令、argv、cwd、环境变化、工具/backend 版本均未改变；
4. `executionStarted` 已持久化并通过 durability barrier；
5. timeout、输出上限、环境 allowlist、stdin 默认关闭、AbortSignal 和进程树取消策略已经建立。

`Approval mode: never` 的含义是拒绝所有需要审批的 host process，不是自动批准。非 TTY 环境无法取得所需审批时默认拒绝，除非未来存在独立设计、明确授予且可审计的预授权机制。

### 5.4 “持续降级提示”的最低要求

提示不能只藏在安装文档、首次启动确认或 debug 日志中。后续实现至少应满足：

- TUI：host backend 可用或执行期间显示常驻 degraded 状态；审批对话框再次显示完整风险；
- plain/headless：每次准备执行 host process 时向 stderr 输出降级摘要，不污染机器协议 stdout；
- JSON/JSONL：通过版本化、可机器读取的安全状态/审批事件表达 backend 与 isolation，不把人类 warning 混入 stdout；
- app-server：在 capability/事件中暴露 backend 与 isolation 状态，由授权客户端渲染；服务端仍负责拒绝缺失审批的请求；
- journal/审计记录：保存实际 backend、isolation level、policy revision、approval 与 intent hash。

最低文案语义必须等价于：

```text
Execution backend: host
OS isolation: unavailable
Policy and approval are active, but this is not an OS sandbox.
```

可以本地化和补充命令详情，但不得弱化“子进程可访问主机与网络”的事实，也不得使用无条件的 “sandboxed”“workspace isolated” 或 “safe execution”。

## 6. 未来 native sandbox backend

Native helper 只能作为版本化 `ExecutionBackend` 接入，不能成为散落在 ToolRouter、CLI 或各工具中的特例。接入前必须定义并验证：

- helper 身份、版本、来源、签名/完整性和更新策略；
- 平台及架构支持矩阵；
- 文件系统、网络、进程派生、系统调用、环境和凭据的逐项能力；
- 主进程与 helper 的协议 schema、消息大小、timeout、取消和崩溃语义；
- backend revision 如何进入 StepSnapshot、canonical intent、approval 和 durable record；
- helper 不可用、握手失败、版本不兼容、能力不足和运行中崩溃的 fail-closed 行为；
- 与 host backend 分离的集成、逃逸、故障注入和发布测试。

“native”本身不等于“安全”。只有经过运行时能力握手并在目标平台验证的具体能力才可对外声明。例如 helper 只隔离文件系统但不隔离网络时，UI 必须分别显示，不得概括为完全 sandbox。

### 显式 native 要求

当用户、受信任配置或调用协议显式要求 native isolation 时：

```text
requested backend = native
helper unavailable / incompatible / insufficient capability
→ 拒绝执行
→ 返回可审计错误
→ 不回退到 host
```

即使 host process 已可获得 `dangerous-host-access` 审批，也不能覆盖这条规则；改变 backend 会改变安全语义和 canonical intent，必须由用户另行明确选择。

## 7. Policy、Approval 与 Isolation 的关系

三者解决不同问题：

| 机制 | 回答的问题 | 不能回答的问题 |
| --- | --- | --- |
| Policy | 按配置和风险规则，这个 intent 是否允许、拒绝或需要审批？ | 恶意代码在 OS 层能否越界？ |
| Approval | 用户是否同意执行当前展示且 hash 绑定的 intent？ | 执行代码是否只做它声称的事情？ |
| OS isolation | OS 是否强制限制进程可访问的资源？ | 用户是否希望执行该业务操作？ |

因此：

- 有 policy/approval、没有 isolation：仍是经授权的 host execution；
- 有 isolation、没有 policy/approval：仍可能执行用户不希望的破坏性 workspace 操作；
- 自有 file backend 的逻辑限制：不扩展到 host process；
- UI 必须分别展示 permission profile、approval 状态、execution backend 和 isolation level。

## 8. Backend 选择与 Fail-closed 规则

| 条件 | 结果 |
| --- | --- |
| `workspace-write` 文件操作，且自有 backend 的路径/intent/持久化检查全部通过 | 可由自有 file backend 执行；不得声称 OS sandbox |
| 自有 file backend 检测到路径逃逸、symlink/junction、用于内容读取或修改的 hard-link alias、realpath 变化、preimage 冲突或无法复检 | 拒绝或重新审批，不回退 host process |
| 请求执行真实进程，降级提示不可呈现 | 拒绝 |
| 请求执行真实进程，缺少有效 `dangerous-host-access` 审批 | 拒绝 |
| 非 TTY 请求需要交互审批且无明确预授权 | 拒绝 |
| 用户未要求 native，且 host 的提示、审批和安全基础全部满足 | 可按 host backend 执行，并持续标记 degraded |
| 用户显式要求 native，但 helper 缺失/不兼容 | 拒绝，不回退 host |
| 用户显式要求某项 native 能力，但 helper 只提供部分隔离 | 拒绝，不能用较弱能力替代 |
| backend 在审批后发生变化 | 原审批失效，重新生成 intent 并审批 |
| 执行开始后 backend 状态不确定或取消无法确认 | terminal output 为 `uncertain`，不得自动重试 |

## 9. 配置与接口约束

后续配置和公共协议必须避免含糊的单一 `sandbox: true/false`。至少应能表达：

- requested backend：`file`、`host` 或未来 `native`；
- resolved backend 与 backend revision；
- isolation capabilities：文件系统、网络、进程等逐项状态；
- permission profile 与 approval requirement；
- degraded reason；
- 是否允许回退。显式 native isolation 的回退必须固定为不允许。

项目仓库中的不可信配置不得：

- 把 backend 从 native 降为 host；
- 授予 `dangerous-host-access`；
- 关闭 degraded 提示或审批；
- 改写 shell path、敏感环境注入或 helper 来源；
- 把逻辑 file backend 宣称为 OS isolation。

## 10. 阶段门槛与验证

### 阶段 0

- 接受 [ADR-0011](./adr/ADR-0011-node-only-sandbox-boundary.md)。
- 对三类 backend、降级文案、fail-closed 规则和平台差异完成评审。
- 通过 Execa process tree、Windows shell/argv、Patch path/symlink/preimage spike 验证设计可行性；此时不代表产品工具已实现。

### 阶段 2

- 仅运行内存虚拟文件系统和无副作用 fake tool。
- 不得用 fake tool 的“workspace 限制”对外宣称真实 sandbox 能力。

### 阶段 3

真实 file/process 工具启用前，必须先完成路线图列出的 journal barrier、lock/fencing、uncertain recovery、artifact、state directory、policy、approval、canonical intent 和取消树门槛。随后至少验证：

- traversal、symlink/hard-link escape、preimage 和审批后 intent 变化；
- 当时已经存在的开发预览 exec/plain surface 在 host 执行前持续展示降级状态；
- 缺少 `dangerous-host-access` 审批时拒绝；
- timeout、输出上限、POSIX/Windows process tree kill；
- 取消无法确认时记录 `uncertain`；
- backend 变化导致审批失效；
- native 被显式请求但 helper 不可用时 fail closed 的契约测试，即使 helper 尚未交付也应固定调用方语义。

### 阶段 5 及后续 Surface

TUI、正式 JSONL 和 app-server 在阶段 5 分别交付。每个新 surface 在允许其暴露 host execution 之前，都必须新增对应的 backend/isolation 状态、审批、stderr/stdout 隔离或协议 fixture 测试；不得把尚未存在的 surface 设为阶段 3 退出前置。

### 阶段 8～9

- 1.0 前复审所有 UI/文档，不得把 host execution 描述成 sandbox。
- 引入 native helper 前新增独立 ADR、威胁模型增量和逐平台逃逸测试；只有证据通过后才升级 capability 声明。

## 11. 不承诺事项

Nexora 首版不承诺：

- host process 无法访问 workspace 外文件或网络；
- `shell:false`、`cwd`、环境 allowlist、timeout 或 approval 构成 OS sandbox；
- 自有 file backend 能抵御同一用户下恶意进程的全部 TOCTOU；
- 子进程在所有平台和所有派生方式下都能被确定终止；
- native helper 已存在、已安装或可在任意平台使用。

发现产品行为或文案与本节冲突时，应视为发布阻塞问题，而不是文案优化项。
