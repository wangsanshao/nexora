# ADR-0011：Node-only Sandbox 边界

## 状态

Accepted

## 背景

Nexora 计划在阶段 3 提供真实文件与进程副作用，并通过 npm 分发到 macOS、Linux 和 Windows。首版运行时为 Node.js，技术方案明确不在 1.0 内自研 native OS sandbox；native sandbox helper 属于阶段 9 后续增强。

纯 Node 可以对 Nexora 自己实现的文件操作做 workspace root、realpath、symlink、文件类型、preimage 和大小检查，也可以治理子进程的 argv、cwd、环境、timeout、输出和取消。但 Node 路径 API、policy 和 approval 都不能限制任意子进程直接访问当前用户可访问的主机文件或网络。Git hook、构建脚本、编译器插件和子进程也可能绕过自有 file backend。

如果把 `workspace-write`、`shell:false`、`cwd` 或审批描述为 sandbox，用户会基于错误边界批准高风险操作。另一方面，完全禁止 host process 会使阶段 3 的构建、测试和命令执行目标无法实现。因此需要固定一个诚实、可审查且 fail-closed 的首版边界。

本 ADR 只确定设计和未来实现约束，不表示当前已经实现 file/process 工具或 OS isolation。

## 决策

### 1. 区分三类执行后端

Nexora 必须显式区分：

1. **自有 file backend**
   - 由 Nexora 自己执行文件读取、枚举、搜索和 patch；
   - `workspace-write` 只对该 backend 有意义；
   - 必须实施 workspace/path、realpath、symlink/junction、hard-link alias、文件类型、preimage、metadata 和资源上限检查；对 `nlink > 1` 的 regular file 默认拒绝内容读取和修改，仅允许不读取内容的有界 metadata listing；需要例外时必须走独立的主机文件权限，不能仍标记为 workspace-only；
   - 这些检查是逻辑约束，不得声明为 OS isolation。

2. **host process backend**
   - 在当前用户主机权限域中运行真实进程；
   - 结构化 `program + args[]` 与 raw shell 都属于 host execution；
   - `shell:false` 只减少 shell 注入风险，不减少程序的文件、网络或子进程权限；
   - 所有真实进程均按 `dangerous-host-access` 处理。

3. **未来 native sandbox backend**
   - 作为版本化 `ExecutionBackend` 和独立 helper 接入；
   - 只有运行时版本/能力握手成功且目标平台测试通过后，才可按逐项 capability 声明 OS isolation；
   - native helper 不属于首版已交付能力。

### 2. Policy 和 approval 不等于 OS isolation

Policy 决定 intent 是否允许、拒绝或需要审批；approval 记录用户是否同意当前 hash 绑定的 intent。它们都不能阻止被批准代码执行未预期的主机访问。

所有副作用仍必须经过：

```text
schema
→ versioned canonical intent
→ policy
→ approval
→ executionStarted append + durability barrier
→ selected backend
→ execution
→ terminal output append + durability barrier
```

Backend 身份与 revision 必须进入 StepSnapshot、canonical intent、approval 和 durable record。审批后改变 backend，原审批失效。

### 3. Host process 的默认允许条件

默认情况下，host process 只有在以下条件同时成立时才允许执行：

- 当前 surface 持续显示 `backend=host`、`OS isolation=unavailable` 的 degraded 状态；
- 当前 immutable intent 获得 `dangerous-host-access` 审批；
- 执行前重算 intent hash，命令、argv、cwd、环境变化、policy/backend revision 均与审批一致；
- 阶段 3 的副作用安全基础门槛已经通过；
- `executionStarted` 已持久化并通过 barrier；
- timeout、输出硬上限、环境 allowlist、stdin 默认关闭、取消和进程树处理均已建立。

`Approval mode: never` 表示拒绝需要审批的操作，不是自动批准。非 TTY 环境无法取得所需审批时默认拒绝。

持续降级提示至少应覆盖：TUI 常驻状态及审批对话框、plain/headless 每次执行前的 stderr、机器协议中的结构化 backend/isolation 状态，以及 durable audit record。提示语义必须明确：policy 和 approval 已启用，但当前执行不是 OS sandbox，进程可能访问主机文件和网络。

### 4. 显式 native isolation 必须 fail closed

当用户或受信任调用方显式要求 native isolation，而 helper 缺失、版本不兼容、能力不足或目标平台不受支持时，Nexora 必须拒绝执行并返回可审计错误。

不得静默回退到 host backend；既有 `dangerous-host-access` 审批也不能授权这种回退。若用户愿意改用 host，必须重新明确选择，重新生成 canonical intent 并重新审批。

### 5. 同用户恶意竞态不在首版防御范围

首版不防御同一 OS 用户下其他本地进程的恶意竞态。纯 Node file backend 仍须执行可行的审批前检查和执行前复检；发现 realpath、symlink/junction、hard-link alias、preimage 或 metadata 变化时必须拒绝或重新审批。

该限制必须保留在 Threat Model 和用户可见 known limitations 中。未来 native backend 可以提高此边界，但不能在没有证据时删除该残余风险。

### 6. 文档为规范性边界

具体承诺和威胁映射分别记录在：

- [Sandbox 能力边界](../SANDBOX_BOUNDARY.md)
- [首版威胁模型](../THREAT_MODEL.md)

任何 UI、CLI、协议、配置或发布文案不得与这两份规范冲突，尤其不得把 host execution 或自有 file backend 无条件标记为 `sandboxed`。

## 替代方案

### 方案 A：把 policy、approval 和路径检查称为 sandbox

未采用。该方案无法约束任意 host process，对文件和网络访问给出虚假安全承诺；用户可能因此批准本不会批准的命令。

### 方案 B：首版完全禁止所有真实进程

未采用。Nexora 的 1.0 目标包括执行构建、测试和命令。阶段 3 可以在诚实披露完整主机权限、严格审批、持久化和取消治理下提供 host execution，而不是把功能永久移出范围。

阶段 2 仍采用更严格边界：只允许无真实副作用的 fake tool，不能提前启用 host process。

### 方案 C：在 Node 中实现跨平台自研 OS sandbox

未采用。macOS、Linux 和 Windows 的原生隔离机制、进程模型、网络策略、签名分发和逃逸测试差异显著，超出首版范围；用不完整封装冒充统一隔离会增加风险。

### 方案 D：依赖 Docker、虚拟机或用户预装的外部 sandbox，并把它设为强制前置

未采用作为首版默认。它会显著改变 npm CLI 的安装、性能、挂载、凭据、网络和跨平台体验，也无法假设所有环境可用。未来可以作为独立 ExecutionBackend 评估，但必须有自己的 ADR、能力声明和 fail-closed 语义。

### 方案 E：native 不可用时自动回退 host

未采用。显式请求 native isolation 表示安全要求，而非性能偏好；自动回退会在用户不知情时扩大权限，并使审批绑定的 intent 失真。

## 后果

### 正面影响

- 用户能够区分“经 policy/approval 授权”和“由 OS 强制隔离”。
- `workspace-write` 的含义保持精确，不会错误覆盖 host process。
- Host execution 仍可支持阶段 3 的实际开发任务，但其完整主机权限持续可见并受危险审批约束。
- Backend 身份进入 intent 和持久化记录，审批与审计可以准确复现执行边界。
- 未来 native helper 可以通过同一 ExecutionBackend 抽象接入，不需要绕过 ToolRouter。
- 用户显式安全要求在能力不可用时不会被静默降级。

### 代价

- TUI、headless、JSONL 和 app-server 都必须表达 backend、isolation 和 degraded 状态，增加协议与快照测试成本。
- 每次 host process 的风险披露和审批会增加交互摩擦。
- 在 native helper 交付前，无法向需要强 OS isolation 的用户提供真实进程执行；显式要求该能力时只能拒绝。
- 自有 file backend 需要重复的路径/preimage 复检，但仍保留同用户恶意 TOCTOU 残余风险。
- 三平台进程树取消可能无法确认完全停止，必须暴露 `uncertain`，不能用“成功取消”掩盖不确定性。

### 迁移与运维影响

- 后续不能使用含糊的单一 `sandbox: true/false` 表达配置或协议，应分别记录 requested/resolved backend、backend revision 和逐项 isolation capabilities。
- 项目仓库中的不可信配置不能关闭降级提示、授予 `dangerous-host-access`、改变 helper 来源或把 native 降为 host。
- 引入 native helper 时需要新增 ADR、威胁模型增量、安装/签名方案、三平台能力矩阵和逃逸测试；不能仅修改展示文案。

## 验证

### 阶段 0 设计与 spike

- 安全评审确认自有 file backend、host process、未来 native backend 的边界无重叠或虚假承诺。
- Execa spike 验证 timeout、AbortSignal、stdout/stderr 和 POSIX/Windows process tree 行为，并记录不能确认终止的场景。
- Patch spike 验证编码、换行、symlink、realpath、preimage、临时写入、同步、rename 和 partial apply 语义。
- 降级文案经评审，至少包含 backend 为 host、OS isolation 不可用、policy/approval 不是 OS sandbox 三项事实。

### 阶段 2 契约

- 只有内存虚拟文件系统上的 fake `read_file` 和无副作用 fake tool；测试证明没有真实文件、进程或外部系统副作用。
- 模型 response 未完成时不执行工具；未知工具和无效参数仍产生匹配 terminal output。

### 阶段 3 实现门槛

真实 file/process 工具启用前必须先通过 ROADMAP 的副作用安全基础门槛。随后至少测试：

- path traversal、symlink/junction escape、hard-link alias、Windows 路径和 preimage 冲突；
- approval 后参数、cwd、path、preimage 或 backend 改变导致重新审批/拒绝；
- 缺少持续降级提示或 `dangerous-host-access` 审批时 host execution 被拒绝；
- 阶段 3 当时已存在的开发预览 exec/plain surface 正确表达 backend/isolation 状态，且 stdout 不被人类 warning 污染；
- timeout、输出截断、POSIX/Windows process tree kill；无法确认停止时写 `uncertain` 且不重试；
- 用户显式请求 native、helper 不可用/不兼容/能力不足时 fail closed，且不会触发 host process；
- backend revision 被纳入 canonical intent 和 durable record。

TUI、正式 JSONL 和 app-server 到阶段 5 才交付。每个新 surface 在允许暴露 host execution 前，必须补齐该 surface 的 backend/isolation 状态、审批和协议/快照测试，不作为阶段 3 对尚未存在 surface 的前置要求。

### 发布验证

- 每个 RC 检查 UI、帮助、配置 schema、协议 fixture 和文档，不出现把 host execution 描述为 OS sandbox 的措辞。
- 1.0 安全复审将本文、Threat Model、Sandbox Boundary、实现测试和 known limitations 逐项对照。

## 复审条件

满足以下任一条件时必须复审：

- 开始设计或交付 native sandbox helper、容器 backend、远程执行或虚拟机 backend；
- Host process 的默认允许条件、`dangerous-host-access`、approval mode 或降级提示发生变化；
- 自有 file backend 开始支持 workspace 外访问、硬链接、特殊文件或新的 mutation 类型；
- 项目配置、远程客户端、MCP 或插件获得影响 backend/权限的能力；
- 发现路径逃逸、sandbox 逃逸、审批与实际 backend 不一致、取消后残留进程或用户因提示误解安全边界；
- 支持平台或 Node.js 能力变化，使可验证的 OS isolation 成为现实或使当前控制失效；
- 产品希望使用 `sandboxed`、`isolated`、`safe mode` 等更强用户承诺；
- Threat Model 不再接受“同一用户下其他进程不会恶意竞态”的首版假设；
- 每个 RC 以及 1.0 发布前的最终安全评审。

复审若扩大安全承诺，必须先有实现、逐平台测试和故障证据；不能先改文案再补能力。
