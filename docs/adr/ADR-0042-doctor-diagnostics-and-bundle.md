# ADR-0042：Doctor 诊断与可分享 bundle

## 状态

Accepted

阶段 6 在本地 macOS 验收（类型检查、完整普通 Vitest、空缓存离线 pack/install）通过后接受；不据此宣称跨平台或 live API 验收完成。

## 实施状态

`nexora doctor` 已扩展为 20 项只读检查：node、platform、state-dir、storage、journal（manifest + 末段尾部）、thread-lock、projection、disk、config（分层来源与项目 trust）、credential、credential-source、keychain、mcp（配置解析与形状）、mcp-servers（name/kind/readOnly/timeout/白名单形状）、mcp-oauth（OAuth 凭据文件状态，只输出计数不泄露 token/路径）、logs、search（rg）、git、sandbox、tui-runtime。

输出支持默认的机器行（`nexora.public.draft`）、`--human` 可读排版，以及 `--bundle <path>` 写出 0600 的 `nexora.doctor.bundle`。bundle 的日志部分读取最近的本地日志文件，并用 ADR-0041 的 `doctor-bundle` 投影二次过滤：只保留 `invocationId`、事件名、级别、白名单操作字段与 `errorCode`。

## 背景

Alpha 退出条件之一是「doctor 能定位常见安装、配置、凭据和存储问题」。原来的实现只有 node/platform/state-dir/storage/projection/credential 六项，既不检查配置来源与 trust，也不检查 journal 尾部、Thread lock、日志目录和工具可用性；排障仍需要人工翻目录。同时，支持人员需要一个可以分享的 bundle，而直接打包日志会把 Thread/Turn 标识与操作字段带出去。

## 决策

### 只读、确定性、无副作用

- 不打开、迁移或重建 SQLite；只检查数据库文件是否存在与类型。
- 不解析、不验证远端凭据；只报告 `CredentialProvider.status()` 的本地元数据。
- 不获取 Thread lock；存在 `.nexora-lock` 时只报告 `held (owner unknown)`，因为只读诊断无法证明写入者已死。
- 不写 state 目录；`--bundle` 只写调用方指定路径。
- journal 检查不重放记录：验证 manifest 结构、分段路径与存在性，再读取最后一个分段尾部确认最后一行是 JSON 对象。完整 replay 是产品路径的职责，诊断必须保持有界（最多 50 个 Thread、512 个分段、1 MiB manifest、64 KiB 尾部）。
- 工具检查只做 PATH 查找，不 spawn `rg`/`git`。

### 细节字段固定，不泄露内容

检查详情只包含计数、固定状态词、模式位、provider/model 名与 trust 状态；不包含文件正文、日志内容、凭据值、Thread/Turn ID 或错误 message。失败统一映射到固定码（`state_directory_unsafe`、`storage_unreadable`、`projection_unavailable`、`disk_check_unavailable`、`doctor_bundle_unavailable` 或 `configFailureMessage` 的既有码）。

### 配置错误由 doctor 报告，而不是提前退出

`doctor` 不再在配置解析阶段直接以 exit 2 退出；它自己解析配置并把失败作为 `config: fail` 检查项报告，退出码 1。这样"配置坏了"本身就是一个可诊断结论，而不是一条与 doctor 无关的 stderr。有效 `stateDir` 也来自解析后的配置，`--state-dir` 仍可显式覆盖。

### bundle 是投影，不是日志拷贝

bundle 结构固定为 `protocol/schemaVersion/createdAt/version/environment/configuration/checks/logs/logsTruncated`：

- `environment` 只有 node、platform、arch。
- `configuration` 只有 provider、model、revision、trust、layers；不含路径。
- `logs` 通过 `projectLogRecord(..., "doctor-bundle")` 二次投影，`threadId`/`turnId`/`stepId`/`callId` 与非白名单字段不会出现。
- 上限 200 条、256 KiB；超出置 `logsTruncated: true`。
- 文件以 0600 写入指定路径；父目录不存在或不可写时 `bundle` 检查失败，其余检查结果仍然输出。

### 两种输出共享同一份数据

`--human` 与默认机器行渲染同一组 `DoctorCheck`；`--json` 是默认机器行的显式别名。默认保持单行 `nexora.public.draft`，不破坏既有机器消费者。

## 替代方案

### 打开 SQLite 做 `PRAGMA integrity_check`

未采用。ADR-0032/0018 明确规定 doctor 不打开、不迁移、不重建投影；打开会创建 WAL/SHM 文件并可能与 writer 竞争。完整性由 `thread rebuild` 路径负责。

### 直接打包日志文件

未采用。日志文件是 `local-log` 受众，包含 Thread/Turn 标识与全部脱敏字段；bundle 必须使用更窄的 `doctor-bundle` 投影。

### 让 doctor 获取 Thread lock 判断是否 stale

未采用。只读诊断获取写锁会与真实 writer 竞争，且无法安全判断"进程已死"；stale lock 的处置属于显式 repair 流程。

### 检查时 spawn `rg --version`

未采用。诊断不应启动外部进程，也不应因 PATH 上的可疑二进制执行代码；存在性检查已能回答"工具是否可用"。

## 后果

- journal 检查不证明记录可 replay，只证明结构与尾部完整；语义损坏仍由 `thread` 命令或产品恢复路径暴露。
- 不能从 doctor 判断 projection 的 lag 或 schema 版本，因为不允许打开数据库。
- bundle 不含日志正文与路径，支持人员仍可能需要用户提供更多上下文；这是刻意换取可分发性。
- 默认机器行保持向后兼容，人类可读输出需要显式 `--human`。

## 验证

1. `test/cli/doctor.test.ts`：20 项检查的 id/status、`--human` 排版、未信任项目配置只警告且不应用、非法配置以 exit 1 + `config: fail` 报告、健康/损坏/legacy journal、held lock 只警告、bundle 内容与 0600 权限、bundle 写入失败只失败该检查；以及「doctor MCP checks」用例组（无配置、显式 `--mcp-config` 解析与不泄露、不可读/非法文档固定码、OAuth 凭据状态不泄露 token/路径、用户层 `mcp` 检测）。
2. `test/cli-commands.test.ts`：既有 doctor 契约（只读、凭据元数据、缺失 state 目录、未知参数）保持通过。
3. `pnpm verify:pack` 仍以空缓存离线安装通过（doctor 不引入依赖）。

## 复审条件

- 需要报告 projection lag、SQLite integrity 或 schema 版本（必须先修改 ADR-0032 的只读边界）。
- 需要从 bundle 推断对话内容，或需要携带路径/Thread 标识。
- stale lock 的自动处置进入产品范围（需要独立的 repair 协议）。
- Windows ACL/权限语义需要单独的检查与失败模式。
- bundle 需要脱敏之外的结构（例如压缩包或分片）。
