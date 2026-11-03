# ADR-0032：会话数据隐私边界

## 状态

Accepted

## 实施状态

- POSIX：state 目录以 `0700` 创建并在打开时拒绝 group/world 可访问与 symlink；canonical storage 的已知凭据字段在首次落盘前脱敏。
- Windows：生产实现位于 `adapters/persistence/windows-state-acl.ts`，默认在真实 Windows 上启用（测试通过显式 `platform: "win32"` 模拟时仍 fail closed，除非注入钩子）。
  - 当前用户 SID 来自 `whoami /user /fo csv /nh`（进程内缓存）。
  - 加固用 `icacls <path> /inheritance:r /grant:r *<SID>:(OI)(CI)F`（目录）或 `*<SID>:F`（文件），移除继承并只保留当前用户的 FullControl。
  - 校验优先走编译缓存的 C# helper 的 `acl <path>` 子命令（`DirectoryInfo.GetAccessControl`，约 30ms/路径）；helper 不可用时回退到 `powershell.exe` 的 .NET ACL 调用（约 300ms/路径，不使用 cmdlet，避免 runner 上 `Microsoft.PowerShell.Security` 无法加载）：owner 必须是当前用户或其所属组（提权进程创建的对象 owner 是 `BUILTIN\\Administrators`）；所有 ACE 必须是当前用户的 Allow + FullControl，目录 ACE 需带 `ContainerInherit`/`ObjectInherit`，文件 ACE 不带继承标志。发现其他 principal 的 ACE 时先用 `icacls /remove:g` 与 `/remove:d` 清除（最多 3 轮），仍残留才 fail closed。
  - 校验结果按 `path + dev:ino` 记忆化，路径被替换时重新校验；**每次 journal append 不再重复启动子进程**，残余风险是进程存活期间外部改写 ACL 不会被立即发现。
  - 严格模式代价：显式移除 SYSTEM/Administrators 的继承 ACE，系统备份或杀软若需要读取需另行授权。
  - 前端语义：Windows 路径是「加固 + 校验」，因此 `doctor` 等首次触达 state 目录的命令可能收紧既有 ACL（POSIX 仍是只读校验）。
  - 限制：Windows 目录 flush 由编译缓存的 C# helper 提供（ADR-0031 补充），durability capability 仍为 unverified，真实副作用继续被拒绝，无副作用的 journal/投影写入可以工作。

## 背景

Nexora 为恢复 Thread 和继续执行，需要持久化用户提示、模型响应、工具调用与结果、运行状态及 Provider 返回的 opaque state。这些内容可能包含源代码、文件内容、命令输出、个人信息、业务数据和意外粘贴的 secret。与此同时，日志、公开 JSONL、app-server、OpenTelemetry（OTel）和 doctor bundle 面向不同受众，不能因为数据已存在于本地恢复存储，就默认允许它出现在诊断、遥测或公开协议中。

本 ADR 定义 1.0 的隐私边界和必须达到的控制目标，不表示这些控制当前已经实现。实现工作必须通过“验证”一节中的检查后，才能宣称符合本决策。

## 决策

### 数据分类与 audience

会话数据按用途和 audience 分为以下边界：

| 边界 | 主要 audience | 默认允许的内容 |
| --- | --- | --- |
| canonical journal、artifact、SQLite | 当前 OS 用户和 Nexora 恢复流程 | 为恢复与重放所必需的敏感会话内容，受本 ADR 的凭据脱敏、权限、保留和删除规则约束 |
| logs | 本机操作者、日志采集系统 | 运行状态、错误类别、稳定标识符和经过脱敏的诊断元数据；默认不得包含会话正文、工具参数/结果、artifact 内容或 Provider opaque state |
| public JSONL | 调用 CLI 的外部进程及其下游 | 稳定协议事件和最小必要结果；敏感内容不得默认输出 |
| app-server | app-server 客户端及其下游 | 客户端完成请求所需的最小数据；不得把 canonical storage 当作可任意读取的公开 API |
| OTel | telemetry collector、可观测性平台及其操作者 | 指标、时延、状态、错误分类和低基数脱敏属性；不得默认记录提示、响应、工具输入/输出、artifact 或 opaque state |
| doctor bundle | 用户明确交付给支持人员的诊断包 | allowlist 内的配置形状、版本、环境诊断和脱敏日志；不得默认打包 canonical session、数据库、artifact、凭据或 opaque state |
| export | 用户明确选择的接收方 | 仅包含该次导出所声明的范围；导出物自身按敏感数据处理 |

同一数据经过不同边界时必须重新依据目标 audience 做最小化和脱敏，不能以“已经存进 journal/SQLite”为理由传播到其他边界。日志、OTel 和 doctor bundle 不得成为恢复数据的旁路副本。

### Canonical storage 与恢复

- canonical journal、artifact 和 SQLite 可以且必须保存恢复 Thread 所必需的敏感会话内容；缺少这些内容会破坏恢复语义，不能用不可恢复的默认脱敏替代。
- 已知 credential 字段必须在进入 session storage 前强制脱敏或剔除。这里包括由协议或类型明确标识的 API key、OAuth access/refresh token、Authorization header、cookie、密码及等价 credential 字段。
- 自由文本中的 secret 只能做 best-effort 检测与脱敏。实现应覆盖常见 token、私钥和 credential 形态，但不得宣称能够识别任意自由文本 secret，也不得以扫描器替代字段级控制。
- 由 Nexora 管理的 API key 和 OAuth token 不得进入 journal、artifact、SQLite、WAL、SHM、backup、export 或其他 session storage。运行时应从环境变量、OS keychain/credential store 或授权组件按需取得，并尽量缩短内存驻留时间。
- OS keychain/credential store 不可用时，不得默认回退为在 state 目录、配置文件或 session storage 中明文保存凭据。可接受行为是要求用户使用环境注入、重新授权、选择不持久化，或明确终止相关功能。

### Provider opaque state

- Provider opaque state 可能包含服务端游标、缓存标识、恢复 token 或 Provider 未公开结构的数据，一律按敏感会话数据处理。
- opaque state 只用于对应 Thread 的恢复或继续执行，不进入 logs、public JSONL、OTel 或 doctor bundle。
- 默认 export 不包含 opaque state。只有导出格式明确声明用途、接收方能够安全处理、且用户通过敏感输出审批时，才可包含。
- opaque state 与其所属 Thread 使用相同 retention 和 delete 生命周期，不得形成独立的无限期保留副本。

### 本地存储边界

- state 目录必须使用当前用户独享权限创建和打开。POSIX 平台应拒绝 group/world 可访问的目录或文件，并使用等价于目录 `0700`、敏感文件 `0600` 的权限；Windows 必须使用只允许当前用户访问的 ACL，不得依赖 POSIX mode 位的表面兼容。
- state 根目录及敏感路径必须拒绝 symbolic link、junction、reparse point 或等价重定向，不得跟随它们读写 canonical 数据。无法可靠验证路径时必须 fail closed。
- SQLite 主数据库及其 `-wal`、`-shm` 文件、数据库 backup、journal、artifact 和临时恢复文件属于同一敏感边界，必须应用相同权限、路径和生命周期规则。
- backup 不得绕过 retention；artifact 不得因为位于数据库之外而绕过 delete；临时文件和原子替换产生的旧文件不得成为未管理副本。
- export 是新的敏感副本。导出前必须说明范围和目标路径，导出文件应使用用户独享权限，并明确告知其后续 retention/delete 由用户或接收系统负责。
- Thread delete 和 retention 到期必须覆盖 journal、SQLite 行、WAL/SHM 中可管理的相关状态、artifact、backup 中受该策略管理的副本以及 Provider opaque state。实现必须定义崩溃恢复和重试语义，避免部分删除长期残留。
- 删除表示 Nexora 不再保留或提供该数据，不承诺对 SSD、文件系统日志、swap、系统备份、快照或法证恢复执行物理安全擦除。
- 具体的 retention 参数、删除顺序、崩溃收敛与导出格式由 [ADR-0038](./ADR-0038-session-retention-and-deletion.md) 定义。
- `thread search` 是用户显式发起的本地查询，结果包含有界 snippet（user/assistant/reasoning 文本与 tool 名称，不含 tool output、opaque state）；它不是 durable record、不进入 public event stream、不写入日志或 telemetry，也不产生新的持久副本。

### 非 canonical audience 的输出规则

- logs、OTel 和 doctor bundle 采用 allowlist，而不是先收集完整会话再依赖事后 blacklist。错误对象和异常链在输出前也必须经过同一规则，避免 Provider SDK 或工具把请求正文带入错误消息。
- public JSONL 和 app-server 是公开协议边界；字段是否敏感必须在协议设计和评审中显式决定，不能直接序列化内部 session/domain 对象。
- doctor bundle 的生成必须先展示或概述将收集的数据类别，并要求用户确认；bundle 中每个数据源都必须可追溯到 allowlist。
- 任何可能包含敏感会话内容的 public JSONL、app-server 响应/通知、doctor bundle 或其他 public output，必须同时满足：
  1. 用户通过显式敏感输出 flag 请求，默认关闭；
  2. 在实际输出前完成面向本次操作的审批，非交互模式必须有等价的显式授权输入，不得把历史同意无限复用；
  3. 协议或封装元数据带有机器可读的敏感内容标记，使下游能够拒绝、隔离或采取不同 retention；
  4. 输出范围最小化，且已知 credential 字段仍必须强制脱敏。
- 显式 flag 只表达请求，不能替代审批、协议标记或 credential 脱敏。

### 1.0 的静态加密边界与残余风险

Nexora 1.0 不承诺应用层 at-rest encryption。canonical storage 依赖 OS 用户隔离、正确的目录/文件权限或 Windows ACL，以及用户环境中的磁盘加密、备份和终端安全策略。

必须向用户和部署者明确以下残余风险：

- root、Administrator、具有备份权限的主体，以及同一用户上下文中的恶意软件仍可能读取会话数据；
- 未启用全盘加密时，磁盘丢失、离线读取或系统镜像可能暴露数据；
- swap、休眠文件、崩溃转储、文件系统日志、备份和快照可能保留副本；
- 自由文本 secret 的 best-effort 检测存在漏报，也可能产生误报；
- Provider SDK、工具进程、collector 或用户配置的外部日志系统可能在 Nexora 控制边界之外复制数据；
- 逻辑删除不能保证底层介质上的物理不可恢复性；
- 导出或获批的敏感 public output 一旦交给下游，其访问控制和保留行为不再完全由 Nexora 控制。

因此，处理高敏感数据的部署应启用 OS 全盘加密、受控备份、最小权限账户和受信任的 telemetry/工具链；有应用层加密或硬件密钥要求的环境不能把 1.0 的默认本地存储视为满足该要求。

## 替代方案

### 默认不持久化会话正文

未采用。它会使 Thread 无法可靠恢复，并破坏 Nexora 的核心恢复语义。canonical storage 允许保存恢复必需的敏感内容，但必须与公开和诊断 audience 隔离。

### 对所有落盘内容做不可逆脱敏

未采用。对提示、模型响应和工具结果做不可逆脱敏会使重放、恢复和审计语义不完整。已知 credential 字段仍必须强制脱敏，自由文本 secret 使用 best-effort 控制。

### 1.0 内置应用层 at-rest encryption

暂不采用。密钥生成、恢复、轮换、跨平台 keychain、无头环境和备份恢复需要独立设计；不成熟的实现可能造成数据永久丢失或制造虚假安全保证。1.0 明确依赖 OS 用户权限并披露残余风险，而不是暗示已加密。

### keychain 不可用时明文保存凭据

未采用。可用性不足不能成为把受管凭据写入 session storage 或普通配置文件的理由；系统应要求替代的安全注入方式、重新授权或停止相关功能。

### 依赖单一 secret 扫描器保护所有边界

未采用。扫描自由文本无法完备识别 secret，也无法替代类型化 credential 字段的强制剔除、audience allowlist 和协议级敏感标记。

### 将本地访问等同于公开 API 访问

未采用。用户拥有本地文件不表示日志收集器、app-server 客户端、JSONL 下游、telemetry 平台或支持人员拥有相同授权。

## 后果

### 正面影响

- 恢复语义与隐私最小化不再被错误地视为二选一。
- canonical、诊断、遥测、公开协议和导出具有明确且可评审的 audience 边界。
- 已知凭据不会因会话持久化而形成长期副本；keychain 故障不会静默降低为明文保存。
- SQLite 附属文件、artifact、backup、opaque state、export、retention 和 delete 被纳入同一生命周期模型。
- 敏感 public output 需要显式意图、即时审批和机器可读标记，下游可以采取保护措施。
- 1.0 的安全能力和残余风险对用户透明，不会虚构应用层静态加密保证。

### 代价

- 恢复存储、公开协议、诊断和 telemetry 需要不同的序列化投影，不能复用“完整内部对象直出”的捷径。
- 跨平台权限、Windows ACL、链接拒绝、SQLite 附属文件和部分删除恢复需要专门实现与测试。
- secret 扫描器需要维护且仍不完备；过度脱敏可能降低诊断质量。
- 敏感 public output 的 flag 和逐次审批会增加非交互集成复杂度。
- 不提供应用层 at-rest encryption 会使部分受监管或高敏感环境在 1.0 无法采用默认存储方案。
- 默认不导出 opaque state 可能限制跨实现迁移或完整离线复现。

## 验证

以下项目是实现验收条件，而不是对当前代码状态的描述：

- 建立数据流清单，逐项覆盖 canonical journal、artifact、SQLite、`-wal`、`-shm`、backup、logs、public JSONL、app-server、OTel、doctor bundle、export 和 Provider opaque state，并为每项标注 audience、允许字段、retention 与 delete owner。
- 使用带已知 credential 字段和嵌入自由文本 secret 的端到端 fixture，验证 credential 字段不会进入任何 session storage 或 public/diagnostic 输出；验证自由文本扫描的支持范围和已知限制有明确测试。
- 验证受管 API key/OAuth token 在正常运行、崩溃恢复、backup、export 和 doctor bundle 中均不落入 session storage；模拟 keychain 不可用，确认系统不会明文回退。
- 在 Linux/macOS 验证 state 目录和所有敏感文件的用户独享权限及 umask 无关性；在 Windows 验证实际 ACL；对 symlink、junction、reparse point、路径替换竞态和不安全既有目录验证 fail-closed 行为。
- 在 SQLite WAL 模式、checkpoint、backup、崩溃恢复和 artifact 写入场景中检查所有附属与临时文件都处于敏感边界。
- 对 Thread retention 到期和 delete 做集成测试，覆盖 journal、数据库、WAL/SHM 可管理状态、artifact、backup 策略副本和 opaque state；注入中途失败并验证可重试收敛，不宣称物理安全擦除。
- 对 logs、异常链、public JSONL、app-server、OTel attributes/events 和 doctor bundle 做 golden/snapshot 或结构化断言，证明默认输出采用 allowlist 且不包含会话正文、工具内容、artifact、credential 或 opaque state。
- 验证敏感 public output 在缺少 flag、缺少审批或缺少协议敏感标记的任一情况下均被拒绝；获批路径仍应强制 credential 脱敏并保持最小范围。
- 验证默认 export 排除 Provider opaque state；包含 opaque state 的受控路径同时满足范围声明、敏感输出审批和机器可读标记。
- 文档和 CLI/app-server 帮助必须明确 1.0 不提供应用层 at-rest encryption、依赖 OS 用户权限，并列出本 ADR 的主要残余风险。
- 安全评审必须检查 Provider SDK、工具子进程和 telemetry exporter 的边界，记录 Nexora 无法控制的外部复制路径。

## 复审条件

满足以下任一条件时复审本 ADR：

- 计划为 1.x 或后续版本提供应用层 at-rest encryption、用户自带密钥、硬件密钥或企业密钥管理；
- 引入多用户共享 daemon、远程 state、云同步、团队协作或跨账户 Thread 访问；
- app-server、public JSONL、export 或 doctor bundle 新增可承载会话正文、artifact 或 opaque state 的协议面；
- Provider opaque state 的语义改变，或 Provider 要求独立于 Thread 的 retention；
- 新平台无法可靠提供用户独享权限、ACL 或链接安全检查；
- 法规、合同或客户要求安全擦除、可验证删除、数据驻留、独立审计或应用层加密；
- 发生 credential/session 数据泄露、自由文本扫描漏报导致的事件，或发现日志、OTel、backup、WAL/SHM 等旁路副本；
- retention、backup、export 或 delete 模型发生实质变化；
- OS keychain/credential store 支持策略改变，尤其是计划增加任何持久化 fallback。

复审时必须重新绘制数据流和 audience 边界，并以实际实现和测试证据更新决策；不得仅通过文档措辞扩大安全承诺。
