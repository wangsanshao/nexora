# ADR-0048：MCP OAuth 授权（Streamable HTTP）

## 状态

Proposed

本 ADR 只定设计，尚无实现。接受前必须满足「验证」一节的全部门槛，并同步修订 ADR-0017 / TECHNICAL_DESIGN §14.2 中关于"不提供明文文件存储"的表述（见「决策 · 取舍 a」与「后果」）。ADR-0044 在阶段 7 前五批落地时明确把 OAuth 留作未实现，本文是它的后续。

文中凡标注「待核」的位置，表示依据只来自对 `@modelcontextprotocol/sdk@1.32.2` 源码与 MCP Authorization 规范的阅读，尚未经运行验证，或尚未做出决定；实现批次必须先核实再落地。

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
- 使用 SDK 的 `OAuthClientProvider` 与 `auth()`，**不自写协议**（发现、PKCE、token 交换、refresh、DCR 都由 SDK 承担）。我们只实现 provider（持久化、重定向、client information）与围绕它的约束。
- 授权码 + PKCE（`S256`）。本期**不做** `client_credentials` 与 `private_key_jwt`；它们作为后续阶段列入（见「复审条件」）。

### 登录与运行分离

```
nexora mcp login <server>    交互式：授权码 + PKCE(S256)，把 token 写入 ~/.nexora/mcp-oauth/<key>.json
nexora mcp logout <server>   删除该文件（不向授权服务器发起 revoke —— 待核是否需要）
exec / tui / app-server      运行时只读取已保存 token，必要时自动 refresh；绝不打开浏览器
```

- `login` / `logout` 是用户显式发起的动作，也是**唯一**会触发交互式授权的入口。
- 运行时（exec / tui / app-server）：
  - 没有已保存 token、token 无法使用、refresh 被拒（如 `invalid_grant`）、401 在刷新之后仍然出现：固定报 `mcp_auth_required`，错误信息只提示执行 `nexora mcp login <server>`，不含 URL 参数、token 或授权服务器响应体。
  - 绝不在 Turn 中途打开浏览器、监听回调端口或等待用户输入。
- 运行时 provider 的 `redirectToAuthorization()` 一律抛出（映射为 `mcp_auth_required`），**不能**实现为"打印链接并等待"。
- 运行时 provider **不提供** `saveClientInformation`。SDK 的 `auth()` 在没有 client information 时会走动态注册；缺少该方法会让它在注册前就失败（SDK 源码：`OAuth client information must be saveable for dynamic registration`，待核实测）。同时在 server 握手前先做**预检**：没有 token 文件就直接 `mcp_auth_required`，不发请求——避免运行时因为一个 401 而对授权服务器发起注册这一有副作用的动作。
- 运行时需要写回的只有 refresh 后的新 token（`saveTokens`），见「并发刷新与文件锁」。

### 失败码

只引入三个固定码，错误消息不含 token、授权码、`code_verifier`、响应体或 URL 查询参数：

| 码 | 含义 |
| --- | --- |
| `mcp_auth_required` | 缺少可用凭据：无 token 文件、无 refresh token、refresh 被拒、刷新后仍 401，或流程需要交互（运行时） |
| `mcp_scope_insufficient` | 403 `insufficient_scope`，step-up 重试用尽仍失败 |
| `mcp_oauth_failed` | 其余失败：发现失败、授权服务器不支持 PKCE/S256、违反传输规则（非 https）、`resource` 不一致、token 文件权限或格式非法、文件锁失败、token 端点其它错误 |

边界待核：refresh 时遇到网络错误或授权服务器 5xx（瞬时失败，凭据本身可能仍有效）归 `mcp_auth_required` 还是 `mcp_oauth_failed`。倾向后者，因为此时重新 login 无助于恢复；需在实现批次与退出码一并确定。三个码对应的 CLI 退出码也待核（现有 `mcp_network_not_allowed` 为 2，`mcp_server_unavailable` 为 1）。

与 ADR-0044 一致，认证失败会让该 server 在本次 invocation 内保持不可用；握手阶段的失败使整个 invocation 失败，不静默跳过。

### 与 ADR-0044「不重发请求」的关系

ADR-0044 规定工具调用失败不重试、SSE 断流只重放不重发。OAuth 引入两处会**重新发送同一个 POST**：401 刷新后重试、403 step-up 后重试。

这两处被允许，前提是（规范 + 假设）：401/403 是授权层在**执行前**拒绝请求，工具未被执行，因此重发不会造成重复副作用。这是对 ADR-0044 的一个有范围的收窄，不是放宽：

- 只在响应为 401（SDK 单次，401 刷新后仍 401 则失败）或 403 `insufficient_scope` 时重发，其它失败仍不重试；
- 一个调用的重发次数有硬上限（见下）；
- 假设"服务器不会先执行再返回 401"来自规范对 401 的定义，不是我们能验证的事实，在后果里如实记录。

### 403 insufficient_scope 的 step-up

- 最多 step-up 重试 **2** 次；仍失败报 `mcp_scope_insufficient`。
- 运行时的 step-up **不能打开浏览器**，因此它只能做非交互的动作：按 challenge 中的 `scope`（与已授予 scope 的并集）用 refresh token 重新取 token 并重试。
- 待核（重要）：refresh 授权（RFC 6749 §6）通常不允许放大 scope，授权服务器只会返回不超过原授权范围的 token。因此运行时 step-up 在多数授权服务器上只对"先前 token 窄于原授权"的情形有效，否则两次尝试后落入 `mcp_scope_insufficient`，提示用户重新 `login`。这个行为在验证前不应对外承诺。
- 待核：`login` 如何带入新增 scope——记住上一次 challenge 的 scope，还是显式 `--scope` 参数。规范对初始 scope 的选择顺序是：401 的 `WWW-Authenticate scope` → PRM 的 `scopes_supported` → 省略；`login` 沿用该顺序。
- SDK 的 `StreamableHTTPClientTransport` 自带升级保护，只是"同一个 `WWW-Authenticate` 头第二次出现即失败"（`_lastUpscopingHeader`，源码阅读所得），并不限制次数——challenge 每次不同时它可以一直重试。**2 次的上限必须由我们自己计数并强制**，计数位置（provider 包装或传输外层）待核。

### `resource` 参数

授权请求与 token 请求（含 refresh）**必须**带 `resource` 参数，标识该 MCP server 的 canonical URI（规范 / RFC 8707，MUST；无论授权服务器是否声明支持）。SDK 的 `auth()` 会设置它；我们的 provider 通过 `validateResourceURL` 钩子（或等价检查）确认其等于所配置 server URL 的规范化形式，且不含 fragment，不一致则 `mcp_oauth_failed`。token 文件记录它绑定的 `resource` 与 issuer；运行时读取时若与当前配置的 URL 不一致则视为不可用（防止把为 A 签发的 token 发给 B，规范明确禁止发送非该 MCP server 授权服务器签发的 token）。

### 出站约束：沿用 boundedFetch

所有 OAuth 请求（PRM 与授权服务器元数据发现、DCR、token、refresh）都经过与 MCP 传输相同的 `boundedFetch` 约束：

- `redirect: "error"`——禁止重定向；
- `credentials: "omit"`——禁止 ambient credentials；
- 有超时（按请求；登录与运行使用的预算待核）。

SDK 的 `auth()` 接收 `fetchFn`，传输层已把 `boundedFetch` 注入其中（源码：`fetchFn: this._fetchWithInit`）；`login` 命令自己调用 `auth()` 时必须传入同一个包装，且要有测试证明没有任何请求绕过它。

授权服务器的传输规则与 MCP server 相同：**仅 `https:`，或 loopback 的 `http:`**；URL 不得带凭据或 fragment；发现得到的 `authorization_endpoint`、`token_endpoint`、`registration_endpoint` 都要逐个校验，不信任 PRM/AS 元数据中的任意 URL。

`--allow-mcp-network` 要覆盖授权服务器 host：含 OAuth 的 HTTP server 同样需要该开关，缺失时在发出任何请求（包括对授权服务器的发现请求）之前 exit 2 + `mcp_network_not_allowed`。目前该开关只是一个布尔值（`mcp-invocation.ts` 中 `hasNetworkTransport`），不列出 host，也不预知授权服务器——授权服务器 host 是运行时由 PRM 发现的，不在配置里。本期因此只做到"同一开关授权所有 OAuth 出站"，并让 `login` 在发起授权前把 issuer host 显示给用户；是否把 issuer 固定进 token 文件并在运行时校验、或增加 host allowlist，待核（见「后果」）。

### PKCE 与授权服务器能力核对

规范要求客户端在授权前核对授权服务器元数据：`code_challenge_methods_supported` 缺失即**必须拒绝继续**。SDK 1.32.2 的 `startAuthorization` 只在该字段**存在但不含 S256** 时报错，**缺失时放行**（源码阅读所得，待核实测）。因此需要我们自己补这一项检查（在发现结果上做，具体挂载点待核），缺失或不含 `S256` 都报 `mcp_oauth_failed`。

### 客户端注册

优先级：

1. **预注册 `clientId`**（配置提供，可选 `clientSecret` 引用——不得写入配置明文，待核其来源，倾向环境变量名）；
2. **DCR**（动态客户端注册），授权服务器声明 `registration_endpoint` 时使用，结果（含可能的 `client_secret`）保存在 token 文件中；
3. 都不可用：`login` 失败并提示配置 `clientId`，不在交互里要求用户粘贴。

本期**不做** Client ID Metadata Document（CIMD）。规范把 CIMD 排在 DCR 之前（SHOULD），本 ADR 是有意偏离：CIMD 要求我们托管一个公开 HTTPS 元数据文件作为 client_id，而 Nexora 是本地 CLI、没有可托管的位置；这个前置条件不是代码能解决的。复审条件里记录了重启这个决定的触发点。

### 配置与权限

- `auth` 配置（形状草案，待核）：每个 HTTP server 可选 `auth: { type: "oauth", clientId?, scope?, callbackPort? }`；与静态 `Authorization` header 同时出现时拒绝（歧义）。
- `auth` 配置只允许来自**用户层**与 `--mcp-config`；**项目层禁止**（沿用 ADR-0044：项目层的 `mcp` 整体 `CONFIG_POLICY_VIOLATION`，项目 trust 也不放行）。理由：项目层若能指定 `clientId`、`scope` 或授权服务器相关参数，就能让一次 checkout 诱导用户为攻击者选定的参数授权。
- `config read` 对 `auth` 只给形状（有无、类型），不给具体值，与现有 `mcp` 脱敏一致（哪些字段可显示待核）。

### Token 文件与存储

位置 `~/.nexora/mcp-oauth/<key>.json`：

- 目录 `0700`、文件 `0600`；打开时拒绝 group/world 可访问的目录或文件以及 symlink（与 ADR-0032 对 state 目录的要求一致）；写入用临时文件 + fsync + 同目录 rename，保证不出现半写文件。
- `<key>`：由规范化 `resource` URL 派生的哈希（不含用户可控的 server 名，避免路径穿越与改名即丢登录）；待核具体派生。
- 内容（待核最终 schema，含 `version` 字段）：token、保存时刻与绝对过期时间、client information（DCR 的 `client_id`/`client_secret`、注册时使用的 `redirect_uri`）、issuer、绑定的 `resource`、已授予 scope。
- Windows：POSIX mode 位无意义。依 ADR-0032，Windows 必须使用只允许当前用户的 ACL；在复用状态存储 ACL 机制被验证前，Windows 上 `login` 失败并报 `mcp_oauth_failed`（待核）。

### 并发刷新与文件锁

多个进程（例如同时运行的 `exec`、`tui`、app-server）共享同一份 token。对轮换 refresh token 的授权服务器，两个进程同时 refresh 会使先到的那个之外的 refresh token 失效，从而掉登录。

- 刷新必须在**跨进程文件锁**内按"取锁 → 重新读取文件 → 若 token 已被他人刷新且仍有效则直接采用 → 否则执行 refresh → 写回 → 释放"进行，保证对同一个 refresh token 只有一次 token 请求。
- 不新增运行时依赖（依赖集是 allowlist，见 ADR-0026/0044）：锁用自实现的 `open(O_EXCL)` 锁文件 + 持有者标识 + 陈旧锁处理（超时与持有进程是否存活）。具体实现、超时与陈旧判定待核；取锁失败为 `mcp_oauth_failed`，不得绕过锁直接刷新。
- 难点（待核）：SDK 的 `auth()` 在 401 时内部读取 `tokens()` 并发起 refresh，我们的 provider 无法让"整个 refresh 请求"落在锁内，除非把锁放在 `tokens()` 之前/`saveTokens()` 之后或包住 `auth()` 调用。需要选定包裹点并用多进程测试证明。

### 日志与泄露面

token、授权码、`code_verifier`、`client_secret` 不进入：日志（ADR-0041 三套投影）、journal / session storage（ADR-0032）、遥测、doctor bundle、`config read`、错误消息、`mcp status` 输出。需要新增敏感字段名/键值的脱敏用例，并在测试里以 sentinel 值检索所有这些输出。

### 取舍

#### a) token 存文件，而不是 Keychain

选择：文件（`0600`）。

- ADR-0017 的 Keychain adapter 是**只读**设计：用 `/usr/bin/security find-generic-password`，产品不写、不轮换、不删除，原因是向 `security` 传密钥只能走 argv（`ps` 可见），交互式提示又无法从 CLI 驱动（见 ADR-0045 的"未做 auth login/logout"）。OAuth 需要**写入与每次轮换后的写回**，等于要把 Keychain 改成可写——这需要单独的 ADR（含 argv 泄露、Linux/Windows 矩阵）。本 ADR 不承担这件事。
- 代价是**偏离既有原则**：ADR-0017 写明"明文文件存储不提供"，TECHNICAL_DESIGN §14.2 写"若未来提供不安全文件存储，必须显式启用、二次确认、设置严格文件权限"，ADR-0032 要求"模拟 keychain 不可用时系统不会明文回退"。本方案的 token 文件正是明文持久化。减缓措施：只在用户显式运行 `nexora mcp login` 时创建（不是静默回退）、严格权限、独立目录、不进任何日志与 journal、`logout` 可删除。**这仍然是对上述条款的例外，接受本 ADR 的同时必须修订它们**，把"OAuth token 文件"写成明确范围内的例外；"二次确认"是否需要（`login` 本身是否已满足"显式启用"）待核，倾向 `login` 的首次写入前打印存储位置即可。
- 改成 Keychain 的触发点列在复审条件里。

#### b) 登录默认只打印授权链接，`--open` 才自动打开浏览器

选择：默认只打印。

- 授权 URL 的 `authorization_endpoint` 来自 PRM/AS 元数据，即由 MCP server 的运营方决定；默认不替用户启动任何外部程序，用户看到 host 后再自己决定。
- 对 SSH、容器、CI 友好：这些环境里没有可用浏览器，自动打开只会静默失败。
- 避免引入"拉起子进程"这条路径的默认暴露面。`--open` 时使用固定的系统 opener（macOS `open`、Linux `xdg-open`、Windows `start` 的安全等价写法）、`execFile` + 参数数组、不经 shell，且只打开通过上述 `https:`/loopback 校验的 URL。具体实现与 Windows 细节待核。
- 代价：多一步复制粘贴。授权 URL 不含秘密（含 `state`、`code_challenge`，不含 `code_verifier`），打印是安全的；仍不得写入日志文件。

#### c) `callbackPort` 默认随机，可配置固定值

选择：默认随机端口，可通过 `auth.callbackPort` 固定。

- 回调 server 只监听 loopback（`127.0.0.1`，IPv6 待核）、只接受一次、校验 `state`、只接受预期路径、带总超时，完成或超时即关闭。
- 随机端口避免与本机其他进程冲突、避免固定端口被预先占用的风险；规范允许 `localhost`/loopback redirect，RFC 8252 要求授权服务器对 loopback 接受任意端口——**但不是所有授权服务器都遵守**。
- 影响注册方式：
  - **DCR + 随机端口**：注册时的 `redirect_uri` 带端口，下一次 `login` 端口不同；已保存的 client information 与新 redirect_uri 不匹配。`login` 必须在 redirect_uri 与已保存值不一致时丢弃已保存的 DCR client 并重新注册（SDK 在 `clientInformation()` 返回已保存值时不会重新注册，待核实测）。
  - **预注册 `clientId`**：授权服务器通常按精确 `redirect_uri` 校验，需要用户在授权服务器侧登记一个固定地址——此时应配置 `callbackPort`。`login` 在使用预注册 `clientId` 且未配置 `callbackPort` 时仍使用随机端口，但在失败时给出明确提示；是否直接要求配置，待核。
- 固定端口被占用时 `login` 失败（`mcp_oauth_failed`），不回退到随机端口，避免静默改变用户已登记的 redirect_uri。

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

## 后果

- **明文 token 文件**：本方案在磁盘上持久化可用的 refresh token，是对 ADR-0017"明文文件存储不提供"与 ADR-0032"keychain 不可用不明文回退"的**有意例外**。主要防护是文件权限；同一用户下的其他进程、备份工具、云同步目录（若用户把 `~` 同步）都可能读到它。接受本 ADR 须同时修订这些条款。
- 静态 `headers` 里的明文 token 仍被接受（本 ADR 不改变），文档不得因为有了 OAuth 而暗示配置里不再会有凭据。
- 运行时授权服务器 host 由 PRM 动态发现，来自 MCP server 运营方；`--allow-mcp-network` 仍是一个布尔同意，不列出 host，也没有 host 固定。恶意或被攻陷的 MCP server 可以把客户端指向其选定的授权服务器（规范对此依赖 https 与用户在授权页看到的 host）。本期缓解是 `login` 显示 issuer host、`resource` 绑定、不跟随重定向；更强的固定/allowlist 待核。
- 401/403 后的请求重发是对 ADR-0044"不重发"的收窄例外，依赖"授权层在执行前拒绝"这一假设；若某服务器违背它，会出现重复副作用，目前没有可检测手段。
- SDK 的 PKCE 检查比规范宽松、transport 的 step-up 保护不限次数——两处都需要我们自己补强，说明我们在依赖 SDK 行为的同时仍承担规范合规责任；SDK 升级需重新核对。
- 运行时 step-up 无法打开浏览器，多数情况下不能真正放大 scope，因此 `mcp_scope_insufficient` 会比较常见，用户需要重新 `login`。
- 并发刷新依赖自实现的文件锁；陈旧锁判定错误会造成短时间无法刷新或（最坏）仍然并发刷新，需要由多进程测试约束。
- Windows 本期可能不支持写入 token（待核 ACL）。
- `login` 默认不开浏览器，首次使用多一步操作。
- DCR 会在用户的授权服务器上留下已注册客户端，`logout` 默认不会撤销（待核是否 revoke/删除注册）。
- 新增面：`nexora mcp login/logout`、三个固定错误码、`auth` 配置字段与 token 文件格式，都需要 `help`、`mcp status`（只显示是否已登录，不显示 token——待核）、doctor（待核）与文档的同步。
- 无新增运行时依赖；`verify-pack` 的依赖 allowlist 不变。

## 验证

接受前至少需要（均为待建，列出的是门槛而非已有测试）：

1. fake 授权服务器 + fake MCP server 的端到端：`login` 走完授权码 + PKCE S256，token 文件为 `0600`、目录 `0700`，运行时用已保存 token 完成握手与工具调用；断言授权请求与 token 请求都带 `resource`。
2. 运行时不交互：无 token 文件 → `mcp_auth_required` 且**零出站请求**；refresh 被拒 → `mcp_auth_required`；`redirectToAuthorization` 从未被运行时调用、没有任何监听端口被打开、没有任何注册请求。
3. 403 `insufficient_scope`：重试恰为上限 2 次后报 `mcp_scope_insufficient`，且 challenge 每次不同也不会超过 2 次（验证我们的计数而不是 SDK 的同头保护）。
4. 并发刷新：两个进程同时遇到过期 token、授权服务器轮换 refresh token——断言只发生一次 refresh 请求，两个进程最终都使用有效 token。
5. 出站约束：所有 OAuth 请求（发现、DCR、token、refresh）都经 `boundedFetch`：重定向被拒、无 credentials、超时生效；授权服务器 `http:` 非 loopback、带凭据/fragment 的 endpoint 被拒；缺少 `--allow-mcp-network` 时 exit 2 且无任何出站请求（包含对授权服务器的发现）。
6. PKCE：授权服务器元数据缺 `code_challenge_methods_supported`，或不含 `S256`——都拒绝（覆盖 SDK 放行缺失的缺口）。
7. 泄露面：使用 sentinel 的 token / 授权码 / `code_verifier` / `client_secret`，在日志、journal、遥测输出、doctor bundle、`config read`、错误消息、`mcp status` 中检索，均不得出现。
8. 配置：项目层 `auth` → `CONFIG_POLICY_VIOLATION`；`--mcp-config` 与用户层可用；`auth` 与静态 `Authorization` header 同时出现被拒。
9. 文件安全：目录/文件权限过宽、symlink、半写文件、损坏文件都 fail closed；resource 与 issuer 不匹配时 token 视为不可用。
10. `callbackPort`：随机端口与固定端口；固定端口被占用时失败不回退；`state` 不匹配、非预期路径、重复回调都被拒；DCR 在 `redirect_uri` 变化时重新注册。
11. `--open`：未提供时绝不启动外部进程；提供时只对通过校验的 URL 调用固定 opener 且不经 shell。
12. `pnpm verify:pack`：依赖 allowlist 不变。
13. 至少一次对真实远程 OAuth MCP server 的手工联调记录（本地 macOS），记录授权服务器类型与是否 rotate refresh token——在此之前本 ADR 保持 Proposed。

## 复审条件

- 需要 `client_credentials` 或 `private_key_jwt`（无人值守/服务账号）——作为后续阶段单独设计。
- 需要 Client ID Metadata Document：当有可托管的公开 HTTPS 元数据位置（项目官方站点或网关），或主流授权服务器不再支持 DCR 而只支持 CIMD 时。
- 需要把 token 迁入 Keychain/OS credential store：必须先有单独 ADR 解决可写 Keychain（argv 泄露、轮换、Linux/Windows helper 矩阵），并同步更新 ADR-0017。
- 需要 Windows 支持 token 文件（验证 ACL 机制后），或多用户/共享机器场景暴露出文件权限不足。
- 需要运行时 step-up 真正放大 scope（涉及"Turn 中间交互授权"的产品决策，目前明确不做）。
- 需要 host allowlist / issuer 固定 / 在 `--allow-mcp-network` 里列出授权服务器 host。
- MCP Authorization 规范或 SDK 的 `OAuthClientProvider`/`auth()` 行为变化（尤其是 PKCE 检查、step-up、client information 绑定）；SDK 大版本升级。
- 发现 token、授权码或 `code_verifier` 出现在任何日志、journal、遥测或 bundle 中。
- 需要 `logout` 同时撤销 token 或删除 DCR 注册。
