# Nexora Durability Contract

> 状态：Accepted。六格 process-crash 与 fail-closed contract 已验证；macOS + APFS 已取得 `os-crash` 档（ADR-0057：libuv `uv__fs_fsync` 在 darwin 上发 `F_FULLFSYNC` 的源码级证据 + SIGKILL 注入 harness），Linux/Windows 保持 `process-crash`。真实副作用门槛仍按 ADR-0031 独立决策，不因 os-crash 档自动放开 `process`/`network`。
>
> 本文受 [ROADMAP.md](./ROADMAP.md) 和 [TECHNICAL_DESIGN.md](./TECHNICAL_DESIGN.md) 约束。它定义可对外依赖的持久性语义与验收标准，不包含生产实现。

## 1. 目的与范围

本契约覆盖 Nexora canonical journal、segment、manifest、artifact、Thread exclusive lock/fencing，以及由 journal 派生的 SQLite 投影。目标不是宣称所有存储设备上的绝对持久性，而是明确：

1. `barrier` 成功究竟证明了什么；
2. 哪些平台与文件系统可以启用真实副作用；
3. crash 位于 append、sync、rename 或目录项提交的任一窗口时如何恢复；
4. 无法证明语义时如何 fail closed；
5. 阶段 0、3、4 分别交付什么。

本契约不提供外部副作用的 exactly-once 保证。副作用已发生但 terminal output 未持久化时，结果只能是 `uncertain`，不得自动重试。

## 2. 规范用语与术语

本文中的“必须”“不得”“仅允许”是强制要求。

- **persist**：将一个或多个完整 record 按顺序写入当前 journal 文件；不代表已达到稳定介质。
- **文件级 sync**：对已打开文件句柄执行平台提供的 `fsync`、`fdatasync` 或经 spike 证明等价的同步原语。所选原语必须覆盖该操作依赖的数据与文件元数据。
- **目录 sync**：对包含新建或 rename 后目录项的父目录执行经 spike 证明有效的同步原语。
- **barrier**：等待此前所有 append 完成，并对当前 journal 文件执行文件级 sync；只有全部步骤成功后才返回 acknowledgment。
- **durable record**：在进程运行期间，其所在 journal 前缀已收到成功 barrier acknowledgment 的 record。该 acknowledgment 是崩溃后必须恢复的下界，不是磁盘上可见记录的精确上界。
- **recovered valid prefix**：恢复时按 manifest、sequence、checksum 与完整行规则，从磁盘得到的最大连续有效 journal 前缀；它可以包含调用方在崩溃前尚未收到 barrier acknowledgment 的额外完整 record。
- **durable artifact**：artifact 内容已同步、以原子 rename 发布，且发布后的父目录项已按支持矩阵要求同步。
- **terminal writer failure**：writer 遇到无法继续证明顺序或持久性的错误后进入的粘滞失败状态。
- **真实副作用**：任何 write、process、network 或其他可能修改工作区、主机或外部系统的行为。
- **ephemeral 降级**：不创建可恢复会话，只运行被明确分类并由 policy 验证为无外部 mutation 的 `none`/只读操作；不得执行 write、process 或 network 副作用。
- **支持矩阵**：由阶段 0 spike 记录并由 CI/平台测试持续验证的 `OS + Node 版本 + 文件系统/挂载类型 + 同步/rename/fencing 能力` 组合。

Node stream 的 `flush`、`finish`、`close`，以及“write Promise 已完成”都不是文件级 sync，不能满足 barrier。

## 3. 核心不变量

1. 每个 Thread 同时最多有一个持有有效 fencing generation 的 writer；从每次 ownership 校验开始到对应 append write、barrier sync 或 publication 完成，takeover 都不得并发完成。
2. record sequence 连续；writer 不得确认包含空洞、重复或乱序 record 的 barrier。
3. barrier 只能覆盖调用开始前已经进入同一 writer 有序队列的 record。
4. barrier 成功后，在该支持矩阵声明覆盖的故障模型内，所有被覆盖 record 必须出现在 recovered valid prefix 中；恢复也可以观察到更高 sequence 的额外完整 record。
5. acknowledgment 集合只存在于崩溃前的调用方状态中；恢复不得声称能够精确区分“已写入并落盘但 acknowledgment 尚未返回”的完整 record。
6. 任何 append、文件 sync、目录 sync、rename、lock/fencing 校验失败都不得被报告为成功。
7. artifact 必须遵循 `artifact durable → journal reference append → journal barrier`；journal 不得先持久化悬空引用。
8. 运行期间 SQLite 只投影已经 journal barrier-confirmed 的 sequence；恢复后可以从 recovered valid prefix 重建，但任何时候都不得成为事实源或领先该前缀。
9. 中间损坏不得通过跳过 record、猜测内容或截断到损坏点之后来继续运行。
10. 状态未知的副作用不得自动重放；额外恢复出的 `executionStarted` 也必须保守地进入 `uncertain` 语义。
11. 对同步、rename 或 fencing 语义无法证明的组合，真实副作用默认 fail closed；不得静默降低 durability level。

## 4. 故障模型与承诺边界

| 类别 | 典型故障 | barrier 成功后的承诺 | 恢复要求 |
| --- | --- | --- | --- |
| 进程崩溃 | 未捕获异常、abort、`SIGKILL`、进程被强制结束 | 在所有支持矩阵组合中，被确认的 journal 前缀必须可恢复 | 丢弃尾部半行；接受磁盘上的最大连续有效前缀。该前缀可以包含尚未向调用方返回 acknowledgment 的额外完整 record，状态机必须保守处理 |
| OS 崩溃 | kernel panic、系统重启、宿主机崩溃 | 仅在文件 sync、目录 sync、原子 rename 语义均经 spike 证明的组合中承诺 | 重启后 manifest、segment、artifact 引用必须形成自洽的已确认前缀 |
| 断电/控制器故障 | 瞬时掉电、磁盘写缓存、控制器谎报完成、设备固件故障 | 仅对支持矩阵明确列为已验证且存储栈兑现同步语义的组合承诺；不作跨设备绝对保证 | 未列入矩阵即视为不可证明，不得启用真实副作用模式 |
| 已验证的本地文件系统 | 本机受支持文件系统和挂载方式 | 按该矩阵条目声明的进程/OS/断电级别承诺 | capability probe 与实际 state 目录必须处于同一文件系统和等价挂载语义 |
| 网络或不可验证文件系统 | NFS/SMB/FUSE/云盘/同步盘、未知 mount、容器透传卷、无法可靠识别的文件系统 | 默认不承诺 sync、rename、lock/fencing 的组合语义 | 真实副作用 fail closed；仅允许显式选择的无副作用 ephemeral 降级 |

“本地路径”不等于“本地文件系统”。路径位于网络挂载、用户态文件系统、同步盘或无法验证的虚拟卷时，必须按网络/不可验证文件系统处理。

支持矩阵必须明确列出承诺等级，不能用“best effort”代替结论。某个平台只能证明进程崩溃而不能证明 OS 崩溃或断电时，真实副作用是否可启用必须由阶段 0 ADR 明确决定；在 ADR-0031 Accepted 前默认不启用。

## 5. Barrier 契约

### 5.1 成功条件

对 sequence `N` 的 barrier 只有在以下条件全部成立时才能成功：

1. writer 已进入 takeover 不能并发完成的 mutation critical section，并在其中确认仍持有该 Thread 的 exclusive lock，且 fencing generation 与 writer 创建时一致；
2. writer 在同一 critical section 内确认有序队列中不晚于该 barrier 的 record 已全部编码为完整 JSONL 行并按 sequence 写入当前文件；
3. 未发生 short write、编码失败、队列丢失或先前 I/O 错误；
4. 对当前 journal 文件执行文件级 sync 并成功返回；
5. 若本批操作引入了必须持久化的新目录项，则相应父目录 sync 已成功；
6. acknowledgment 明确携带已确认的最高连续 sequence `N`，随后才退出 mutation critical section。

barrier 不得由以下操作代替：

- stream `flush`、`finish`、`end` 或 `close`；
- 仅等待 append callback/Promise；
- 仅同步 SQLite、日志文件或 manifest；
- 定时器等待；
- 操作系统页面缓存中的可见性检查。

### 5.2 并发与 acknowledgment

- `persist`、`barrier`、rotation 与 shutdown 必须经过同一个单 writer 有序队列。
- 多个 barrier 可以合并为一次文件级 sync，但每个 acknowledgment 只能覆盖该次 sync 前已完成的最高连续 sequence。
- 后加入队列的 record 不得被较早 barrier 的 acknowledgment 隐式覆盖。
- shutdown 只有在停止接受新 append、完成队列中所有要求提交的 record、成功执行最终 barrier 后才能报告 clean shutdown。
- barrier 超时不能当作成功；结果未知时 writer 进入 terminal failure。

## 6. 新建、rotation、manifest 与父目录同步

父目录 sync 是提交目录项的一部分，不是可选性能优化。以下操作必须遵循对应顺序。

### 6.1 首次创建

首次创建 state、Thread、journal、segment、manifest 或 artifact 目录/文件时：

1. 创建目标；
2. 对需要持久化内容的文件执行文件级 sync；
3. 对包含新目录项的直接父目录执行目录 sync；
4. 若新建了多级目录，每一级新目录的父目录项都必须从内向外完成必要的目录 sync；
5. 仅在上述步骤成功后确认首次创建完成。

如果平台不允许或不能证明目录 sync，不能声称首次创建在 OS 崩溃或断电后 durable。

### 6.2 Segment rotation

完整 rotation 的提交顺序必须是：

1. writer 验证 lock ownership 与 fencing generation，并进入 takeover 不能并发完成的 publication critical section；
2. 停止向旧 segment 分配新 record；
3. 对旧 segment 执行 barrier，固定其最高 sequence；
4. 创建新 segment，写入并同步其初始有效内容；
5. 同步新 segment 所在父目录，确保新目录项 durable；
6. 生成只引用 durable segment 的新 manifest 临时文件；
7. 同步 manifest 临时文件；
8. 在发布前再次校验 lock ownership 与 fencing generation；
9. 在同一目录内原子 rename 临时文件为正式 manifest；
10. 同步 manifest 父目录；该步骤成功后，新 manifest 成为可恢复事实，即使 rotation acknowledgment 尚未返回；
11. 返回 rotation acknowledgment 后退出 publication critical section。

如果实现无法保证 takeover 在 publication critical section 内不会完成，或无法阻止旧 generation 进入 rename，当前存储组合不支持自动 takeover，必须 fail closed。

rename 前失败时，旧 manifest 仍是恢复基线。rename 后但 acknowledgment 前崩溃时，恢复接受存储栈最终呈现且通过 checksum、generation、sequence 与引用完整性校验的 manifest；它可以是旧版本或新版本，取决于已经验证的 rename/directory-sync 故障语义。新 manifest 只引用已 durable 对象，因此像 record barrier 一样，acknowledgment 是必须恢复的下界而不是精确提交上界。任何错误仍使当前 writer 进入 terminal failure，但不得声称能够回滚已经发布的新 manifest。

### 6.3 Manifest 更新

- manifest 更新必须使用“持有 publication critical section → 同目录临时文件 → 临时文件 sync → 发布前 fencing 校验 → 原子 rename → 父目录 sync → acknowledgment”。
- rename 必须经 spike 证明不会暴露部分文件，并且同一目标路径替换语义符合支持矩阵。
- 父目录 sync 成功后，新的有效 manifest 是可恢复事实；acknowledgment 尚未返回不要求恢复回退到旧 manifest。
- manifest 不得引用尚未 durable 的 segment 或 artifact。
- manifest checksum、generation、引用范围或 sequence 边界不合法时 fail closed。

### 6.4 Artifact rename

- artifact 临时文件与最终文件必须位于经 spike 证明支持原子 rename 的同一文件系统；需要原子性时必须位于同一目录。
- 发布顺序是“写临时文件 → 文件级 sync → 原子 rename → 最终文件父目录 sync”。
- rename 后父目录 sync 成功前，artifact 不得被称为 durable，journal 不得写入其引用。
- 若目标已存在，只有在内容 hash 与大小均匹配并验证为同一 artifact 时才可复用；冲突必须 fail closed。

## 7. Artifact 与 Journal 的提交协议

每个 artifact 引用必须执行：

```text
artifact 临时内容完整写入
→ artifact 文件级 sync
→ 原子 rename 到最终名称
→ artifact 父目录 sync
→ journal append 引用（包含 hash、大小、标识）
→ journal 文件级 barrier
→ 才可向调用者确认引用已提交
```

故障窗口的恢复结果：

| 崩溃窗口 | 恢复结果 |
| --- | --- |
| artifact durable 之前 | 不得存在已确认 journal 引用；临时文件可清理 |
| artifact durable 之后、journal 引用 append 之前 | 允许形成 orphan；启动扫描识别，按保留策略清理 |
| journal 引用 append 之后、journal barrier acknowledgment 返回之前 | 若引用行不完整则丢弃；若它进入 recovered valid prefix 则保留。由于 artifact 已先 durable，两种结果都安全，且调用方不得假设崩溃后能精确重建 acknowledgment 状态 |
| journal barrier 之后 | artifact 与引用必须同时可恢复；缺失或 hash/大小不符时视为中间损坏并 fail closed |

不得用“先写引用，随后补 artifact”的方式缩短窗口。orphan 是可回收容量问题；durable journal 中的悬空引用是完整性故障。

## 8. Lock、Fencing 与 Writer 失败

### 8.1 写入前置条件

每次 append、barrier、rotation、manifest 提交和 artifact journal-reference 提交都必须在 takeover 不能并发完成的 mutation critical section 内执行。writer 必须先进入该 critical section，再验证：

- exclusive lock 仍由当前 owner 持有；
- owner token 匹配；
- fencing generation 未变化且未落后；
- lock backend 没有返回未知或不可验证状态。

critical section 必须持续到对应 append write、文件/目录 sync、rename 和 acknowledgment 所需步骤完成。可接受实现包括整个 writer 生命周期持有且进程暂停时不会被窃取的 OS exclusive lock，或经 spike 证明等价的操作级原子协议；仅在操作前读 token 不可接受。Heartbeat 只能用于诊断，不能单独授权 takeover。

lock acquisition、续持、critical section、校验或 fencing 任一步失败时：

1. 当前 writer 立即进入 terminal writer failure；
2. 拒绝所有后续 append、barrier 与 acknowledgment；
3. 禁止启动新的真实副作用；
4. 已经开始但无法确认结果的副作用按 `uncertain` 处理；
5. 不得通过删除 lock 文件或仅比较 PID 自动接管。

旧 owner 暂停后恢复时，必须无法与新 owner 并发 append、barrier、rename manifest 或提交 artifact reference。Takeover 不得穿过任何 mutation/publication critical section；若采用 writer-lifetime OS lock，旧进程仍持锁时禁止 takeover。若目标平台无法证明这些语义，取消自动 stale takeover，要求在确认原 owner 已停止后显式 repair，并在 repair 前 fail closed。

### 8.2 Terminal writer failure

以下任一情况必须触发粘滞的 terminal writer failure：

- append、short write、文件 sync、目录 sync、rename 或 close 的错误影响提交结论；
- barrier 超时或结果未知；
- lock/fencing 校验失败；
- record sequence、checksum、segment 边界或 manifest 不变量被破坏；
- artifact 已被 journal 引用但无法验证；
- writer 内部队列丢失、越界或无法证明顺序。

进入该状态后不得在同一 writer 上重试并继续确认后续 sequence。Thread 必须停止写入和真实副作用，转入故障/人工恢复路径。进程只有在重新打开存储、完成完整性检查并重新取得有效 fencing generation 后，才能创建新的 writer。

## 9. 损坏与恢复

### 9.1 可自动处理的尾部问题

仅当损坏严格位于最后一个有效、连续、checksum 正确的 record 之后时，恢复可以：

- 丢弃尾部半行；
- 清理未被 recovered valid prefix 引用的临时文件或 orphan artifact。

恢复必须保留磁盘上的最大连续有效前缀。该前缀不得短于任何已成功 acknowledgment 的 barrier，但可以包含调用方尚未观察到 acknowledgment 的额外完整 record；崩溃后无法也不得尝试重建精确的 acknowledgment 集合。

### 9.2 必须 fail closed 的中间损坏

出现以下任一情况时必须停止恢复：

- 有效 record 之间出现无法解析的行；
- checksum 不匹配；
- sequence 空洞、重复或回退；
- manifest 引用缺失/非法 segment；
- durable journal 引用的 artifact 缺失或 hash/大小不匹配；
- SQLite watermark 大于 journal 可证明的有效 sequence；
- 无法确定损坏是尾部还是中间位置。

不得跳过损坏继续 replay，不得以 SQLite 补写 journal，不得自动覆盖原数据。repair 工具必须保留原始证据，并要求显式人工操作。

## 10. Uncertain Side Effect

真实副作用只能在 `tool.executionStarted` 已通过 journal barrier 后启动。若恢复时发现该 record 没有匹配的 terminal output：

1. 将原调用判定为 `uncertain`；
2. 不自动重试、补执行或假设失败；
3. 原 Turn 进入 `recoverable/interrupted`；
4. 提示用户检查工作区、进程或外部系统；
5. 用户决定继续时创建关联的新 Turn。

如果 writer 已 terminal failure，导致系统无法可靠写入 `uncertain` output，则 Thread 保持 fail closed，不得为了记录状态而绕过 durability。可在成功 repair、重新取得 lock/fencing 并建立新 writer 后提交恢复记录。

## 11. SQLite 投影不得领先 Journal

JSONL journal 是唯一事实源。严格顺序为：

```text
journal append
→ journal barrier 成功并返回最高连续 sequence N
→ SQLite transaction 投影不超过 N 的 records
→ 在同一 transaction 更新 projection watermark ≤ N
```

强制要求：

- 正常运行期间，未收到 barrier acknowledgment 的 record 不得进入 SQLite。
- 崩溃恢复后，SQLite 可以从 recovered valid prefix 重建或继续投影；额外恢复出的完整 record 由领域 reducer 按保守恢复语义处理。
- SQLite transaction 失败不能回滚已经 durable 的 journal；后续从 watermark 重放。
- 对外读取不得暴露 watermark 之后的投影行。
- 启动时若 SQLite watermark 或任一投影行领先 recovered valid prefix，SQLite 整体视为不可信：停止提供该投影，备份诊断后从 journal 重建；不得反向修复 journal。
- 删除 SQLite、WAL、SHM 后必须能仅凭 journal 与 artifact 重建。
- SQLite 自身的 sync/WAL 设置不能替代 journal barrier。

## 12. 无法证明语义时的降级规则

启动真实副作用前必须对实际 state 目录所在存储执行 capability 判定，并匹配一个已批准的支持矩阵条目。下列任一情况都必须拒绝真实副作用：

- 文件系统或挂载类型未知；
- 目录 sync 不支持、返回结果不可解释或未经 spike 验证；
- rename 原子性、替换语义或 crash 后结果不可证明；
- exclusive lock 或 fencing 无法覆盖实际存储；
- state 目录与临时/最终文件跨文件系统；
- capability probe 与实际路径不处于等价存储栈；
- 用户配置试图跳过必须的 sync 或 fencing。

允许的唯一降级是用户可见、显式选择的无副作用 ephemeral 模式。该模式：

- 不承诺 resume 或 crash recovery；
- 不执行 write、process、network 工具；
- 不得把内存记录、stream flush 或弱持久化描述为 durable；
- 不得在运行中静默升级为真实副作用模式。

## 13. 分阶段交付边界

### 阶段 0：定义与 Spike

阶段 0 只交付契约、ADR、测试探针和可丢弃的 spike 证据，不交付 production journal writer。已完成：

- 六格验证文件 sync、目录 sync capability 和同目录 rename 的 process-crash 行为；
- 验证首次创建、artifact 发布、journal reference 和简化 manifest 更新的关键 process-crash 窗口；
- 验证 Thread 原子 acquisition、generation、append/barrier ownership、人工 repair 和 sticky failure；
- 产出明确结论：当前无 OS-crash/断电支持组合，全部真实副作用 fail closed；
- 验证目录 sync unsupported 等不可证明能力不会静默提交 artifact reference/patch；
- 按该保守矩阵接受 ADR-0031。

完整 segment rotation、production manifest publication critical section、旧 owner publication、uncertain recovery、SQLite rebuild 和实际 mount capability 属阶段 3/4 实现门槛。

### 阶段 3：最小生产实现

在首次启用真实 file/process 副作用之前，阶段 3 至少实现：

- 单 writer、有界队列、文件级 barrier 与 terminal failure 传播；
- 最小可靠 Thread exclusive lock/fencing enforcement；
- `executionStarted → barrier → execute → terminal output → barrier`；
- 最小 artifact durable commit，严格执行 artifact 先于 journal 引用；
- uncertain recovery、容量保护和 orphan 启动扫描；
- 对不在支持矩阵中的真实副作用 fail closed。

阶段 3 可以只实现满足当前使用范围的最小 journal 物理布局。若提前引入 rotation 或 manifest，必须完整遵守本文契约，不能实现弱化版本。

### 阶段 4：完整化

阶段 4 完成：

- manifest + 有界 segments、rotation、checksum、归档；
- persist/barrier/shutdown acknowledgment 的完整生命周期；
- heartbeat、stale takeover 或 fail-closed repair UX、诊断与崩溃清理；
- artifact 引用追踪、完整 GC、retention、归档与长期配额；
- SQLite projection worker、watermark、migration、删除后重建；
- 中间损坏、manifest/segment 损坏、悬空引用和所有 barrier 窗口的恢复测试。

阶段 4 是长期运行与完整恢复能力的交付阶段，不得反向削弱阶段 3 在真实副作用前已经要求的最小 durability 门槛。

## 14. Spike 与验收测试

### 14.1 必测故障窗口

测试必须在独立子进程中对每个步骤“之前/之后”注入强制退出，并重新启动验证磁盘状态：

- journal append、文件级 barrier；
- 首次文件/目录创建及父目录 sync；
- 旧 segment barrier、新 segment 创建、rotation 切换；
- manifest 临时文件 sync、rename、父目录 sync；
- artifact 文件 sync、rename、父目录 sync；
- journal artifact reference append、reference barrier；
- `executionStarted` barrier、副作用、terminal output barrier；
- SQLite transaction 与 watermark 更新；
- lock takeover 前后以及旧 owner 恢复。

### 14.2 断言

每个支持矩阵条目至少必须证明：

1. 已确认 record 不丢失；恢复结果允许包含尚未返回 acknowledgment 的额外完整 record，且领域状态机对这些 record 采用保守恢复语义；
2. journal 恢复结果始终是最大连续有效前缀；
3. manifest 只引用 durable segment；
4. durable journal 不出现悬空 artifact 引用；
5. orphan 可识别，且不会被误当作已引用数据；
6. 旧 fencing owner 不能与新 owner 并发 append、barrier、rename manifest 或提交 artifact reference，takeover 不能穿过任何 mutation/publication critical section；
7. 任一 sync/rename/lock 错误都会产生 terminal failure，后续 acknowledgment 全部失败；
8. 中间损坏停止恢复，尾部半行按规则截断；
9. SQLite watermark 永不大于 recovered valid prefix 的最高 sequence；
10. 未知/网络/不可验证文件系统上的真实副作用请求被拒绝，ephemeral 模式不执行 mutation。

### 14.3 证据要求

每个支持矩阵条目必须记录：

- OS 与版本、Node 版本；
- 文件系统、挂载类型与相关选项；
- 使用的文件 sync、目录 sync、rename、lock/fencing 原语；
- 原语的官方语义依据；
- 自动化测试结果与无法自动化部分的复现实验；
- 明确支持的故障等级和已知限制。

仅有 API 存在、调用成功或单次 happy-path 测试，不足以证明支持。

## 15. ADR-0031 接受与实现门槛

### 阶段 0 决策接受门槛（已满足）

ADR-0031 按“当前所有目标组合对真实副作用 fail closed”的保守分支接受，阶段 0 证据仅证明：

1. 六格 process-crash harness 能恢复最大连续 journal 前缀并拒绝中间损坏；
2. barrier 使用文件级 sync，不依赖 stream flush；
3. artifact temp/sync/rename、journal reference 顺序和目录 sync unsupported 的拒绝分支已通过 fault injection；
4. lock acquisition、generation、人工 repair、append/barrier ownership 与 sticky failure 六格通过；
5. 没有任何 OS-crash/断电支持组合，因此当前所有 write/process/network 副作用明确 fail closed。

接受 ADR 表示故障模型、顺序和保守产品边界已确定，不表示 production writer、rotation、SQLite rebuild 或副作用恢复已经实现。

### 阶段 3/4 实现门槛（尚未满足）

启用真实副作用或宣称长期恢复前仍必须：

1. 首次创建、完整 rotation、segment、manifest/artifact publication 的父目录同步在实际 production writer 中通过全部 fault window；
2. 旧 owner 无法与新 owner 并发 append/barrier/publication，takeover 不能穿过任何 mutation critical section；
3. terminal writer failure 与 `executionStarted` 无 terminal output 的 uncertain recovery 集成测试通过；
4. SQLite 不领先 journal、删除 DB/WAL/SHM 后 rebuild、watermark 与 corruption recovery 通过；
5. 实际 state path 的文件系统/mount capability 能匹配批准矩阵，未知和网络文件系统 fail closed；
6. 至少一个组合取得所要求的 OS-crash 证据，或继续全局禁止真实副作用。
