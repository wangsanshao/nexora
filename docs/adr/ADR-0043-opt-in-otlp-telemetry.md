# ADR-0043：可选 OTLP 遥测导出

## 状态

Accepted

阶段 6 在本地 macOS 验收（类型检查、完整普通 Vitest、空缓存离线 pack/install）通过后接受；不据此宣称跨平台或 live 验收完成。

## 实施状态

已实现 `ports/telemetry.ts`（Telemetry/TelemetrySpan/null 实现）、`ports/telemetry-exporter.ts`（导出器契约与记录类型）、`adapters/telemetry/otlp-json.ts`（OTLP/HTTP JSON 编码与属性白名单）、`adapters/telemetry/otlp-http-exporter.ts`（有界缓冲、分批 POST、失败隔离）、`application/observability/telemetry-runtime.ts`（trace/span id、指标名称与单位映射）。

接入点：`AgentClient` 为每次 Turn 开 `nexora.turn` span；`AgentTurnRunner` 开 `nexora.model.request` 与 `nexora.tool.execute` 子 span，并记录 `nexora.model.request.duration`、`nexora.tool.execution.duration`、`nexora.turn.duration` 直方图、`nexora.model.retries` 与 `nexora.model.tokens` 计数。`runCli` 根据 `NEXORA_OTEL_EXPORTER_OTLP_ENDPOINT` 创建导出器，并在 invocation 结束时做一次有界 flush（最多 1.5 秒）。

## 背景

设计文档 §16.2 要求 opt-in traces/metrics，并明确「Thread ID、文件路径和 call ID 不作为 metric label，避免高基数」。ADR-0041 已经为日志建立了 `otel` 受众白名单，但没有任何 span/metric 产生，也没有导出路径。

同时 ADR-0039 之后包仍为零运行依赖，引入 OpenTelemetry SDK 会带来一批传递依赖与自动 instrumentation，与本项目的空缓存离线安装合同冲突。

## 决策

### 自带 OTLP/HTTP JSON 编码，不引入 SDK

只使用 `node:http`/`node:https` 发送 `application/json` 到 `<endpoint>/v1/traces` 与 `/v1/metrics`。资源属性只有 `service.name` 与 `service.version`；scope 名固定为 `nexora`。

### 属性复用已有的 `otel` 白名单

`domain/log-record.ts` 的 `telemetryAttributeKeys` 同时供日志 `otel` 投影与 OTLP 编码使用：span 属性与 metric 标签只允许操作字段，`threadId`/`turnId`/`stepId`/`callId`、路径、prompt、工具参数与输出在编码层再过滤一次（不只依赖调用方）。字符串截断到 256 字符，单条最多 16 个属性。

### 只有环境变量能开启

`NEXORA_OTEL_EXPORTER_OTLP_ENDPOINT` 是唯一开关；`NEXORA_OTEL_SERVICE_NAME` 可选。项目配置不能开启、关闭或重定向遥测。endpoint 必须是 http(s)、不能带凭据；非法 endpoint 让导出器进入 disabled 状态并记录 `otel_endpoint_invalid`，而不是让命令失败。

### 有界、失败隔离、不阻塞

- 缓冲上限：512 span、128 个 metric series、每 series 1024 个样本；超出计数丢弃。
- 请求上限：每批 128 span / 64 series，单请求 512 KiB；超限跳过并计一次失败。
- 每个请求 2 秒超时；socket `unref()`；错误、非 2xx 与超时只增加 `failures`，从不抛出。
- flush 串行化：并发调用复用同一个 promise；CLI 退出时最多等待 1.5 秒，避免死 collector 拖住进程。
- 遥测从不写 stdout/stderr，也不影响退出码。

### 指标语义固定

| 名称 | 类型 | 单位 | 标签 |
| --- | --- | --- | --- |
| `nexora.turn.duration` | histogram | ms | status |
| `nexora.model.request.duration` | histogram | ms | provider, status |
| `nexora.tool.execution.duration` | histogram | ms | status |
| `nexora.model.retries` | sum | 1 | provider, code |
| `nexora.model.tokens` | sum | 1 | provider, kind(input/output/cached/reasoning) |

直方图使用固定边界 `10,25,50,100,250,500,1000,2500,5000,10000` ms；sum 使用 delta temporality 且 `isMonotonic`。未注册名称按 sum/1 处理，避免静默丢失新指标。

## 替代方案

### 引入 OpenTelemetry SDK 与 auto-instrumentation

未采用。传递依赖、全局注册与自动插桩会改变进程行为，且与零依赖安装合同冲突。

### 只导出 traces，不导出 metrics

未采用。设计明确要求 Turn 延迟、重试、token 与工具耗时；用 span 属性模拟指标会让聚合依赖后端配置。

### 默认开启并指向公共 collector

未采用。遥测会把 provider/model/错误码发到外部；必须由运行环境显式提供 endpoint。

### 用 gRPC/OTLP-proto

未采用。需要 protobuf 与 HTTP/2 栈；JSON 编码足以覆盖本阶段字段，且可以用 `node:http` 实现。

## 后果

- 没有 SDK 的批处理与重试策略：一次 flush 失败即丢弃该批，不重放。
- 直方图边界固定，改变边界属于指标契约变更。
- 默认关闭意味着默认没有任何 trace/metric；排障仍依赖日志与 doctor。
- 不支持采样、资源探测（host/process）、span links 与 exemplars。
- 1.5 秒的退出等待是遥测对用户体验的唯一可感知成本。

## 验证

1. `test/adapters/telemetry/otlp-json.test.ts`：属性白名单与上限、OTLP 类型编码、trace 资源/scope/状态码、父子 span、sum 与直方图聚合。
2. `test/adapters/telemetry/otlp-http-exporter.test.ts`：先 traces 后 metrics、base path 保留、标识符与内容不入 payload、缓冲上限与丢弃计数、500 不抛错、非法 endpoint disabled、collector 不可达仍然 resolve。
3. `test/cli/telemetry.test.ts`：未设置 endpoint 时零请求；设置后产生 turn/model/tool span 与 duration 指标且 payload 无 Thread/Turn 标识与 prompt；非法 endpoint 与不可达 collector 不影响退出码与耗时。
4. `pnpm verify:pack` 仍以空依赖、空缓存离线安装通过。

## 复审条件

- 需要采样、批处理重试、gRPC 或 SDK 级 instrumentation。
- 指标契约需要改变名称、单位或直方图边界。
- 需要把 Thread/Turn 标识作为 trace 属性（必须先修改受众策略并说明基数风险）。
- 需要在 TUI/app-server 长驻进程中周期性导出，而不是每次 invocation 一次。
- endpoint 需要认证头或 mTLS。
