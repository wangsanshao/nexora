# Nexora Known Limitations（已知限制）

> 状态：1.0 草案（阶段 8）
>
> 本文汇总各 ADR / STATUS 中已披露、但尚未解决或尚未验证的已知限制。发布与验收时按本文逐项核对，不得把这些限制当作已支持能力对外承诺。来源以 ADR 编号与 [STATUS.md](./STATUS.md) 为准；与威胁模型的映射见 [THREAT_MODEL.md](./THREAT_MODEL.md) §11.4。

## 目录

1. [Durability / 副作用](#1-durability--副作用)
2. [MCP 与 OAuth](#2-mcp-与-oauth)
3. [多 Provider 与凭据](#3-多-provider-与凭据)
4. [配置 / Skills / 命令](#4-配置--skills--命令)
5. [文档漂移](#5-文档漂移)
6. [发布与验收](#6-发布与验收)

## 1. Durability / 副作用

| 限制 | 来源 | 说明 |
| --- | --- | --- |
| Windows durability 为 `none` | ADR-0031、ADR-0057 | Windows 无目录同步原语（`directory sync unsupported`），lock/fencing metadata 不获 durable 资格，真实写副作用在 Windows 上不可用。 |
| Linux os-crash 档待 dm-flakey | ADR-0057 | Linux（ext4/xfs/btrfs）`fsync`/`fdatasync` 语义虽按 man page 断电安全，但缺少 fault-injection 证据；dm-flakey 需 root + 专用块设备，单机 CI 无法自动化。落地前 Linux 保持 `process-crash`。 |
| macOS os-crash 档仅 APFS | ADR-0057 | 静态矩阵只含 `darwin + APFS(0x1a)` 一项；其他 macOS 文件系统/挂载方式仍按 `process-crash` 或不可验证处理。 |
| `network` 副作用一律 deny | ADR-0053 | `ProductionSideEffectSafetyGate` 对 `network` 保持 `production_side_effect_not_allowed`；当前无 MCP 工具映射到 network，待真实 network 工具出现后再评估。 |
| `process` 副作用放弃崩溃恢复幂等 | ADR-0053 | 子进程可能越过父进程存活、无 preimage；取消无法确认时只能记录 `uncertain`。人工审批（`dangerous-host-access` + on-risk）是唯一安全网。ADR-0053 已 Accepted。 |
| 写副作用仅 `apply_patch` | STATUS、ADR-0031 | 仅 Tier P（`apply_patch`，process-crash 级 + preimage 校验）已开放；`--allow-apply-patch` + `--accept-process-crash-durability` 三层显式开关。 |
| 同用户恶意 TOCTOU 不防御 | THREAT_MODEL §3.3 | 纯 Node 无法消除目录句柄级 TOCTOU；首版不防御同一 OS 用户下其他本地进程的恶意竞态。 |
| Thread 锁残留无自动打破与 CLI 清理入口 | ADR-0029、`directory-thread-lock.ts` | 进程被 SIGKILL/崩溃后 `.nexora-lock` 目录残留，`acquire` 遇 `EEXIST` 即 `ThreadLockHeldError`；`repairAfterConfirmedStop` 仅程序化接口（需 `recorded-owner-stopped` 证据）且产品代码无调用方；`doctor` 只 warn、`gc` 只跳过 locked thread，均不清理。无超时/死进程自动打破（对比 `oauth-store` 的 `lockStaleMs` + pid 检测）。 |

## 2. MCP 与 OAuth

| 限制 | 来源 | 说明 |
| --- | --- | --- |
| OAuth 真实环境进阶场景未实测 | ADR-0048、STATUS | refresh 轮换、并发刷新、401 触发刷新、step-up、撤销、网络故障等进阶场景（验收清单第 9-12、17-20 步）尚未在真实授权服务器上验证；ADR-0048 保持 Proposed。 |
| 真实浏览器 / 系统 opener 未实测 | ADR-0048 | 浏览器对 loopback 回调的实际表现、macOS `open`/Linux `xdg-open`/Windows `rundll32` 的真实拉起均只经 mock spawn 验证；Windows `rundll32` 对含 `%`/`&`/`#` 的 URL 未实测。 |
| OAuth token 是明文文件，Windows 无 ACL | ADR-0048 | `~/.nexora/mcp-oauth/<key>.json` 是明文 `0600` 文件，是对 ADR-0017"明文文件存储不提供"的例外；Windows 跳过 POSIX 权限/属主检查、不设置 ACL，与 ADR-0032 对 Windows ACL 的要求有差距。 |
| `logout` 不撤销 token、不删 DCR 注册 | ADR-0048 | `logout` 仅清本地凭据（`remoteRevocation: false`）；被复制出去的 token 过期前仍有效；RFC 7009 撤销未实现。 |
| 运行时无法区分撤销与网络故障 | ADR-0048 | 两者统一报 `mcp_auth_required`，网络故障时提示"请 login"具有误导性；`invalid_grant` 会清本地 token，不可达则保留。 |
| 401/403 后重发请求 | ADR-0048 | 对 ADR-0044"不重发"的有范围收窄，依赖"授权层在执行前拒绝"这一假设；若服务器违背则可能重复副作用，无可检测手段。 |
| 授权服务器 host 无 allowlist | ADR-0048 | host 由 PRM 动态发现，`--allow-mcp-network` 仍是布尔同意，无 host 固定/allowlist；恶意 MCP server 可指向自选授权服务器。 |
| step-up 通常不能真正放大 scope | ADR-0048 | 运行时 step-up 无法开浏览器；多数真实授权服务器不允许 refresh 放大 scope，`mcp_scope_insufficient` 可能常见，需改 `auth.scope` 后重新 login。 |
| SSE 恢复失败无即时错误信号 | ADR-0044 | SDK 吞掉"重试次数用尽"，调用只能等到 `timeoutMs` 才失败；不支持 `Last-Event-ID` 的服务器断流即失败。 |
| 非只读 MCP 工具需审批，且无崩溃恢复幂等 | ADR-0044、ADR-0053 | `readOnly` 由操作者断言（不信任 annotation）；非只读工具是 `process` 副作用，需 `dangerous-host-access` 审批；敏感工具由操作者通过 `disabledTools`（或 Codex 别名 `disabled_tools`）手动禁用，不再自动跳过。 |
| MCP 仅 `@modelcontextprotocol/sdk@1.32.2` | ADR-0044 | 依赖显式例外；SDK 升级需单独 review（PKCE 检查、step-up、refresh 分支、issuer 绑定均依赖 SDK 行为）。 |

## 3. 多 Provider 与凭据

| 限制 | 来源 | 说明 |
| --- | --- | --- |
| keychain 仅 macOS | ADR-0017、ADR-0045 | 正式 Keychain adapter 只在 macOS 用固定 `/usr/bin/security` helper；Linux（Secret Service）与 Windows（DPAPI）待矩阵验证；其他平台仍要求环境/进程注入。 |
| 无 `auth login/logout` | ADR-0045 | keychain 写入由用户用系统工具完成（`security add-generic-password`）；产品不写、不轮换、不删除，避免 argv 泄露与 cleanup 不确定性。 |
| 三个 kind 真实厂商联调未完成 | ADR-0045、STATUS | DeepSeek 已验证；OpenAI/Anthropic 真实 API 未验证；按模型重算 token 预算未完成。 |
| 跨 provider opaque state 丢弃 | ADR-0045 | 切 provider 后不匹配的 opaque items 被丢弃，pending 工具调用需模型重新发起；结构化输出在 Anthropic 上默认不可用。 |
| 安装体积 +65 MB | ADR-0045 | 引入两个 SDK 后依赖树增至 104 包；`Unlicense`（`fast-sha256`）进入白名单。 |

## 4. 配置 / Skills / 命令

| 限制 | 来源 | 说明 |
| --- | --- | --- |
| 配置格式仅 v1，无真实版本迁移 | ADR-0016、STAGE_8_MIGRATION_ROLLBACK | `schemaVersion` 一直为 1；beta.1～beta.5 仅新增可选字段（`webSearch`、`allowWebSearch`），未发生真实 schema 迁移。已落地内存 `MigrationChain` 框架与构造 fixture 的演练，但 `configMigrationChain` 为空；写盘级迁移与真实版本迁移未做，`schemaVersion` 高于当前报 `CONFIG_SCHEMA_UNSUPPORTED`。 |
| Skills 仅用户层 | ADR-0052 | 项目层 Skills 需与项目 trust 绑定后实现，本期完全不读取；隐式调用（模型按描述读文件）留后续。 |
| Skills 目录/正文有界 | ADR-0052 | 目录 8000 字符、单正文 8000 字节、256 技能、32 KiB/文件；超限裁剪/截断/跳过。 |
| custom commands 仅 user/compat 层 | ADR-0049 | 项目层命令、`origin`、exec/app-server 入口留后续阶段。 |
| 用户规则仅单文件 | ADR-0051 | 一期只读 `~/.nexora/AGENTS.md`（32 KiB 超限整条跳过），项目层规则与 trust 一起后续做。 |

## 5. 文档漂移

| 漂移 | 来源 | 说明 |
| --- | --- | --- |
| 阶段 7 标题与内容错位 | STATUS | 阶段 7 标题为「MCP 扩展」，但批次 27-35 多为多 Provider/config 工作；MCP OAuth 仍标注 Proposed。 |

## 6. 发布与验收

| 限制 | 来源 | 说明 |
| --- | --- | --- |
| migration/rollback 仅内存演练，未做写盘迁移 | STATUS、STAGE_8_MIGRATION_ROLLBACK | 已用构造 v1→v2→v3 fixture 完成内存迁移/回滚/hash 完整性自动化演练；但 `configMigrationChain` 为空、`currentConfigSchemaVersion=1`，未做写盘级迁移与真实版本迁移。1.0 冻结后若改格式须升 v2、补真实迁移步骤与写盘级 backup/原子替换/回滚演练。 |
| 1.0 正式发布与 SBOM/provenance 归档未完成 | STATUS | 0.0.1-beta.1～beta.5 已作为 prerelease 发布；1.0 正式版本号与 license 决定待定，`publishConfig.provenance` 可验证性与 SBOM 归档仍待确认/补齐。 |
| 支持矩阵完整验证未跑 | STATUS | macOS/Linux/Windows 的 Node 22.13.1 最低版本 + 当前 LTS 完整矩阵未跑。 |
| 真实厂商 live smoke 部分未验证 | STATUS | OpenAI/Anthropic 真实 API 未验证。 |
