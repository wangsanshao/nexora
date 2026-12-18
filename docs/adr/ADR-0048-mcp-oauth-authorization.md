# ADR-0048：MCP OAuth 授权（Streamable HTTP）

## 状态

Proposed

**已完成基础真实联调（本地 `simple-auth` + 真实远程 ardot），进阶场景待补。** OAuth 核心（`packages/nexora/src/adapters/mcp/oauth/`）、`nexora mcp login/logout`、`mcp status` 的 `authStatus`、运行时接线都已合入，对应测试在 loopback 假授权服务器 + 假 MCP server 上全部通过（`pnpm vitest run` 全绿；`pnpm verify:pack` 通过，依赖 allowlist 未变）。

保持 Proposed 而不是 Accepted，原因按本 ADR 自己写的接受条件逐条核对（见「验证」一节的对照表）：

- 门槛 13「至少一次对真实远程 OAuth MCP server 的手工联调记录」**已满足**：2026-12-18 用真实远程 ardot（腾讯 SSO，`https://ardot.tencent.com/mcp`）完成 login + 运行时调用，另有本地 `simple-auth` 基础链路全通，记录见「联调记录」。
- 接受时必须同步修订 ADR-0017 与 TECHNICAL_DESIGN §14.2 关于“不提供明文文件存储”的表述（见「决策 · 取舍 a」）——**已修订**（把 OAuth token 文件写成两处文档的明确例外，见「未验证清单」的覆盖标注）。
- 门槛 7、9 只是部分满足（具体缺口见对照表与「未验证清单」）；其中可自动化补的缺口已补测试并标注覆盖，仍需真实环境验证的缺口保留。

仍保持 Proposed 的原因：真实环境验收清单的**进阶场景**（第 9-12、17-20 步：refresh 轮换、并发刷新、401 触发刷新、step-up、撤销、网络故障）尚未在真实环境实测——ardot 有 refresh token 但未验证轮换与撤销行为。这些场景走完并留下记录后即可改为 Accepted。

文中约定：

- 引用形如 `oauth/oauth-store.ts:91`，路径相对 `packages/nexora/src/adapters/mcp/`；`src/...`、`test/...` 相对 `packages/nexora/`。行号是本分支当前代码，之后代码变动可能漂移，以符号名为准。
- 「已实现」= 代码里有；「已验证（测试名）」= 有测试在假服务器上断言过；「待核」= 仍未实测或仍未决定。**没有任何一项在真实环境验证过。**

## 背景

ADR-0044 接入了 Streamable HTTP，但 HTTP server 的认证只有静态 `headers`（例如操作者手写 `Authorization: Bearer ...`）。主流的远程 MCP server 要求 OAuth 2.1：access token 短期有效、需要 refresh、授权范围可能在运行中被要求提升。静态 header 无法覆盖这些场景，也迫使用户把会过期的 token 明文写进配置。

约束：

- 依据 MCP Authorization 规范 **2025-11-25**。规范明确该授权**只适用于 HTTP 传输**；stdio 实现 SHOULD NOT 遵循它，凭据应从环境取得——本项目的 stdio server 已经是这样（配置里的 `env`）。
- ADR-0044 已有 `@modelcontextprotocol/sdk@1.32.2` 作为运行时依赖，其 `client/auth.js` 提供 `OAuthClientProvider` 接口、`auth()` 流程、`StreamableHTTPClientTransport` 的 `authProvider` 选项（401 自动走 `auth()`，403 `insufficient_scope` 走一次升级）。
- Turn 是不可交互的执行单元：运行中途弹出浏览器、等待用户点击，会让取消语义、超时预算、headless 运行（`exec`、app-server、CI）都无法成立。
- ADR-0017 的 Keychain adapter 为**只读**（产品不写、不轮换、不删除），README 的原则是"凭据不写入配置文件或命令参数"；ADR-0032 要求 Nexora 管理的 OAuth token 不进入 session storage、日志、遥测、公开协议。
- OAuth 的 refresh token 会轮换（规范要求授权服务器对 public client 轮换 refresh token）：并发刷新会让其中一方持有的 refresh token 作废，导致"随机掉登录"。

## 决策

### 范围

- 只适用于 `kind: "http"` 的 MCP server。stdio 不适用，凭据继续走 `env`。
- 使用 SDK 的 `OAuthClientProvider` 与 `auth()`，**不自写协议**（发现、PKCE、token 交换、refresh、DCR 都由 SDK 承担）。我们只实现 provider（持久化、重定向、client information）与围绕它的约束：`oauth/nexora-oauth-provider.ts`（provider）、`oauth/oauth-store.ts`（凭据文件与锁）、`oauth/oauth-fetch.ts`（出站守卫）、`oauth/oauth-transport.ts`（运行时接线）、`oauth/login-callback-server.ts`、`oauth/browser-launcher.ts`、`src/cli/commands/mcp-login.ts`（login/logout）。
- 授权码 + PKCE（`S256`）。本期**不做** `client_credentials` 与 `private_key_jwt`；它们作为后续阶段列入（见「复审条件」）。
- 预注册 `clientId` 只支持 **public client**：`clientInformation()` 只返回 `{ client_id }`（`oauth/nexora-oauth-provider.ts:190`），`token_endpoint_auth_method` 固定为 `none`（`:135`）。原稿设想的“可选 `clientSecret` 引用”**本期不做**（配置里没有这个字段，见 `src/application/tools/mcp-config.ts:158`）。

### 登录与运行分离

```
nexora mcp login <server>    交互式：授权码 + PKCE(S256)，把 token 写入 ~/.nexora/mcp-oauth/<key>.json
nexora mcp logout <server>   仅删除本地凭据文件；不向授权服务器发起 revoke（RFC 7009 未实现，见「复审条件」）
exec / tui / app-server      运行时只读取已保存 token，必要时自动 refresh；绝不打开浏览器
```

- `login` / `logout` 是用户显式发起的动作，也是**唯一**会触发交互式授权的入口。
- 运行时（exec / tui / app-server）：
  - 没有已保存 token、token 无法使用、refresh 被拒、401 在刷新之后仍然出现：固定报 `mcp_auth_required`，错误信息只提示执行 `nexora mcp login <server>`，不含 URL 参数、token 或授权服务器响应体（`oauth/oauth-errors.ts:28`、`src/cli/output.ts:14-16`）。
  - 绝不在 Turn 中途打开浏览器、监听回调端口或等待用户输入：运行时 provider 的 `redirectToAuthorization()` 在非交互模式一律抛 `mcp_auth_required`（`oauth/nexora-oauth-provider.ts:272`）。回调监听器只被 `mcp-login.ts` 引用（运行时代码路径不导入它）。已验证：`test/adapters/mcp/oauth/oauth-login-flow.test.ts:190`（interactive=false 不启动授权、不调用 handler）、`oauth-runtime.test.ts:167`、`:204`（失败后无注册请求、无 `/authorize` 请求）。“没有任何监听端口被打开”没有直接断言，只靠上述代码路径保证。
- **“运行时 provider 不提供 `saveClientInformation`”这一原稿设想已被取代**：实现里 provider 在两种模式下都实现了 `saveClientInformation`（`:204`），但非交互模式下没有已保存 client information 时 `clientInformation()` 直接抛 `mcp_auth_required`（`:193`），SDK 在发起注册前就被拦下；同时 server 握手前先做**预检** `assertOAuthReady`：没有 token、或 token 已过期且无 refresh token 就直接 `mcp_auth_required`，不发请求（`oauth/oauth-transport.ts:50-62`，调用点 `adapters/mcp/stdio-mcp-tool-source.ts:344-351`）。已验证：`oauth-runtime.test.ts:89`（无登录 → 零请求）、`:167`（refresh 被拒 → 注册数不变）、`test/cli/mcp-oauth-cli.test.ts:151`、`:162`。SDK 自身的 `OAuth client information must be saveable for dynamic registration` 检查（`@modelcontextprotocol/sdk@1.32.2` `client/auth.js:315`）因此没有被用作防线，不再依赖它。
- 运行时需要写回的只有 refresh 后的新 token（`saveTokens`），见「并发刷新与文件锁」。

### 失败码

只引入三个固定码，错误消息不含 token、授权码、`code_verifier`、响应体或 URL 查询参数（`oauth/oauth-errors.ts:10-39`）：

| 码 | 含义 |
| --- | --- |
| `mcp_auth_required` | 缺少可用凭据：无 token 文件、无 refresh token、refresh 被拒、刷新后仍 401，或流程需要交互（运行时）。**refresh 时授权服务器不可达/网络错误也归此码**（见下） |
| `mcp_scope_insufficient` | 403 `insufficient_scope`，step-up 重试用尽仍失败；或 token 无法 step-up（无 refresh token） |
| `mcp_oauth_failed` | 其余失败：发现失败、授权服务器未声明/不支持 PKCE S256、缺 PRM、非 https/loopback 的端点、`resource` 不一致、token 文件权限或格式非法、文件锁失败、token 格式非法 |

**边界已定（与原稿倾向相反）**：refresh 时网络错误或授权服务器 5xx，运行时也报 `mcp_auth_required`。原因是 SDK 的 `auth()` 在 refresh 抛出非 `OAuthError` 或 `ServerError` 时直接放弃 refresh、转去开始一次新授权（`@modelcontextprotocol/sdk@1.32.2` `client/auth.js:354-378`），而非交互 provider 的 `redirectToAuthorization()` 只能抛 `mcp_auth_required`；`invalid_grant` 则由 SDK 调 `invalidateCredentials("tokens")` 后同样走到这里（`auth.js:186-200`）。所以**运行时无法区分“凭据被撤销”与“授权服务器暂时不可达”**。已验证（假服务器）：`oauth-runtime.test.ts:167`（refresh 被拒 → `mcp_auth_required` 且本地登录被清除）、`:185`（授权服务器不可达 → 同码，**本地登录被保留**）。两种情形给用户的提示相同（“请 login”），对网络故障是误导，列入「后果」与「未验证清单」。SDK 对真实授权服务器的各种撤销/故障响应形态是否都落入这两条路径，待核。

CLI 退出码（已实现、已验证）：

- 运行时启动期（握手/预检）三个码一律 **exit 1**，stderr 为 `formatCliError` 的固定文本（`src/cli/mcp-invocation.ts:68-74`；`test/cli/mcp-oauth-cli.test.ts:151`、`:185`）。`mcp_auth_required` 附带 `run nexora mcp login <server>`；`mcp_oauth_failed` 如果由凭据文件问题引起，附带固定的存储原因，如 `mcp_oauth_failed (mcp_oauth_store_insecure)`，不含路径与内容（`src/cli/output.ts:8-25`）。
- 缺少 `--allow-mcp-network`：**exit 2**，`mcp_network_not_allowed`，在任何请求之前（`mcp-invocation.ts:35-38`）。`assertOAuthReady` 里同样检查同意并报 `mcp_oauth_failed`（`oauth/oauth-transport.ts:51`），是第二道防线，CLI 正常路径不会走到。已验证：`oauth-runtime.test.ts:102`、`mcp-oauth-cli.test.ts:176`。
- 握手之后某次工具调用才失败：不退出进程，该工具调用以同名固定码失败，该 server 在本 invocation 内标记为不可用，不再重连（`adapters/mcp/stdio-mcp-tool-source.ts:308-313`；已验证 `oauth-runtime.test.ts:204`）。

与 ADR-0044 一致，认证失败会让该 server 在本次 invocation 内保持不可用；握手阶段的失败使整个 invocation 失败，不静默跳过（`stdio-mcp-tool-source.ts:371-372`、`:408-410`）。

登录命令自己的固定码见「登录命令」一节。

### 与 ADR-0044「不重发请求」的关系

ADR-0044 规定工具调用失败不重试、SSE 断流只重放不重发。OAuth 引入两处会**重新发送同一个 POST**：401 刷新后重试、403 step-up 后重试。

这两处被允许，前提是（规范 + 假设）：401/403 是授权层在**执行前**拒绝请求，工具未被执行，因此重发不会造成重复副作用。这是对 ADR-0044 的一个有范围的收窄，不是放宽：

- 只在响应为 401（SDK 单次：`_hasCompletedAuthFlow`，401 刷新后仍 401 则失败，`streamableHttp.js:331-333`）或 403 `insufficient_scope` 时重发，其它失败仍不重试；
- 一个调用的重发次数有硬上限（见下）；
- 假设"服务器不会先执行再返回 401"来自规范对 401 的定义，不是我们能验证的事实，在后果里如实记录。已验证（假服务器）：`oauth-runtime.test.ts:196`（401 后刷新并重试）、`:267`（step-up 后重试）。

### 403 insufficient_scope 的 step-up

- **已实现：最多 step-up 重试 2 次**（首发 + 2 次重试，第 3 个 403 即失败），仍失败报 `mcp_scope_insufficient`。计数位置已定：**我们自己的 guarded fetch 包装**，不是 SDK 也不是 provider——`oauth/oauth-fetch.ts:53`（`maxStepUpRetries = 2`）、`:83-89`（对同源 403 且 `WWW-Authenticate` 含 `error="insufficient_scope"` 的响应计数，超限抛 `mcp_scope_insufficient`）、`:90-92`（成功响应清零）。运行时再把 `mcp_auth_required` 且已见 insufficient_scope 的情形改判为 `mcp_scope_insufficient`（`oauth/oauth-transport.ts:97-105`）。已验证：`oauth-runtime.test.ts:277`（恰好 3 次 `tools/call`，且假服务器每次返回不同的 `scope="step-N"`，所以证明的是我们的计数而不是 SDK 的同头保护，见 `test/fixtures/mcp-oauth-fakes.ts:354-356`）、`:289`（无 refresh token 的 token 是 scope 问题而不是缺登录，且不发起授权）。
- 运行时的 step-up **不能打开浏览器**，因此它只能做非交互的动作：由 SDK 的 `auth()` 带 challenge 里的 `scope` 用 refresh token 重新取 token 并重试。已验证（假服务器按 `upscopeOnRefresh` 配置放大 scope）：`oauth-runtime.test.ts:267`。
- 待核（重要，未改变）：refresh 授权（RFC 6749 §6）通常不允许放大 scope。**假服务器被配置成会放大，所以这个测试不能说明真实授权服务器的行为。** 预期在多数真实授权服务器上，运行时 step-up 只对"先前 token 窄于原授权"的情形有效，否则两次尝试后落入 `mcp_scope_insufficient`，提示用户重新 `login`。验证前不应对外承诺。
- `login` 如何带入新增 scope：**没有 `--scope` 参数**（`mcp-login.ts:185` 只允许 `--config --open --callback-port --allow-mcp-network`）。scope 由 SDK 选：401/403 challenge 的 `scope` → PRM 的 `scopes_supported` → 配置里的 `auth.scope`（`@modelcontextprotocol/sdk@1.32.2` `client/auth.js:274`）。所以要拿更宽的 scope，目前的办法是改配置 `auth.scope` 后重新 `login`。这个选择顺序是源码阅读所得，没有专门的测试，待核。
- SDK 的 `StreamableHTTPClientTransport` 自带升级保护，只是"同一个 `WWW-Authenticate` 头第二次出现即失败"（`_lastUpscopingHeader`，`streamableHttp.js:355-366`），不限制次数；次数上限由我们的 guarded fetch 强制，如上。

### `resource` 参数

授权请求与 token 请求（含 refresh）**必须**带 `resource` 参数，标识该 MCP server 的 canonical URI（规范 / RFC 8707，MUST；无论授权服务器是否声明支持）。

- **已实现**：SDK 的 `auth()` 负责设置它；我们的保证有两层：
  - provider 的 `saveDiscoveryState` 要求**必须有 PRM（Protected Resource Metadata）**，否则 `mcp_oauth_failed`，因为没有 PRM 就无法从 server 自己的声明推出 `resource`；并用 SDK 的 `checkResourceAllowed` 确认 PRM 的 `resource` 与配置的 server URL 一致（`oauth/nexora-oauth-provider.ts:300`、`:303`）。注意实现用的是这个检查，不是原稿设想的 `validateResourceURL` 钩子。
  - `redirectToAuthorization` 在把 URL 交给用户前再断言带有 `resource`、`code_challenge`、`code_challenge_method=S256`、`response_type=code`（`:277-281`）。
- 已验证：`oauth-login-flow.test.ts:40`（授权请求带 `resource` + S256）、`:72`（code 交换带 verifier、redirect URI、`resource`）、`:137`（无 PRM 被拒）、`:211`（缺 PKCE/`resource` 的授权 URL 不交给用户）、`oauth-runtime.test.ts:144`（refresh 带 `resource`）。PRM `resource` 与配置 URL **不一致**的情形没有专门的测试，待核（逻辑在 `:303`）。
- **token 与 `resource`/issuer 的绑定，实现与原稿不同**：
  - 凭据文件名由 **server 名 + 规范化 URL** 的 SHA-256 派生（`oauth/oauth-store.ts:91-96`），所以改 URL = 另一个文件 = 未登录，不会把为 A 签发的 token 发给 B（已验证：`oauth-store.test.ts:37`、`:50`）；**改 server 名也会变成未登录**（原稿希望“不含用户可控的 server 名、避免改名即丢登录”，实现没有做到后者）。
  - 记录里存了 `resource` 字段（`oauth-store.ts:67`），但读取路径只校验类型，**没有再与配置比对**（`:419-422`）；绑定靠文件名。
  - issuer：`saveTokens` 把 SDK 传来的 `issuer` 原样存下（`:265`），“refresh token 不会发给另一个授权服务器”是 **SDK 的行为**（`auth.js` 中 `discardIfIssuerMismatch`），我们没有额外比对，也没有专门的测试，待核。

### 出站约束：沿用 boundedFetch

所有 OAuth 请求（PRM 与授权服务器元数据发现、DCR、token、refresh）都经过与 MCP 传输相同的 `boundedFetch` 约束（`adapters/mcp/bounded-fetch.ts:11-19`）：

- `redirect: "error"`——禁止重定向；
- `credentials: "omit"`——禁止 ambient credentials；
- 有超时（按请求，取 server 的 `timeoutMs`；登录与运行使用同一个预算，不另设）。

**已实现**：运行时和 `login` 都只通过 `createMcpOAuthFetch`（`oauth/oauth-fetch.ts:55`）造出的 guarded fetch 发请求——它建在 `boundedFetch` 之上（`:57`），既传给 SDK 的 `fetchFn`/`fetch`，也传给 provider（运行时 `oauth/oauth-transport.ts:65-93`，login `src/cli/commands/mcp-login.ts:222-257`）。guarded fetch 额外保证：

- bearer token 只发给配置的 server 同源；发往其它 origin 且带 `Authorization: Bearer` 的请求直接拒绝（`oauth-fetch.ts:77`）；
- 配置的静态 `headers` 只加到同源请求（`:70-73`），不让 SDK 把它们并进发现/token 请求而送给授权服务器（`oauth-transport.ts:84-86`）；
- 其它 origin（授权服务器、注册端点、PRM 所在 host）需要 `--allow-mcp-network` 同意，且必须是 `https:` 或 loopback `http:`、不带凭据（`:75`、`:28-31`）。

已验证：`oauth-runtime.test.ts:306`（MCP 端点重定向不被跟随，bearer 不离开 origin）、`:316`（token 端点重定向不被跟随）、`:326`（bearer 与静态 header 只留在 server origin）、`:122`、`oauth-login-flow.test.ts:152`（PRM 请求不跟随重定向）。

**缺口（如实记录）**：

- “没有任何请求绕过它”没有穷举式的测试，只有上述行为测试；
- `credentials: "omit"` 与超时在 OAuth 路径上**没有专属断言**（共享代码 `bounded-fetch.ts` 是被 MCP 传输复用的）；
- 原稿要求“URL 不得带凭据或 fragment”：fragment 的缺口已修复，见「已修复的加固项」；
- `authorization_endpoint`、`token_endpoint`、`registration_endpoint`、授权服务器 URL 逐个校验（`nexora-oauth-provider.ts:304-313`）已实现，已验证的只有 `authorization_endpoint` 为非 loopback `http:` 的情形（`oauth-login-flow.test.ts:145`），token/registration 端点走同一段代码但没有专属测试。

`--allow-mcp-network` 要覆盖授权服务器 host：含 OAuth 的 HTTP server 同样需要该开关，缺失时在发出任何请求（包括对授权服务器的发现请求）之前 exit 2 + `mcp_network_not_allowed`（`mcp-invocation.ts:35`；login 见「登录命令」）。该开关仍是布尔值（`hasNetworkTransport`，`src/application/tools/mcp-config.ts:287`），不列出 host，也不预知授权服务器——授权服务器 host 是运行时由 PRM 发现的，不在配置里。本期因此只做到"同一开关授权所有 OAuth 出站"；`login` 打印完整授权 URL（含 host）供用户确认，**没有单独的 issuer host 提示**；issuer 固定进 token 文件并在运行时校验、或 host allowlist，**未做**（见「后果」与「复审条件」）。

### PKCE 与授权服务器能力核对

规范要求客户端在授权前核对授权服务器元数据：`code_challenge_methods_supported` 缺失即**必须拒绝继续**。SDK 1.32.2 的 `startAuthorization` 只在该字段**存在但不含 S256** 时报错，**缺失时放行**（已核对源码：`client/auth.js:788-789`，`metadata.code_challenge_methods_supported && !includes(S256)`）。

**已实现**：我们在 provider 的 `saveDiscoveryState` 里补这一项——元数据缺失、字段缺失或不含 `S256` 都报 `mcp_oauth_failed`，并且发生在注册客户端与发起授权之前（`oauth/nexora-oauth-provider.ts:300-302`）。`login` 总是重新发现（交互 provider 的 `discoveryState()` 只返回内存里的本次结果，`:325-329`），所以这个检查每次登录都会执行；运行时只使用登录时已通过检查并保存的发现结果，且从不发起授权。已验证：`oauth-login-flow.test.ts:120`（缺 `code_challenge_methods_supported`，且无注册请求、只做了元数据请求）、`:130`（不含 S256）、`:137`。SDK 升级需重新核对（见「复审条件」）。

### 客户端注册

优先级（已实现，`oauth/nexora-oauth-provider.ts:34-38` 注释、`:189-202`）：

1. **预注册 `clientId`**（配置提供）：public client，不写 `clientSecret`，永不被服务器回传的信息覆盖（`:206`）。已验证：`oauth-login-flow.test.ts:95`、`oauth-login-redirect.test.ts:83`、`mcp-login.test.ts:506`（用配置的 id，不发注册）。
2. **DCR**（动态客户端注册），授权服务器声明 `registration_endpoint` 时使用，结果（含可能的 `client_secret`）保存在 token 文件的 `clientInformation` 里。已验证：`oauth-login-flow.test.ts:95`。
3. 都不可用：`login` 在注册前就以 `mcp_oauth_failed` 失败（`:317-320`），不在交互里要求用户粘贴。已验证：`oauth-login-flow.test.ts:110`。**没有**“配置了预注册 `clientId` 却使用随机端口而失败时给出明确提示”的实现——这类失败目前只表现为授权服务器拒绝授权页，用户需要自己配 `callbackPort`。

本期**不做** Client ID Metadata Document（CIMD）。规范把 CIMD 排在 DCR 之前（SHOULD），本 ADR 是有意偏离：CIMD 要求我们托管一个公开 HTTPS 元数据文件作为 client_id，而 Nexora 是本地 CLI、没有可托管的位置；这个前置条件不是代码能解决的。复审条件里记录了重启这个决定的触发点。

### 配置与权限

- **已实现**：每个 HTTP server 可选 `auth: { type: "oauth", clientId?, scope?, callbackPort? }`（`src/application/tools/mcp-config.ts:32-38`，解析 `:156-186`）：键严格白名单；`clientId` 可见 ASCII、≤256；`scope` 为 RFC 6749 scope-token、≤512；`callbackPort` 为 1024–65535 的整数。与静态 `Authorization` header（大小写不敏感）同时出现时拒绝（`:161`），在解析层以 `CONFIG_INVALID` 报出。已验证：`test/application/config/resolver.test.ts:192-193`。
- `auth` 配置只允许来自**用户层**与 `--mcp-config`；**项目层与 turn 层禁止**（项目层 `mcp` 整体 `CONFIG_POLICY_VIOLATION`，项目 trust 也不放行，`src/application/config/resolver.ts:68-79`、turn 层同文件）。理由：项目层若能指定 `clientId`、`scope` 或授权服务器相关参数，就能让一次 checkout 诱导用户为攻击者选定的参数授权。已验证：`resolver.test.ts:169-194`、`test/cli/configuration.test.ts:403`。
- `config read` 对 `auth` 的处理**与原稿设想不同**：不是“只给形状”，而是给 `auth: "oauth"` 加上 `clientId` 与 `scope` 的**值**（它们是配置而不是秘密），不给 `callbackPort`，永不涉及 token（`src/cli/commands/config.ts:59`、`mcp-config.ts:304-326`）。`mcp status` 同样显示这些，并加 `authStatus`。已验证：`mcp-oauth-cli.test.ts:94`、`:197`（只断言了 `clientId`，没有单独断言 `scope`）。

### Token 文件与存储

位置 `~/.nexora/mcp-oauth/<key>.json`（`oauth/oauth-store.ts:98-100`），**已实现**：

- 目录 `0700`（`:177`）、文件 `0600`（`:371`）；读写时都拒绝：非目录、group/world 可访问、属主不是当前用户、非普通文件、多硬链接、symlink（`O_NOFOLLOW`），一律 fail closed，报 `mcp_oauth_store_insecure`，不“修复”（`:169-221`）；写入用临时文件 + fsync + 同目录 rename，目录 fsync 尽力而为（`:355-388`）。已验证：`oauth-store.test.ts:73-74`（0700/0600）、`:107`（开放目录与 symlink 被拒）、`:122`（缺失=未登录，损坏文件被下一次登录修复）、`oauth-runtime.test.ts:111`、`mcp-oauth-cli.test.ts:185`。
- `<key>` = `<server 名>-<32 位 SHA-256 前缀>`，输入为 server 名与规范化 URL（`:91-96`；已验证 `oauth-store.test.ts:37`、`:57`（key 不能逃出目录））。
- 内容：`version: 1`、`serverName`、`resource`（规范化 URL）、`updatedAt`、`tokens`（`accessToken`、`refreshToken?`、`tokenType: "Bearer"`、`scope?`、`expiresAt?`、`issuer?`）、`clientInformation?`（DCR 的 `client_id`/`client_secret`/`redirect_uris` 等）、`discoveryState?`（`:53-73`）；上限 64 KiB（`:77`）。过期判断留 30 秒余量（`:79`、`:103`）。
- 只接受 `Bearer` 且字符集为可见 ASCII 的 token，其余（DPoP/MAC、控制字符）`mcp_oauth_failed`（`nexora-oauth-provider.ts:253-256`，防 header 注入）。已验证：`oauth-login-flow.test.ts:231`。
- **Windows 与原稿不同**：原稿设想“在 ACL 机制被验证前 Windows 上 `login` 失败”。**实现没有这么做**：非 POSIX 平台上跳过 mode/属主检查（`:80`、`:184`、`:206`），不设置 ACL，文件的实际保护只取决于用户目录继承的 ACL。**Windows 上没有任何实测**，相关权限测试在 win32 直接跳过（`oauth-runtime.test.ts:112`）。依 ADR-0032，这与“Windows 必须使用只允许当前用户的 ACL”**不一致**，是已知差距，列入「后果」与「复审条件」。

### 并发刷新与文件锁

多个进程（例如同时运行的 `exec`、`tui`、app-server）共享同一份 token。对轮换 refresh token 的授权服务器，两个进程同时 refresh 会使先到的那个之外的 refresh token 失效，从而掉登录。

**已实现的锁**（`oauth/oauth-store.ts`）：

- 自实现的 `open(O_CREAT|O_EXCL)` 锁文件 `<key>.lock`，内容为持有者 pid + 随机 token（`:291-311`）；不新增依赖。
- 取锁等待上限默认 30 秒，超时抛 `mcp_oauth_store_locked`（`:150`、`:308`），对外表现为 `mcp_oauth_failed`，**不绕过锁直接刷新**。
- 陈旧锁：持有进程已不存在（`process.kill(pid, 0)`）、或锁龄超过 5 分钟（默认 `lockStaleMs = 300_000`，**即使属主还活着**）、或内容无法解析且超过 5 秒，则打破：先 rename 到墓地文件再删除，打破前复核内容未变；这里有一个已承认的、不可消除的小竞争窗口（`:314-344` 与文件头注释 `:33-35`）。释放时只在 token 匹配时才删（`:346-353`）。
- 同一异步调用链内可重入（`AsyncLocalStorage`，`:123`、`:278-281`）。
- 所有写（`update`/`delete`）都在锁内（`:239-272`）；`delete` 在目录权限过宽、无法安全加锁时仍允许 `logout` 删除文件（`:264-272`）。
- 已验证：`oauth-store.test.ts:156`（单进程串行无丢更新）、`:166`（可重入、不残留锁文件）、`:176`（活进程持锁则超时并保留对方的锁）、`:187`（属主进程已死则打破）、`:196`（多个真实进程无丢更新）。

**包裹点已选定**（原稿的难点）：provider 的 `tokens()` 发现 access token 已过期（含 30 秒余量）且有 refresh token 时，进入 `#refreshLocked`——取锁 → 重新读文件 → 若别的进程已刷新且仍有效就直接采用 → 否则在锁内调用 SDK 的 `auth()`（用 `AsyncLocalStorage` 标记，使 SDK 内部嵌套的 `tokens()` 读到原始过期记录）→ 写回 → 放锁（`oauth/nexora-oauth-provider.ts:211-247`，`withLock` 在 `:229`，`auth()` 在 `:233`）。即**锁包住整个 `auth()` 调用**，并且在**第一个请求发出之前**主动刷新。已验证：`oauth-runtime.test.ts:144`（刷新只发生一次，过期 token 从未到达 MCP server）、`:233`（同进程两次打开只花一次 refresh token）、`:243`（两个真实进程同时遇到过期 token、授权服务器轮换 refresh token：只有 1 次 refresh 请求、无复用检测、两边都成功）。

**401 触发的 refresh 也在同一把锁内（已修复）**：access token 在时钟上未过期、却被服务器以 401 拒绝时（被撤销、时钟偏差），原先由 SDK 传输层直接调 `auth()`，刷新在锁外，两个进程同时遇到会互相用掉对方的轮换 refresh token。现在 guarded fetch 自己处理“携带 bearer 的请求得到 401”：调用 provider 的 `refreshRejectedToken()`（仅运行时接线，`mcp login` 不传），它取同一把 `store.withLock`，锁内重新读 store，若 access token 已被别的进程换成另一个仍有效的就直接复用、不发 refresh；否则在锁内跑 SDK 的 `auth()`。随后用新 token 重试一次，再 401 报 `mcp_auth_required`。SDK 看不到这个 401，因此不会发起锁外刷新。`invalidateCredentials("tokens")` 对“磁盘上 refresh token 已被别的进程轮换”不清除的缓解仍保留。已验证：`oauth-runtime.test.ts` 的 “two processes whose token is rejected with 401 do not spend the rotating refresh token twice”（两个真实进程，`refreshReuseDetected` 为 0、refresh 请求恰 1 次）与 “two openings in one process whose token is rejected with 401 refresh once”。多进程用例加载 `dist/`，运行前需 `pnpm build`。

### 日志与泄露面

token、授权码、`code_verifier`、`client_secret` 不进入：日志（ADR-0041 三套投影）、journal / session storage（ADR-0032）、遥测、doctor bundle、`config read`、错误消息、`mcp status` 输出。provider 与 store 模块本身不记录日志；错误类型只携带固定文本与固定原因码，不携带路径与记录内容（`oauth/oauth-errors.ts`、`oauth-store.ts:36`）。

已验证（sentinel 检索，假服务器）：`test/cli/mcp-oauth-cli.test.ts:197`（使用已保存登录后，stdout/stderr、日志、state 目录、`config read`、doctor bundle 均无 token/refresh token/client secret）、`test/cli/mcp-login.test.ts:515`（登录失败时本次 `state` 不出现在 stdout/日志/文件里）、`oauth-login-flow.test.ts:247`、`mcp-oauth-cli.test.ts:94`（`mcp status` 不含 token）。缺口：遥测导出（ADR-0043）没有专属断言；journal 只通过 state 目录扫描间接覆盖。

**唯一例外**：授权 URL 本身会被打印到 stderr（见「登录命令」），其中含本次一次性的 `state`——所以 stderr **不是**完全不含秘密。授权 URL 不含 `code_verifier`、token 或授权码。

### 登录命令（`nexora mcp login` / `logout`）

实现于 `src/cli/commands/mcp-login.ts`，由 `src/cli/commands/mcp.ts:24-30` 分派。以下是实现中做出的决定，均已按源码核对：

**解析与目标**

- 命令行：`mcp login <server> [--config <path>] [--open] [--callback-port <n>] [--allow-mcp-network]`；`mcp logout <server> [--config <path>]`。位置参数恰好一个且符合 server 名规则，每个选项至多一次，未知选项即无效（`mcp-login.ts:66-98`）。`--callback-port` 必须是 1024–65535 的十进制整数。
- `<server>` 的解析：给了 `--config` 时用该 MCP 文档，**完全覆盖**用户层、不合并；否则用用户配置里的 `mcp.servers`（与运行时同一规则，`:110-138`）。目标必须是 `kind: "http"` 且带 `auth.type: "oauth"`。
- 固定错误码与退出码（全部在 `mcp-login.ts` 内，stderr 一行，不含其它文本）：
  - **exit 2**：`mcp_login_invalid_arguments`（login 参数非法，`:186`）、`mcp_logout_invalid_arguments`（`:327`）、`mcp_server_not_found`、`mcp_server_not_http`、`mcp_server_not_oauth`（`:134-136`）、`mcp_network_not_allowed`（`:190`），以及配置读取失败时的配置错误码（`mcp_config_unreadable` 等，`:122-130`）。
  - **exit 1**：`mcp_oauth_failed`，可带一个原因后缀（`:165-168`）：`mcp_login_denied`（回调带 `error=access_denied`，`:288`）、`mcp_login_timeout`（`:280`）、`mcp_login_port_in_use`（固定端口被占，`:218`）；另有 `mcp_login_listen_failed`、`mcp_login_not_required`（server 没有要求授权，`:271`）与凭据文件问题的 `mcp_oauth_store_*` 原因。
  - **exit 130**：Ctrl-C/中断（`:220`、`:270`、`:279`、`:293-295`、`:311`）。
  - 成功 exit 0，stdout 恰好一行不含秘密的 JSON：`protocol/version/type: "mcp_login"`、`server`、`authStatus: "authenticated"`、`hasScope`、可选 `expiresAt`（`:300-308`）。
  - 已验证：`test/cli/mcp-login.test.ts:369`（每种目标错误各有固定码且 exit 2）、`:399`（参数错误）、`:335`（非法 `--callback-port`）、`:154`、`:422`、`:437`。
- **同意语义**：login 必须有同意，来源是命令行 `--allow-mcp-network` **或**用户配置里持久化的 `allowMcpNetwork`；这项同意同时覆盖授权服务器 host。缺失时 exit 2 + `mcp_network_not_allowed`，此时尚未发出任何请求、尚未绑定任何端口（`:116-121`、`:190`）。给了 `--config` 又给了命令行开关时不读用户配置，所以用户配置损坏也不阻塞（`:112-116`）。已验证：`mcp-login.test.ts:345`、`:355`（用户配置里的同意）、`:362`。

**授权流程**

- **端口优先级**：`--callback-port` > 配置 `auth.callbackPort` > 系统随机端口（`:207-208`；已验证 `mcp-login.test.ts:320`）。
- **先定端口再注册**：回调监听先启动、端口在整个流程里不变，因此 DCR 注册的 `redirect_uri` 与授权请求、code 交换用的完全一致（`:211-216`）。固定端口被占用时直接失败（`mcp_login_port_in_use`），**不回退到随机端口**，且此时没有发出任何请求（已验证 `mcp-login.test.ts:305`）。
- **DCR 与端口冲突的处理**：已保存的注册只有在其 `redirect_uris` 恰好包含本次回调地址时才复用，否则重新注册（`oauth/nexora-oauth-provider.ts:198`、`isRegisteredFor` `:353-356`）。已验证：`mcp-login.test.ts:470`（随机端口：注册的 URI 就是本次地址）、`:483`（固定端口：复用）、`:493`（换了端口：重新注册并成功）、`oauth-login-redirect.test.ts:53`、`:61`、`:68`。
- **交互式 provider 永不复用已存 token**：`tokens()` 在交互模式下总是返回 `undefined`（`:216`），所以每次 `login` 都是一次全新的授权，重新登录覆盖凭据；旧凭据在新授权完成前保持不变（已验证 `oauth-login-redirect.test.ts:37`、`mcp-login.test.ts:224`）。同理交互式 provider 不复用缓存的发现结果，每次重新发现（`:325-329`）。
- 流程：连接 server 发出未认证探测 → 401 → SDK 发现、（需要时）注册、调用 `onAuthorizationUrl` 后以 `UnauthorizedError` 结束（`mcp-login.ts:264-276`）→ 等待回调 → `consumeAuthorizationResponse` 校验 `state`（一次性、常量时间比较；`error=` 或缺 code 都失败，不回显服务器的 `error_description`，`nexora-oauth-provider.ts:174-187`）→ `finishAuth(code)` 交换 token。登录**整体 5 分钟超时**，从回调监听启动起算（`mcpLoginTimeoutMs = 300_000`，`mcp-login.ts:39`、`:216`；已验证 `mcp-login.test.ts:294`：超时、关闭监听、不保存任何东西）。
- 授权 URL **打印到 stderr**（`:244`）；`--open` 才调用系统浏览器，失败不致命、链接仍在 stderr。

**回调监听**（`oauth/login-callback-server.ts`）

- 只绑 `127.0.0.1`，`exclusive`（`:121`）；非 loopback 来源的连接直接销毁（`:91-94`）；`Host` 头必须恰好是 `127.0.0.1:<port>`（防 DNS rebinding，`:101`）。
- 只接受 `GET /callback` 且 `state` 与本次登录期望值**常量时间相等**的请求（期望值由调用方经 `expectedState` 传入，监听自己不生成；`mcp-login.ts` 取自它打印的授权 URL 的 `state`）。其余一律同一个裸 404（含 `state` 错误、缺失或期望值尚未确定），不结算、不关闭监听，继续等待真正的回调直到超时，不泄露端口后面是什么。
- **只处理第一个匹配的请求**：处理后立即停止接受新连接并关闭（`login-callback-server.ts`），之后的请求无法改变结果；回给浏览器的是固定页面，**不回显任何参数**，也不透露成功与否（`:57`、`:109`），并带 `no-store`/CSP 等头（`:59-65`）；头与请求超时 10 秒（`:114-115`）；整体有 deadline（`:127-130`）。
- 已验证：`login-callback-server.test.ts:50-129`（只绑 127.0.0.1、同一裸 404、只处理首个请求且页面不回显、第二个请求不能替换结果、超时、`close()` 释放端口、忙端口报 `port_in_use` 且不泄露系统错误）、`mcp-login.test.ts`（错 `state`：不再失败，而是继续等待并以 `mcp_login_timeout` 结束，不保存、不碰 token 端点；错 `state` 后正确回调仍可完成；错 `state` 洪泛不泄露）、`:259`、`:266`（`access_denied` 映射为固定码、不回显描述）。
- `NexoraOAuthProvider.consumeAuthorizationResponse` 仍校验 `state`（一次性、常量时间），作为第二道防线；两处各自判断，互不依赖对方的错误码。
- 已修复（原缺陷：首个形态合法的回调即使 `state` 错误也会终结登录，本机任何进程可使登录失败）：见「已修复的加固项」。

**浏览器启动**（`oauth/browser-launcher.ts`）

- 命令行的 URL 作为参数数组的一个元素传给 `spawn`，**不拼接命令行字符串**；macOS `open`、Linux `xdg-open`（`:48`、`:54`）；只接受 `http(s)` URL，含空白、控制字符或引号的拒绝（`:44-47`）；`detached`、`stdio: "ignore"`、`unref`，错误被吞掉（`:62-76`）。
- Windows 经 `rundll32 url.dll,FileProtocolHandler <url>`，由 `spawn` 直接启动，**不经 `cmd`、不设 `shell`**，所以 `%VAR%`、`& | < > ( ) ^ !` 都不会被任何解释器处理，URL 原样交给系统协议处理器。URL 先经 `new URL` 规范化、必须是 http/https，序列化结果含空白、控制字符或引号即拒绝。已修复（原实现经 `cmd /d /v:off /c start`，转义集不含 `%`，URL 里的 `%VAR%` 会被展开）：见「已修复的加固项」。**Windows 实机仍未验证。**
- **可注入**：`McpLoginOverrides.browser`（`mcp-login.ts:41-45`、`:231`）让测试替换启动器；没有对应的命令行开关。已验证（mock spawn）：`browser-launcher.test.ts`（含 Windows 参数形状与 `%` 的处理）、`mcp-login.test.ts:448`（`--open` 才调用启动器、URL 作为一个值、启动器失败不致命、不给 `--open` 绝不调用）。**从未真实拉起过任何浏览器。**

**失败与取消时的凭据**

- login 开始前把现有记录读进**内存快照**；provider 在流程中会写入发现结果与客户端注册，而 token 只在成功交换后才写入。任何失败、拒绝、超时、Ctrl-C，在 `finally` 里把快照写回（无快照则删除文件），所以失败的登录不会改变已保存的内容（`mcp-login.ts:195-200`、`:151-158`、`:314`；已验证 `mcp-login.test.ts:282`、`:437`）。
- 代价见「后果」：快照是内存里的，如果另一个进程在这段时间里登录或刷新，会被覆盖。

**logout**（`mcp-login.ts:325-347`）

- **仅清除本地凭据**，不发任何请求，**不撤销 token**，也不删除授权服务器上的 DCR 注册；幂等（不存在也成功）；在凭据文件权限过宽时仍能清除；只清指定 server。stdout 一行 JSON：`type: "mcp_logout"`、`authStatus: "needs-login"`、`removedLocalCredentials`、`remoteRevocation: false`、以及一段说明。已验证：`mcp-login.test.ts:528`、`:550`、`:560`。
- 不撤销意味着：token 已被复制到别处的话，在过期前仍然有效；DCR 注册会留在授权服务器上。RFC 7009 撤销列入「复审条件」。

**`mcp status`**（`src/cli/commands/mcp.ts:24-72`）

- 需要 `--config`；只读本地凭据文件，不发请求；每个 server 报 `authStatus`：`none`（没配 OAuth）/`needs-login`/`authenticated`。过期且无 refresh token 算 `needs-login`（`oauth-store.ts:229`）。
- **凭据文件不安全或损坏时，`status` 报 `needs-login`，而不是报错**（`loginState` 永不抛，`:223-233`；已验证 `mcp-oauth-cli.test.ts:138`）。而运行时遇到同样的文件会报 `mcp_oauth_failed (mcp_oauth_store_insecure)`（`mcp-oauth-cli.test.ts:185`）。两者对同一个文件的说法不一致；`authenticated` 也只表示“有可用或可刷新的 token 记录”，不代表服务器还认它。

### 取舍

#### a) token 存文件，而不是 Keychain

选择：文件（`0600`）。

- ADR-0017 的 Keychain adapter 是**只读**设计：用 `/usr/bin/security find-generic-password`，产品不写、不轮换、不删除，原因是向 `security` 传密钥只能走 argv（`ps` 可见），交互式提示又无法从 CLI 驱动（见 ADR-0045 的"未做 auth login/logout"）。OAuth 需要**写入与每次轮换后的写回**，等于要把 Keychain 改成可写——这需要单独的 ADR（含 argv 泄露、Linux/Windows 矩阵）。本 ADR 不承担这件事。
- 代价是**偏离既有原则**：ADR-0017 写明"明文文件存储不提供"，TECHNICAL_DESIGN §14.2 写"若未来提供不安全文件存储，必须显式启用、二次确认、设置严格文件权限"，ADR-0032 要求"模拟 keychain 不可用时系统不会明文回退"。本方案的 token 文件正是明文持久化。减缓措施：只在用户显式运行 `nexora mcp login` 时创建（不是静默回退）、严格权限、独立目录、不进任何日志与 journal、`logout` 可删除。**这仍然是对上述条款的例外，接受本 ADR 的同时必须修订它们**（**已修订**：ADR-0017 与 TECHNICAL_DESIGN §14.2 已把"OAuth token 文件"写成明确范围内的例外）。"二次确认"没有实现：`login` 本身被当作“显式启用”，也**没有**在首次写入前打印存储位置（实现里没有这一步），待核是否需要补。
- 改成 Keychain 的触发点列在复审条件里。

#### b) 登录默认只打印授权链接，`--open` 才自动打开浏览器

选择：默认只打印（已实现）。

- 授权 URL 的 `authorization_endpoint` 来自 PRM/AS 元数据，即由 MCP server 的运营方决定；默认不替用户启动任何外部程序，用户看到 host 后再自己决定。
- 对 SSH、容器、CI 友好：这些环境里没有可用浏览器，自动打开只会静默失败。
- 避免引入"拉起子进程"这条路径的默认暴露面。`--open` 时的实现细节见「登录命令 · 浏览器启动」：固定的系统 opener、参数数组、只打开通过校验的 URL；Windows 用 `rundll32` 直接启动，也不经 shell。
- 代价：多一步复制粘贴。**授权 URL 不含 `code_verifier`、token 或授权码，但含本次一次性的 `state`**（原稿写“授权 URL 不含秘密”过于绝对）：打印在 stderr，不写入日志文件；所以 stderr 并非完全无秘密——这个 `state` 只在这次尝试内有效、一次性，泄露后的危害是别人可以用它构造一个能让本次登录失败的回调（见「后果」）。

#### c) `callbackPort` 默认随机，可配置固定值

选择：默认随机端口，可通过 `auth.callbackPort` 固定，也可用 `--callback-port` 临时覆盖（后者优先）。

- 回调 server 只监听 `127.0.0.1`（**IPv6 `::1` 不监听**：本期只绑 IPv4，redirect URI 固定为 `http://127.0.0.1:<port>/callback`）、只接受一次、校验 `state`、只接受预期路径与 `Host`、带总超时，完成或超时即关闭（见「登录命令 · 回调监听」）。
- 随机端口避免与本机其他进程冲突、避免固定端口被预先占用的风险；规范允许 `localhost`/loopback redirect，RFC 8252 要求授权服务器对 loopback 接受任意端口——**但不是所有授权服务器都遵守**（真实服务器是否接受随机端口，未验证）。
- 影响注册方式：
  - **DCR + 随机端口**：注册时的 `redirect_uri` 带端口，下一次 `login` 端口不同，已保存的 client information 与新 `redirect_uri` 不匹配。**已实现**：不匹配时 `clientInformation()` 返回 `undefined`，SDK 因而重新注册（`nexora-oauth-provider.ts:198`）。原稿“待核：SDK 在 `clientInformation()` 返回已保存值时不会重新注册”已实测验证：`mcp-login.test.ts:493`。**副作用**：每换一次端口就在授权服务器上多留一个客户端，旧的成为孤儿注册，本地无法清理（见「后果」）。
  - **预注册 `clientId`**：授权服务器通常按精确 `redirect_uri` 校验，需要用户在授权服务器侧登记一个固定地址——此时应配置 `callbackPort`。未配置时仍使用随机端口，**没有额外提示**（见「客户端注册」）。
- 固定端口被占用时 `login` 失败（`mcp_oauth_failed (mcp_login_port_in_use)`，exit 1），不回退到随机端口，避免静默改变用户已登记的 redirect_uri。已验证：`mcp-login.test.ts:305`。

#### d) 与"凭据不落配置文件"原则的关系

README 的原则是不把凭据写进配置文件或命令参数。本方案如下处理：

- **token 不在配置文件里**。配置里只有非秘密的 `auth` 描述（`clientId`、`scope`、`callbackPort`）；token、refresh token、DCR 的 `client_secret` 保存在独立的 `0600` 文件，位于 `~/.nexora/mcp-oauth/`，与 `~/.nexora/config.jsonc` 分离，因此 `config read`、配置分层与 trust 机制从不接触它们。
- **静态 `headers` 里的明文 token 是项目当前已接受的例外**（ADR-0044 允许 HTTP server 带 `headers`，`mcp status` 只显示 header 名称）。本 ADR **不改变它**：不禁用、不弃用、不迁移。如实记录的含义是：采用 OAuth 之后，操作者仍然可以、也仍可能因为服务器不支持 OAuth 而继续把明文 token 写进 `headers`——这不是被本 ADR 修复的问题，而是被本 ADR 保留的现状。
- 因此两者并存时：OAuth 解决的是"有 OAuth 的 server 不必再把会过期的 token 写进配置"，不是"配置里不会再出现凭据"。

## 替代方案

### 运行时遇到 401 就交互式登录

用户体验最顺，但会在 Turn 中途弹浏览器、阻塞等待用户，破坏取消与超时语义，且在 exec/app-server/CI 里根本无法完成。未采用；登录与运行分离是核心决策。

### 把 token 放进 macOS Keychain

见「取舍 a」。可写 Keychain 需要单独 ADR，且 Linux/Windows 没有对应 adapter。未采用，作为后续方向。

### 引入 `@napi-rs/keyring` 或其他 native 依赖

打破依赖 allowlist 与"无 native 依赖"的既有选择（ADR-0017）。未采用。

### 自己实现 OAuth 协议

发现、PKCE、DCR、refresh、resource 参数、WWW-Authenticate 解析都要自己维护，且规范在持续变化（2025-11-25 新增 CIMD）。SDK 已提供，选择使用 SDK，并补我们需要的约束（PKCE 缺失检查、重试上限、boundedFetch）。

### 允许项目层声明 `auth`

未采用，理由见「配置与权限」。

### 同时做 Client ID Metadata Document

需要托管公开 HTTPS 元数据文件，不是本期能解决的前置条件。未采用，见复审条件。

### 同时做 `client_credentials` / `private_key_jwt`

适合无人值守的服务账号场景，需要另一套凭据来源与密钥存储（私钥更敏感）。与本期"交互式用户授权"目标不同。作为后续阶段列入，不在本期。

### logout 时向授权服务器撤销 token（RFC 7009）

需要授权服务器支持 revocation 端点、发现该端点、处理撤销失败时本地是否仍清除、DCR 注册是否一并删除，这些在没有真实服务器可对照的情况下无法验证。本期 `logout` 只清除本地凭据，并在输出里明确 `remoteRevocation: false`。未采用，见复审条件。

## 后果

以下均已按源码核对；未标明的限制都是实现任务如实汇报、并经核对属实的。

- **明文 token 文件**：本方案在磁盘上持久化可用的 refresh token，是对 ADR-0017"明文文件存储不提供"与 ADR-0032"keychain 不可用不明文回退"的**有意例外**。主要防护是文件权限；同一用户下的其他进程、备份工具、云同步目录（若用户把 `~` 同步）都可能读到它。接受本 ADR 须同时修订这些条款（**已修订**：ADR-0017 与 TECHNICAL_DESIGN §14.2 已写入该例外）。
- 静态 `headers` 里的明文 token 仍被接受（本 ADR 不改变），文档不得因为有了 OAuth 而暗示配置里不再会有凭据。
- **授权 URL 打印在 stderr，带本次一次性的 `state`**，因此 stderr 不是完全无秘密（`mcp-login.ts:244`）。被重定向到日志文件或 CI 日志的 stderr 会留下它；它不含 `code_verifier`、token、授权码。
- **失败/取消时从内存快照恢复旧凭据，存在被覆盖的小窗口**：login 期间另一个进程同时登录或刷新 token，会在 login 失败的 `finally` 里被快照覆盖（`mcp-login.ts:151-158`、`:314`）。快照恢复本身是原子写，但不是对另一个进程的写做合并。
- **固定回调端口 + DCR 时换端口会重新注册**：每次换端口都在授权服务器上留下一个孤儿客户端；`logout` 删除整个本地文件（含 `clientInformation`），下一次 `login` 也会再注册一个。本地没有清理手段，需要用户在授权服务器侧清理。
- **运行时无法区分网络故障与撤销**：SDK 把刷新被拒（`invalid_grant`）与授权服务器不可达都归为需要重新授权，运行时统一报 `mcp_auth_required`（`nexora-oauth-provider.ts:240`，`oauth-runtime.test.ts:167`、`:185`）。网络暂时不通时用户会被提示“请重新 login”，而重新 login 并不能解决问题。两者在本地凭据上的结果也不同：被拒的 `invalid_grant` 会清除本地 token，不可达则保留。SDK 对 `invalid_client`/`unauthorized_client` 还会清除 token、client 与发现结果（`auth.js:190-193`，据源码，无测试）。
- **文件锁是咨询锁**：属主进程死亡，或锁龄超过 5 分钟（即使属主还活着），锁会被打破；打破有已承认的小竞争窗口；取锁超时 30 秒报 `mcp_oauth_failed`；**NFS 与网络盘不保证 `O_EXCL` 语义**，未验证；**Windows 不校验 POSIX 权限位**，也不设置 ACL。过期触发与 401 触发的 refresh 都在锁内（见「并发刷新与文件锁」）。
- **`mcp status` 对不安全凭据文件显示 `needs-login` 而不是报错**，与运行时报 `mcp_oauth_failed (mcp_oauth_store_insecure)` 不一致。
- 回调监听只对与本次期望值相同的 `state` 结算，本机其它进程发错误 `state` 只会得到裸 404、不能终结登录（已修复，见「已修复的加固项」）。剩余风险：已知 `state` 的一方（它出现在打印到 stderr 的授权 URL 里）仍可抢先发出匹配的回调，使本次登录以其提供的 `code` 失败；这要求能读到 stderr，且伪造的 `code` 换不到 token。
- 运行时授权服务器 host 由 PRM 动态发现，来自 MCP server 运营方；`--allow-mcp-network` 仍是一个布尔同意，不列出 host，也没有 host 固定。恶意或被攻陷的 MCP server 可以把客户端指向其选定的授权服务器（规范对此依赖 https 与用户在授权页看到的 host）。本期缓解是 `login` 把完整授权 URL 打印给用户、`resource` 绑定与 PRM 一致性检查、不跟随重定向、bearer 不发往其它 origin；更强的固定/allowlist 待核。
- 401/403 后的请求重发是对 ADR-0044"不重发"的收窄例外，依赖"授权层在执行前拒绝"这一假设；若某服务器违背它，会出现重复副作用，目前没有可检测手段。
- SDK 的 PKCE 检查比规范宽松、transport 的 step-up 保护不限次数——两处都由我们自己补强（`nexora-oauth-provider.ts:300-302`、`oauth-fetch.ts:83-89`），说明我们在依赖 SDK 行为的同时仍承担规范合规责任；SDK 升级需重新核对（尤其是 `auth.js` 中 refresh 失败后的分支、`discardIfIssuerMismatch`、scope 选择顺序）。
- 运行时 step-up 无法打开浏览器，多数情况下预计不能真正放大 scope（真实授权服务器未验证），因此 `mcp_scope_insufficient` 可能比较常见，用户需要改 `auth.scope` 后重新 `login`。
- **`logout` 仅清除本地凭据，不撤销 token**：被复制出去的 token 在过期前仍然有效；不删除 DCR 注册。RFC 7009 撤销列入复审条件。
- Windows：不校验权限位、不设置 ACL，无实测，与 ADR-0032 对 Windows ACL 的要求有差距。
- 凭据文件名含 server 名：改 server 名等于未登录，需要重新 login。
- `login` 默认不开浏览器，首次使用多一步操作；`--open` 在 Windows 上经 `rundll32` 启动（不经 shell），Windows 实机未验证。
- 新增面：`nexora mcp login/logout`、三个运行时固定码与 login/logout 的固定码、`auth` 配置字段与 token 文件格式，`help`、`mcp status`（`authStatus`，已做）已同步；doctor 对 OAuth 凭据的专门检查已在阶段 7 补齐（`doctor` 新增 `mcp-oauth` 检查，复用 `oauth-store.loginState` 只输出 `authenticated`/`needs-login` 计数，不泄露 token/路径；见 ADR-0042 与 `test/cli/doctor.test.ts`）。
- 无新增运行时依赖；`pnpm verify:pack` 通过，依赖 allowlist 不变。

## 已修复的加固项

合入后的源码核实发现三个缺陷与一个设计偏差，先写在当时代码上会失败的复现测试，再修，每项一个提交。**以下“已验证”仍只指 loopback 假服务器与 mock spawn，没有真实环境验证。**

| 项 | 原行为 | 现行为 | 测试 |
| --- | --- | --- | --- |
| Windows 浏览器启动经 `cmd` 展开 `%VAR%`（安全） | `cmd /d /v:off /c start "" <url>`，转义集只含 `& \| < > ( ) ^`，不含 `%`；授权 URL 来自授权服务器元数据（不可信），`%VAR%` 会被 `cmd` 展开 | `rundll32 url.dll,FileProtocolHandler <href>` 直启，不经 shell，`%` 与运算符原样保留；URL 先经 `new URL`、仅 http/https、含空白/控制字符/引号即拒绝；macOS/Linux 不变。选 `rundll32` 而非 `powershell Start-Process`：不引入第二个有自己引号规则的解释器，也无启动开销 | `browser-launcher.test.ts`：“never routes a Windows URL through a command interpreter, so %VAR% and operators stay literal”、“spawns the Windows opener directly with the URL as the last single argument”、“refuses whitespace, control characters and quotes on every platform” |
| 错误 `state` 的回调终结登录（拒绝服务） | 首个 `GET /callback` 且 `state` 非空即结算，本机任何进程发一个错 `state` 就能让登录失败 | 监听只对与调用方传入的 `expectedState` 常量时间相等的请求结算；错 `state` 得到同一个裸 404，不结算、不关闭，继续等到真回调或超时；其余约束不变。`consumeAuthorizationResponse` 的校验保留为第二道防线，两处互不依赖对方的错误码 | `login-callback-server.test.ts`：“a request with the wrong state gets the same bare 404, settles nothing and keeps listening”、“a flood of wrong states cannot end, slow or probe the listener”、“matches nothing until the caller knows the state, then only that state”、“times out when only wrong states ever arrive”；`mcp-login.test.ts`：“a callback with the wrong state does not fail the login: it waits and ends by timeout, saving nothing”、“a wrong state followed by the real callback still completes the login”、“a flood of wrong states leaks nothing and does not stop the real callback” |
| 401 触发的 refresh 在锁外（并发） | SDK 传输层直接 `auth()` 刷新，两个进程同时遇到 401 会复用同一个轮换 refresh token，授权服务器报 `invalid_grant`（假服务器 `refreshReuseDetected` 为 1，refresh 请求 2 次） | guarded fetch 接管携带 bearer 的 401：经 `refreshRejectedToken()` 取同一把文件锁，锁内重读 store，别的进程已换成有效新 token 就直接复用、不发 refresh，否则在锁内 `auth()`；用新 token 重试一次，再 401 报 `mcp_auth_required`。非交互 provider 仍不弹浏览器，对外错误码不变 | `oauth-runtime.test.ts`：“two processes whose token is rejected with 401 do not spend the rotating refresh token twice”（真实多进程）、“two openings in one process whose token is rejected with 401 refresh once” |
| endpoint URL 的 fragment 未被拒绝（设计偏差） | `isAllowedAuthorizationUrl` 只查 userinfo 与协议 | 非空 fragment 即拒绝（空 `#` 序列化后等于没有）；覆盖授权服务器 URL、授权/token/注册端点、`redirectToAuthorization`、所有跨 origin 请求 | `oauth-fetch-url.test.ts`；`oauth-login-flow.test.ts`：“refuses an authorization endpoint that carries a fragment” |

明确**没有**改变：refresh 的网络错误/授权服务器 5xx 仍统一归 `mcp_auth_required`（已知取舍，见「失败码」与「后果」）；没有 `--scope`、没有 `clientSecret`；凭据文件命名不变；`config read` 展示不变。

## 验证

接受前的门槛对照（门槛原文保持不变；“状态”是本次按源码与测试逐条核对的结果。**所有“已验证”都只指 loopback 假服务器**）：

| # | 门槛 | 状态 | 证据与缺口 |
| --- | --- | --- | --- |
| 1 | 假授权服务器 + 假 MCP server 端到端：login 走完授权码 + PKCE S256；文件 `0600`、目录 `0700`；运行时用已保存 token 握手与调用；授权与 token 请求都带 `resource` | 已验证（假服务器） | `mcp-login.test.ts:154`、`oauth-login-flow.test.ts:40`、`:72`、`oauth-store.test.ts:73-74`、`oauth-runtime.test.ts:75` |
| 2 | 运行时不交互：无 token 文件 → `mcp_auth_required` 且零出站请求；refresh 被拒 → `mcp_auth_required`；`redirectToAuthorization` 从未被运行时调用、没有监听端口、没有注册请求 | 已验证（假服务器），一处无直接断言 | `oauth-runtime.test.ts:89`、`:167`、`:204`、`oauth-login-flow.test.ts:190`、`mcp-oauth-cli.test.ts:151`、`:162`；“没有监听端口”只靠代码路径 |
| 3 | 403 `insufficient_scope`：重试恰为 2 次后报 `mcp_scope_insufficient`，challenge 每次不同也不超过 2 次 | 已验证（假服务器） | `oauth-runtime.test.ts:277`（3 次 `tools/call`，`scope="step-N"` 每次不同）、`:289`、`:267` |
| 4 | 并发刷新：两个进程同时遇到过期 token、授权服务器轮换 refresh token——只发生一次 refresh | 已验证（假服务器），**过期触发与 401 触发两条路径** | `oauth-runtime.test.ts:233`、`:243`；401 路径：“two processes whose token is rejected with 401 …”、“two openings in one process whose token is rejected with 401 …” |
| 5 | 出站约束：所有 OAuth 请求经 `boundedFetch`：重定向被拒、无 credentials、超时生效；`http:` 非 loopback、带凭据/fragment 的 endpoint 被拒；缺 `--allow-mcp-network` 时 exit 2 且无任何出站请求 | 已验证（假服务器） | 重定向：`oauth-runtime.test.ts:306`、`:316`、`oauth-login-flow.test.ts:152`；非 loopback `http:` 授权端点：`:145`；无同意零请求：`oauth-runtime.test.ts:102`、`mcp-login.test.ts:345`、`mcp-oauth-cli.test.ts:176`。fragment 被拒：`oauth-fetch-url.test.ts`、`oauth-login-flow.test.ts`（“refuses an authorization endpoint that carries a fragment”）。`credentials:"omit"`/超时：`bounded-fetch.test.ts`；token/registration 端点：`oauth-login-flow.test.ts`（“refuses a token or registration endpoint…”） |
| 6 | PKCE：元数据缺 `code_challenge_methods_supported` 或不含 `S256` 都拒绝 | 已验证（假服务器） | `oauth-login-flow.test.ts:120`、`:130` |
| 7 | 泄露面：sentinel 在日志、journal、遥测、doctor bundle、`config read`、错误消息、`mcp status` 中检索均不得出现 | **部分** | `mcp-oauth-cli.test.ts:197`、`:94`、`mcp-login.test.ts:515`、`oauth-login-flow.test.ts:247`；遥测导出：`otlp-json.test.ts`（token/authorization/secret 键被白名单过滤）。剩余缺口：journal 仅经 state 目录扫描间接覆盖；stderr 上的授权 URL 含一次性 `state`（已知例外） |
| 8 | 配置：项目层 `auth` → `CONFIG_POLICY_VIOLATION`；`--mcp-config` 与用户层可用；`auth` 与静态 `Authorization` 同时出现被拒 | 已验证 | `resolver.test.ts:169-194`、`configuration.test.ts:403`、`mcp-login.test.ts`（`--config` 路径） |
| 9 | 文件安全：权限过宽、symlink、半写、损坏都 fail closed；resource 与 issuer 不匹配时 token 视为不可用 | **部分** | 权限/symlink/损坏：`oauth-store.test.ts:107`、`:122`、`oauth-runtime.test.ts:111`、`mcp-oauth-cli.test.ts:185`；改 URL → 未登录：`oauth-store.test.ts:50`；记录内 `resource` 被篡改 → `mcp_auth_required`（`assertOAuthReady` 现比对）：`oauth-runtime.test.ts`；issuer 不匹配不发送 refresh token：`oauth-runtime.test.ts`。剩余缺口：“半写文件”由原子写保证，无注入崩溃的测试 |
| 10 | `callbackPort`：随机与固定；固定端口被占用失败不回退；`state` 不匹配（不结算、继续等待）、非预期路径、重复回调都被拒；DCR 在 `redirect_uri` 变化时重新注册 | 已验证（假服务器） | `mcp-login.test.ts:305`、`:320`、`:234`、`:248`、`:493`；`login-callback-server.test.ts`（错 `state` 的裸 404/洪泛/超时）；`oauth-login-redirect.test.ts:68` |
| 11 | `--open`：未提供时绝不启动外部进程；提供时只对通过校验的 URL 调用固定 opener 且不经 shell | 已验证（**mock spawn**），Windows 为 `rundll32` 直启、不经 shell，实机未验证 | `browser-launcher.test.ts`、`mcp-login.test.ts:448`；从未真实拉起浏览器 |
| 12 | `pnpm verify:pack`：依赖 allowlist 不变 | 已验证 | 本次在构建后运行通过：104 个依赖包均在 allowlist |
| 13 | 至少一次对真实远程 OAuth MCP server 的手工联调记录（本地 macOS），记录授权服务器类型与是否 rotate refresh token | **已满足** | 2026-12-18 ardot（腾讯 SSO，真实远程）login + 运行时调用成功，见「联调记录」；另有本地 `simple-auth` 基础链路全通。refresh 轮换/撤销/并发仍待真实环境补测 |

本次同步时运行的整体验证：`pnpm build` 后 `pnpm vitest run`：165 个测试文件、2367 通过、5 跳过。（注意：新建 worktree 在 `pnpm build` 之前直接运行 `vitest` 会因为缺 `dist/` 而出现大量失败，与本 ADR 无关。）

## 真实环境验收清单

合入后由人工在**真实**支持 OAuth 的远程 MCP server 上手动验证，目的是关闭门槛 13 与「未验证清单」。执行者在每一步记下“实际现象”，不得只写“通过”；把记录追加到本节末尾的“联调记录”。下面“预期”来自本 ADR 的实现事实，若真实现象不同，**以真实现象为准并回头修正本 ADR**。

**准备**

- 一个 Streamable HTTP MCP server，要求 OAuth 2.1，提供 RFC 9728 PRM，授权服务器声明 `code_challenge_methods_supported` 含 `S256`。记录：授权服务器类型与版本、是否支持 DCR、access token 有效期、是否**轮换** refresh token、对 loopback 随机端口 `redirect_uri` 是否接受、被撤销的 refresh token 返回什么 `error`。
- 本机 macOS（门槛要求）；可选补充 Linux（`xdg-open`）与 Windows（`rundll32`）。
- 在**用户配置**或 `--config` 文档里配置 `{ "name": "remote", "url": "https://…", "auth": { "type": "oauth" } }`（可选 `clientId`、`scope`、`callbackPort`）。使用临时 `HOME`/`--state-dir`，避免污染真实环境。
- 能查看授权服务器侧的客户端/授权列表与访问日志，能用抓包或代理查看出站请求（只看目标与路径，不要把 token 贴进记录）。

| # | 步骤 | 预期现象 / 固定码 |
| --- | --- | --- |
| 1 | 未登录时 `nexora mcp status --config <doc>` | `authStatus: "needs-login"`，无请求、无 token 输出 |
| 2 | 未登录时 `nexora exec … --allow-mcp-network` 使用该 server | exit 1，stderr `mcp_auth_required: run nexora mcp login remote`；**无浏览器、无新监听端口（`lsof`）、授权服务器侧无新注册、无对授权服务器的请求** |
| 3 | `nexora mcp login remote --config <doc>`（不带 `--allow-mcp-network`，用户配置里也没有同意） | exit 2，stderr `mcp_network_not_allowed`；抓包无任何出站请求，无端口被绑定 |
| 4 | `nexora mcp login remote --allow-mcp-network --config <doc>`（不带 `--open`） | stderr 打印授权 URL（含 `resource`、`code_challenge`、`code_challenge_method=S256`、`state`）；手动在浏览器打开并同意后，浏览器显示固定页面 “You can close this window…”；终端 exit 0，stdout **仅一行** `{"protocol":"nexora.public.draft","version":0,"type":"mcp_login","server":"remote","authStatus":"authenticated",…}`；授权服务器侧出现一个新注册客户端（若 DCR） |
| 5 | 检查 `~/.nexora/mcp-oauth/` | 目录 `0700`、`remote-<hash>.json` `0600`、无 `.lock`/`.tmp` 残留；stdout/stderr 中**不出现** token/refresh token/授权码；记录 `redirect_uri` 的端口 |
| 6 | `nexora mcp status --config <doc>` | `authStatus: "authenticated"`，无 token 输出 |
| 7 | `nexora mcp login … --open`（macOS `open`；有条件再测 Linux `xdg-open`、Windows `rundll32`） | 系统默认浏览器被拉起并打开授权页；失败（无 opener）不致命，URL 仍在 stderr；记录各平台实际现象，Windows 额外构造一个 URL 含 `%PATH%` 的授权页（测试用授权服务器），确认 `%VAR%` 原样出现在浏览器地址里、没有被展开 |
| 8 | 运行时调用：`nexora exec … --allow-mcp-network` 让模型调用该 server 的工具 | 成功；MCP server 日志里请求带 `Authorization: Bearer`；整个过程无浏览器、无监听端口；授权服务器侧无新的授权/注册请求 |
| 9 | 过期刷新：等到 access token 过期（或在测试授权服务器上缩短有效期） | 下一次调用在**发出首个请求前**自动 refresh，授权服务器只看到 **1 次** `refresh_token` grant（带 `resource`）；调用成功；若服务器轮换，磁盘上的 refresh token 已更新 |
| 10 | 并发刷新：token 过期后同时启动两个 `exec` | 授权服务器只看到 1 次 refresh；两者都成功；没有 `invalid_grant` |
| 11 | 401 触发的 refresh（access token 未过期但在授权服务器侧被撤销）：先单个 `exec`，再同时两个 `exec` | 单个：refresh 并重试成功。并发：这条路径现在也在文件锁内（假服务器已验证），记录真实授权服务器上是否仍出现 `invalid_grant`/掉登录 |
| 12 | step-up：用较窄 `auth.scope` 登录，调用需要更高 scope 的工具 | 预期（多数服务器）：最多重试 2 次后 exit 1 / 工具失败码 `mcp_scope_insufficient`；记录授权服务器对“refresh 请求更大 scope”的实际反应；改 `auth.scope` 重新 `login` 后成功 |
| 13 | 重新登录：已登录状态下再次 `login`；然后再次登录并在授权页点“拒绝”；再来一次并 Ctrl-C；再来一次 5 分钟不操作 | 再次 login：重新出现授权页并覆盖凭据；拒绝：exit 1，`mcp_oauth_failed (mcp_login_denied)`，**旧凭据不变**；Ctrl-C：exit 130，旧凭据不变，无半写文件；超时：exit 1，`mcp_oauth_failed (mcp_login_timeout)`，监听关闭 |
| 14 | 固定端口：`auth.callbackPort` 固定；两次 login；再改一个端口 login；再用 `--callback-port` 覆盖配置值；占用该端口后 login | 同端口两次：授权服务器侧只有 1 个客户端（复用注册）；换端口：新增一个客户端、旧的成为孤儿（记录，用于确认「后果」）；`--callback-port` 优先；端口被占：exit 1，`mcp_oauth_failed (mcp_login_port_in_use)`，无请求发出 |
| 15 | 预注册 `clientId`（若服务器支持）：配置 `clientId`，授权服务器侧登记固定 redirect URI，配 `callbackPort` | login 成功，不发注册请求；不配 `callbackPort` 时记录授权服务器是否拒绝随机端口，以及此时用户看到什么 |
| 16 | `nexora mcp logout remote --config <doc>` | exit 0，stdout 一行 `{"type":"mcp_logout","authStatus":"needs-login","removedLocalCredentials":true,"remoteRevocation":false,…}`；文件被删；抓包**无任何出站请求**；再次 logout：`removedLocalCredentials:false`；`status` → `needs-login`；`exec` → `mcp_auth_required` |
| 17 | logout 之后验证“不撤销”：在 logout 之前手工保存一份 access token（仅测试环境），logout 后直接用它调用 MCP server | 预期仍然有效直到过期（与本 ADR 的说明一致）；授权服务器侧该授权仍在列表里 |
| 18 | 撤销后的行为（a）：在授权服务器侧撤销授权/refresh token，access token 尚未过期时运行 | 记录：仍可用到过期（预期） |
| 19 | 撤销后的行为（b）：access token 过期后运行 | exit 1，`mcp_auth_required: run nexora mcp login remote`；**记录授权服务器实际返回的 `error`（`invalid_grant` 或其它）**，并检查本地凭据：`invalid_grant` 预期被清除（`status` → `needs-login`），其它形态预期被保留；若返回 `invalid_client` 预期 token/client/发现结果全部被清除 |
| 20 | 网络故障：阻断到授权服务器的访问（hosts/防火墙），token 已过期时运行 | 预期同样是 `mcp_auth_required`（**无法与撤销区分**），本地凭据保留（`status` 仍 `authenticated`）；恢复网络后**无需重新 login** 即可恢复。记录这是否符合预期 |
| 21 | 凭据文件不安全：`chmod 644` 凭据文件后 `exec`、`status`、`logout` | `exec`：exit 1，`mcp_oauth_failed (mcp_oauth_store_insecure)`，不含路径；`status`：`needs-login`（已知与运行时不一致）；`logout`：仍能删除文件 |
| 22 | 泄露面：用真实 access/refresh token 的前缀在 state 目录、doctor bundle、`config read`、日志、遥测输出（若启用）中 `grep` | 均无匹配；stderr 上只出现授权 URL（含一次性 `state`） |
| 23 | 记录 | 授权服务器类型/版本、DCR 是否可用、是否轮换 refresh token、对 loopback 随机端口的态度、撤销的实际 `error`、各平台 opener 现象、第 11/12/19/20 步的实际结果 |

**完成后**：全部步骤符合预期（或差异已回写本 ADR）→ 将状态改为 Accepted，并同步修订 ADR-0017 与 TECHNICAL_DESIGN §14.2；任何一步暴露出 token/授权码泄露，立即按「复审条件」处理。

联调记录：

| 日期 | 环境（OS / 授权服务器） | 执行者 | 结果与偏差 |
| --- | --- | --- | --- |
| 2026-12-18 | macOS 14 / MCP Python SDK `simple-auth`（本地 loopback，FastAPI/Starlette + 内存 provider） | wangningbo | 基础链路全通：发现 → PKCE S256 → DCR → 授权（demo_user/demo_password）→ 换 token → 运行时 `get_time`。授权服务器接受 loopback 随机端口。**不支持 refresh token**：元数据声明 `grant_types_supported` 含 `refresh_token`，但 provider `exchange_refresh_token` 抛 `NotImplementedError`；access token 1 小时后过期即 `needs-login` |
| 2026-12-18 | macOS 14 / ardot（腾讯 SSO，`https://ardot.tencent.com/mcp`，真实远程） | wangningbo | `login` + 运行时调用成功。issuer `https://ardot.tencent.com`，DCR 注册，**有 refresh token**，access token 有效期约 15 天。授权服务器类型：腾讯 SSO。refresh 是否轮换、撤销/并发/step-up 未实测（待补，见「未验证清单」） |

## 未验证清单

以下都是**没有在真实环境、或（标注前）没有任何测试**验证过的事项，不得对外当作已验证的能力承诺。已补测试的项标注「已覆盖（loopback 假服务器）」，仅指有自动化断言，不代表真实环境验证：

1. **真实授权服务器**：发现、DCR、PKCE、refresh 轮换、scope 响应、token 响应形态、对 loopback 随机端口的接受度——所有测试都跑在 loopback 假服务器上。
2. **真实浏览器流程**：浏览器对 `http://127.0.0.1:<port>/callback`、`Host` 头校验、额外请求（如 favicon）的实际表现。
3. **系统 opener**：macOS `open`、Linux `xdg-open`、Windows `rundll32 url.dll,FileProtocolHandler` 的实际拉起（现仅 mock spawn 测试，只断言了参数形状）。**Windows 实机**：`rundll32` 是否接受含 `%`、`&`、`#` 的 http(s) URL 并原样交给默认浏览器、URL 过长时的行为，都没有实测。
4. **SDK 对撤销与网络故障的区分**：已知 SDK 不区分、运行时统一 `mcp_auth_required`（假服务器验证了这一点）；真实授权服务器各种撤销/故障响应是否都落在上述路径、`invalid_client` 清除全部状态的行为，仅源码阅读。
5. **step-up 放大 scope**：真实授权服务器对 refresh 请求更大 scope 的反应。
6. **401 触发的 refresh 的多进程并发（真实授权服务器）**：已在假服务器上用两个真实进程验证在锁内只刷新一次；真实授权服务器的轮换/复用检测行为未验证。
7. **Windows**：权限/ACL、`process.kill(pid, 0)` 作为存活探测、文件锁语义——无任何实测。
8. **NFS 与网络盘**：`O_EXCL` 锁语义不保证，未验证。
9. **OAuth 路径上的 `credentials: "omit"` 与请求超时**：**已覆盖（loopback 假服务器）** —— `bounded-fetch.test.ts` 断言不发送 ambient credentials、`redirect:"error"`、超过 `timeoutMs` 的请求被 abort。
10. **PRM `resource` 与配置 URL 不一致、记录内 `resource`/issuer 读取时不一致**：**已覆盖（loopback 假服务器）** —— `oauth-login-flow.test.ts` 拒绝 PRM `resource` 与配置 URL 不一致；`oauth-runtime.test.ts` 拒绝记录内 `resource` 被篡改（`assertOAuthReady` 现比对 `record.resource`，不一致按 `mcp_auth_required` 视为不可用）、issuer 不匹配时不发送 refresh token。其中“记录内 `resource` 读取时不比对”是实测发现的实现缺口，已修复并留测试。
11. **遥测导出（ADR-0043）不含 token**：**已覆盖（loopback 假服务器）** —— `otlp-json.test.ts` 断言 token/authorization/secret 键被属性白名单过滤，构建出的 payload 不含 token 值。
12. **“没有监听端口被打开”（运行时）**：无直接断言。
13. **scope 选择顺序**（challenge → PRM `scopes_supported` → `auth.scope`）：**已覆盖（loopback 假服务器）** —— `oauth-login-flow.test.ts` 依次断言三级优先级。
14. **其它平台**：本任务只在本地 macOS 上跑过测试与 `verify:pack`；Linux/Windows 的 CI 结果未在本任务内核对。

## 复审条件

- 需要 `client_credentials` 或 `private_key_jwt`（无人值守/服务账号）——作为后续阶段单独设计。
- 需要 Client ID Metadata Document：当有可托管的公开 HTTPS 元数据位置（项目官方站点或网关），或主流授权服务器不再支持 DCR 而只支持 CIMD 时。
- 需要把 token 迁入 Keychain/OS credential store：必须先有单独 ADR 解决可写 Keychain（argv 泄露、轮换、Linux/Windows helper 矩阵），并同步更新 ADR-0017。
- 需要 Windows 支持 token 文件的 ACL（验证 ACL 机制后），或多用户/共享机器场景暴露出文件权限不足。
- 需要运行时 step-up 真正放大 scope（涉及"Turn 中间交互授权"的产品决策，目前明确不做）。
- 需要 host allowlist / issuer 固定 / 在 `--allow-mcp-network` 里列出授权服务器 host。
- MCP Authorization 规范或 SDK 的 `OAuthClientProvider`/`auth()` 行为变化（尤其是 PKCE 检查、step-up、client information 绑定、refresh 失败后的分支）；SDK 大版本升级。
- 发现 token、授权码或 `code_verifier` 出现在任何日志、journal、遥测或 bundle 中。
- 需要 `logout` 同时撤销 token（RFC 7009）或删除 DCR 注册。
- 需要运行时区分“凭据被撤销”与“授权服务器暂时不可达”（目前统一为 `mcp_auth_required`，见「失败码」）。
- 真实联调发现 401 或过期触发的 refresh 在并发下仍掉登录（锁已覆盖两条路径，若仍发生说明锁语义或授权服务器行为与假设不符）。
- 需要首次写入前的存储位置提示/二次确认，或 doctor 对 OAuth 凭据的专门检查。
