# ADR-0017：凭据存储与正式 Keychain adapter

## 状态

Accepted

阶段 6 在本地 macOS 验收（类型检查、完整普通 Vitest、空缓存离线 pack/install、真实 `security` 退出码分类）通过后接受；Linux/Windows 的 helper 与发行矩阵仍未验证，不得据此宣称跨平台 keychain 支持。

## 背景

OpenAI API key 不能进入 session journal、SQLite、artifact、日志或普通配置文件。跨平台 OS credential store 是合理候选，但 native ABI、桌面 session、用户交互和 headless runner 行为不同。

阶段 0 的 spike 证明 `@napi-rs/keyring` 在六格矩阵可以加载并完成 set/get/delete（见 [OS Keychain Timebox](../spikes/keychain.md)），但把它变成运行时依赖会打破已验证的"零依赖 + 空缓存离线安装"合同，并引入 native prebuild 矩阵。

## 决策

### 优先级

1. 本次显式进程/内存注入；
2. `OPENAI_API_KEY`；
3. 显式 opt-in 的 OS keychain（当前仅 macOS）；
4. 都不可用时要求注入或报错。

明文文件存储不提供；唯一例外是 MCP OAuth token 文件（见 ADR-0048）：`nexora mcp login` 把 access/refresh token 与 DCR `client_secret` 显式写入 `~/.nexora/mcp-oauth/` 下独立的 `0600` 文件（目录 `0700`），仅 `login` 显式创建、`logout` 可删除，不是 OpenAI API key 的存储来源，也不是凭据解析的静默回退。显式配置失败不会静默回退到下一个来源——包括环境变量为空或格式非法时不会转而读取 keychain。

### 正式 adapter 使用系统 helper，不引入 native 依赖

`adapters/credentials/keychain-credential-source.ts` 在 macOS 上调用固定的 `/usr/bin/security find-generic-password -s nexora -a openai -w`：

- `execFile` + 参数数组，不经 shell，不接受拼接字符串；二进制路径固定，不查 PATH。
- 4 秒硬超时与 `SIGKILL`，输出上限 16 KiB；stderr 丢弃（可能含 account 或服务名）。
- 只去掉一个尾部换行；空结果按 `missing`。
- 退出码映射：`0` 成功，`44`（errSecItemNotFound）→ `missing`，`51`（errSecAuthFailed）→ `denied`，其他或无法启动 → `unavailable`。
- 写入/清理不由产品执行：用户用系统工具创建条目，产品只读。这样没有"写入已发起但清理不确定"的状态。

`@napi-rs/keyring` 仍然只是 spike 工具，不进入运行时依赖；若未来采用，必须先修改本 ADR 并重新验证离线安装合同。

### 显式 opt-in，`status` 不读取凭据

`NEXORA_KEYCHAIN=1` 是唯一开关。项目配置不能开启 keychain，也不能选择凭据来源。

`status()` 只检查三件本地事实：开关存在、平台是 `darwin`、helper 存在；它不读取 item、不触发系统弹窗、不执行回调。`available` 表示"本地具备读取条件"，**不是**条目存在，更不是远端凭据已验证。

`resolve()` 才真正调用 helper，并且受 `SafeCredentialProvider` 的 5 秒 deadline 与 Turn 取消约束：子 signal 终止会让 helper 进程被 kill，迟到结果不会产生出站请求。

### 错误分类与不泄漏

所有失败都映射到固定 `CredentialProviderError` code（`missing`、`denied`、`unavailable`、`timeout`、`aborted`、`invalid`），不保留原始异常、stderr、命令参数或 secret。HTTP 层把这些映射为非重试的 `credential_*` failure，凭据失败零 HTTP、零 retry。

### doctor/auth 只报元数据

`doctor` 的 `credential-source` 与 `keychain` 检查分别报告 `injected/environment/keychain/none` 与 `macos-security/unavailable`；`auth status` 不解析 secret、不校验远端。

## 替代方案

### `@napi-rs/keyring` 作为运行时依赖

未采用。native prebuild 与传递依赖会破坏空缓存离线安装与零依赖断言；spike 通过不等于应接受该供应链成本。

### 默认明文 credential 文件

未采用（作为 OpenAI API key 的存储来源）。严格权限不能消除备份、日志、误提交和同用户进程读取风险。MCP OAuth token 文件（ADR-0048）是对"明文文件存储不提供"的明确例外，但范围严格限定在 OAuth 授权码流程：`login` 显式创建、独立目录 `0700`/文件 `0600`、不进日志/journal/doctor bundle，且不是凭据解析失败时的静默回退。

### 在 `status()` 里探测 keychain 条目

未采用。探测会读取 ACL 保护的条目并可能弹窗，使一个"只报状态"的命令产生交互副作用。

### 产品负责写入 keychain

未采用。写入与 cleanup 的不确定性无法在纯 Node 中可靠收敛；让用户用系统工具写入、产品保持只读，语义最简单。

### Linux/Windows 同时实现

未采用（本批）。`secret-tool`（Secret Service）在 headless 与桌面 session 行为差异大，Windows 需要 PowerShell/DPAPI 路径；两者都需要发行矩阵验证，不能凭本地实现宣称支持。

## 后果

- macOS 用户可以不再把 key 放在 `OPENAI_API_KEY` 中；其他平台仍要求环境注入或显式注入。
- keychain 读取可能触发系统授权对话框；4 秒超时与 `denied` 分类会把这种情况暴露出来，而不是静默失败。
- 条目不存在与 helper 不存在分别表现为 `missing` 与 `unavailable`；doctor 能区分 backend 是否可用，但不会告诉你条目是否存在。
- 没有 keychain 写入/轮换命令；用户需要自行使用 `security add-generic-password`。
- opt-in 关闭时行为与之前完全一致。

## 验证

1. `test/adapters/credentials/keychain-credential-source.test.ts`：未 opt-in、非 macOS、helper 缺失均 unavailable 且不调用 runner；`status` 不执行 helper；成功路径只去掉一个尾部换行；44/51/其他/空输出映射固定错误；预取消不调用 runner；调用期间取消报 `aborted`；未知 ref 拒绝。
2. `test/adapters/credentials/safe-credential-provider.test.ts`：注入与环境优先于 keychain；环境值损坏不回退；keychain 作为唯一来源；backend 不可用时 `source: none`；固定错误透传；5 秒 deadline 与取消同样适用于 keychain。
3. `test/cli/provider-runtime.test.ts`：无环境 key 时 preflight 通过 keychain 解析一次，且不泄漏 secret。
4. `test/cli/doctor.test.ts`：未开启时报 `unavailable`/`none`；开启时报 `macos-security`/`keychain`（仅 darwin）。
5. `pnpm verify:pack` 仍以空依赖、空缓存离线安装通过。

## 复审条件

- 需要在 Linux 或 Windows 提供正式 adapter（必须先完成对应 helper 的矩阵验证与失败分类）。
- 需要 keychain 写入、轮换或删除命令。
- 需要 OAuth token 轮换、共享或审计。
- macOS `security` 的退出码语义或路径变化。
- 发现凭据残留、日志泄漏或任何明文 fallback。
