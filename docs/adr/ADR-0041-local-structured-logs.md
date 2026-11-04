# ADR-0041：本地结构化日志与受众脱敏

## 状态

Accepted

阶段 6 在本地 macOS 验收（类型检查、完整普通 Vitest、空缓存离线 pack/install）通过后接受；不据此宣称跨平台或 live API 验收完成。

## 实施状态

已实现 `ports/logger.ts`（Logger/child/级别/空实现）、`domain/log-record.ts`（受众、内容键、凭据形态、保留键、上限）、`application/observability/log-policy.ts`（local-log/otel/doctor-bundle 三套投影）、`adapters/logging/redaction.ts`（按键与按值的脱敏、深度/条目/数组/字符串/整条上限、循环与异常 getter 安全）、`adapters/logging/ndjson-file-logger.ts`（invocation 级文件、0700/0600、单文件上限、按文件数保留、失败静默降级）。

接入点：`runCli` 每次调用创建一个 sink 并记录 invocation 开始/结束/异常；`AgentClient` 绑定 threadId 并记录 turn 生命周期；`AgentTurnRunner` 绑定 stepId 并记录 model request 完成、重试、工具执行与采样失败；retry 层新增 `onRetry` 观察回调，观察者抛错不改变重试行为。

## 背景

在 ADR-0039 之后，公开包仍然没有任何运行时依赖，`scripts/verify-pack.mjs` 断言 `dependencies`/`optionalDependencies` 为空，并用空缓存离线安装验证；设计文档 §16.1 则写着使用 Pino。

日志需求与这条约束正面冲突：Pino 自身及 `pino-std-serializers`、`sonic-boom`、`thread-stream` 等传递依赖会把发布面从"零依赖、离线可装"变成一个需要维护供应链矩阵的包，而本阶段需要的只是"有界、可脱敏、可失败的本地 NDJSON 文件"。

同时，日志是唯一会长期留存、并可能被贴进 issue 的通道。若默认开启且默认记录细节，它会把 prompt、文件正文、工具输出和凭据一起带出边界。

## 决策

### 自带实现，不引入运行时依赖

只使用 `node:fs`/`node:os`/`node:path` 实现 Logger port 与 NDJSON 文件 sink。`verify-pack` 的断言保持不变。

### 默认关闭，显式开启

`NEXORA_LOG_LEVEL` 是唯一开关，默认 `off`，可选 `debug|info|warn|error`；非法值按 `off` 处理。项目配置不能开启、关闭或重定向日志——一个不受信任的仓库不应决定遥测行为。日志目录固定为 `<home>/.nexora/logs`，不与 `stateDir` 混用。

### 每次 invocation 一个文件，有硬上限

文件名 `<时间戳>-<invocationId>.log`，目录 0700、文件 0600，写入 `O_APPEND`。单个文件达到 1 MiB 后**停止写入**而不是轮转：一次 invocation 不应挤掉别人的证据。目录内最多保留 20 个文件，创建时按文件名（时间戳前缀）删除最旧的。目录不存在则按 0700 创建；目录是符号链接、非目录或权限过宽时不写入并记录固定诊断码，不尝试修改用户目录权限。

### 失败只降级，不影响 Agent

所有 sink 错误都被捕获并转换为一个固定诊断码；写入失败后本次 invocation 不再重试写盘。日志从不写 stdout/stderr，也不参与退出码。

### 内容默认不记录，凭据按形态脱敏

内容类键（`prompt`、`text`、`content`、`output`、`patch`、`diff`、`arguments`、`base64`、`images` 等）在任何层级都直接丢弃；凭据类键（`authorization`、`apiKey`、`token`、`secret`、`credential` 等）同样丢弃；普通字符串里的 `Bearer …`、`sk-…`、私钥块和 `data:image/…;base64,…` 被替换为 `[redacted]`。

不记录内容哈希：同一 prompt 的哈希仍能跨 Thread 关联，脱敏目标是不留可关联副本。也不维护"已知 secret 精确匹配"注册表，避免多一个长期持有明文的位置。

上限固定：深度 4、每层 32 个键、数组 24 项、字符串 512 字节、整条记录 8 KiB；超限降级为截断标记，必要时只保留 envelope。错误对象只保留 `name` 与固定 `code`，不保留 message。

### 三种受众共用一套策略

- `local-log`：可带 invocation/thread/turn/step/call id 与全部已脱敏字段，最低 `debug`。
- `otel`：丢弃所有标识符与非白名单字段（高基数会毁掉指标），最低 `info`。
- `doctor-bundle`：只保留 `invocationId`、稳定事件名、级别、白名单操作字段与 `errorCode`，最低 `warn`——bundle 会离开本机，Token 级标识不应随之离开。

公开 JSONL 与 app-server 仍使用各自的 allowlist DTO 投影（ADR-0034），不消费日志策略，也不会收到日志记录。

## 替代方案

### 引入 Pino

未采用。能力上更完整（异步 transport、生态），但会把"零依赖 + 空缓存离线安装"的已验证合同改成供应链矩阵；在只有本地文件 sink 的需求下不值得。

### 写 stderr 或复用现有诊断串

未采用。stdout/stderr 是 UI 与协议通道；把结构化日志混进去会破坏 `--jsonl` 与 app-server 的机器可读性，也没有保留期与容量上限。

### 始终开启日志

未采用。CLI 默认写盘、且写入内容边界敏感的通道，应当由用户显式开启；测试与嵌入调用也会因此产生无法预期的副作用。

### 只记录内容哈希

未采用。哈希保留可关联性，等于把"是否出现过同一 prompt/同一文件"变成长期可查询的事实。

## 后果

- 默认没有日志文件；排障需要用户或运行环境设置 `NEXORA_LOG_LEVEL`。
- 单次 invocation 超过 1 MiB 后不再记录，宁可缺失也不轮转覆盖他人证据。
- 不记录 prompt/文件/工具输出，因此无法从日志复原一次失败对话的输入；需要时只能依赖 journal 与 artifact（它们有自己的隐私边界，见 ADR-0032）。
- OTel 尚未实现，但 `otel` 投影与白名单已就位，后续 exporter 只消费该投影。
- doctor bundle 仍未实现；实现时必须使用 `doctor-bundle` 投影，而不是把 `local-log` 文件直接打包。

## 验证

1. `test/adapters/logging/redaction.test.ts`：内容键在任意层级丢弃、凭据键丢弃、值形态擦除、上限与整条记录收缩、循环/异常 getter/二进制/异常数值、bindings 不可被字段覆盖。
2. `test/adapters/logging/ndjson-file-logger.test.ts`：invocation 与 child 绑定、级别阈值、secret/prompt/图片不落盘、单文件上限与 `droppedForCap`、按文件数保留、共享目录拒绝、不可创建目录不抛错、默认值与级别解析。
3. `test/application/observability/log-policy.test.ts`：三种受众的标识符与字段白名单、级别阈值。
4. `test/application/agent/model-request-retry.test.ts`：`onRetry` 观察只报告一次重试，观察者抛错不影响重试结果。
5. `test/cli/logging.test.ts`：默认不创建目录、stdout 不混入日志、提示词/凭据不落盘、turn/model 事件存在、目录 0700 与文件 0600、日志目录不可用时命令仍成功。

## 复审条件

- 需要异步写入、日志聚合、远端投递或采样，只有引入依赖才能满足。
- 日志需要承载内容才能支持排障，且用户已显式同意（必须新增独立开关与受众）。
- OTel exporter 或 doctor bundle 落地，需要扩展受众白名单或字段分类。
- 日志保留期/容量需要按天或按字节总量管理，而不是按文件数。
- 出现跨平台权限语义差异（例如 Windows ACL）需要新的 fail-closed 规则。
