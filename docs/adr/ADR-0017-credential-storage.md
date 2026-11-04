# ADR-0017：凭据存储

## 状态

Accepted

GitHub Actions run `33180866893` 已在 macOS、Linux、Windows × Node 22.13.1/24.20.0 完成候选加载、write/delete 或预期 headless 分类；无明文 fallback。

## 背景

OpenAI API key、OAuth refresh token 等受管凭据不能进入 session journal、SQLite、artifact、日志或普通配置文件。跨平台 OS credential store 是合理候选，但 native ABI、桌面 session、用户交互和 headless runner 行为不同。

证据见 [OS Keychain Timebox](../spikes/keychain.md)。

## 决策

凭据获取优先级：

1. 环境变量、进程注入或本次显式授权；
2. 经过目标平台验证的 OS credential store；
3. 不可用时要求重新授权、使用环境注入或停止相关功能。

默认不提供明文文件 fallback，也不把受管凭据放入 canonical session storage。

`@napi-rs/keyring@1.3.0` 是阶段 0候选，不是已接受的 production dependency。正式 adapter 必须隔离 native API，分类 no-entry、environment unavailable、interaction required、denied、timeout 和 candidate failure。

Keychain 写入结果不确定时必须尝试清理；若写入已经发起而 cleanup 无法确认，测试和相关操作 fail closed。Fixture 使用稳定 account，使后续运行可以清扫上次中断遗留项。

### 阶段 6 当前安全基线

- `CredentialProvider` 暴露 `status("openai")` 和 `resolve("openai", signal)`，仅支持当前 OpenAI reference。`SafeCredentialProvider` 支持本次显式注入和 `OPENAI_API_KEY`；显式注入优先，失败或无效时不静默回退到环境候选。
- `status` 不执行 resolver、不联网、不打开 keychain、不触发交互，只返回固定枚举：`source` 为 `injected/environment/none`，`status` 为 `available/missing/invalid`，`keychain` 当前固定为 `unavailable`。`available` 仅表示候选已配置且可做本地解析（字符串已通过本地格式检查，callback 尚未执行），**不是远端凭据已验证**。
- 每次 HTTP 请求重新解析凭据，不缓存解析后的 secret。解析默认受 5 秒 deadline 和独立子 AbortSignal 约束，父 Turn 取消及超时都终止来源；子 signal 的即时结算不改变固定 timeout/aborted 分类。忽略取消的候选在迟到 resolve/reject 后也不会恢复发送。secret 非空、无控制字符且最多 8192 个字符；transport 在交给 Node 之前另做 header 校验。
- OpenAI transport 保留旧 `apiKey` 字符串/callback 签名，同时支持 `credentialProvider` 和可选 `credentialRef`；两种输入互斥，构造时拒绝冲突/无效 reference。请求体预算和 pre-abort 检查先于凭据解析。
- 候选异常统一为固定 `CredentialProviderError` code，不保留原始 message、cause 或自定义字段。transport 将缺失、不可用、需要交互、拒绝、超时、无效和候选失败映射为非 retryable 的 `credential_*` protocol failure，abort 保留 model `aborted` 分类；包含旧 callback 抛错在内，凭据失败为零 HTTP、零 retry。
- 本批没有正式 OS keychain adapter、持久化 fallback 或真实 OpenAI 产品装配；不得把本地配置状态描述为 keychain 已接入或远端 auth 成功。

默认回归使用合成凭据和 loopback fake SSE，覆盖 provider 状态/优先级、固定错误与不泄漏、取消/超时/迟到结算、互斥输入，以及 transport→model provider→collector→retry 全链路零 HTTP/零 retry；不需要真实凭据或数据出站。

## 替代方案

### 默认明文 credential 文件

未采用。严格权限不能消除备份、日志、误提交和同用户进程读取风险。

### 只支持环境变量

可作为 keychain 不可用时的安全基线，但长期体验不足；保留为始终支持的优先入口。

### 把凭据写入 journal 或 SQLite

未采用。它扩大恢复、export、backup、retention 和删除边界，违反 ADR-0032。

### 自动吞掉 keychain 错误

未采用。API 不兼容、headless unavailable、权限拒绝和 cleanup 不确定必须被准确诊断。

## 后果

- 不因 keychain 不可用降低为明文存储；
- headless 用户可能需要每次提供环境凭据；
- production 包若采用候选，将增加 native platform packages 和供应链矩阵；
- doctor/auth 命令必须暴露真实 credential backend 状态。

## 验证

接受前必须：

1. 六格矩阵加载候选 native package；
2. macOS/Windows 完成随机 password set/get/delete；
3. Linux 区分 Secret Service 可用与 headless unavailable；
4. write attempted 后 cleanup 不确定使 job 失败；
5. 输出和异常不包含 secret；
6. keychain unavailable 不创建任何明文 fallback；
7. stable fixture account 可清理上次中断残留；
8. 候选不进入公开包，直到正式 adapter 阶段。

## 复审条件

- 候选停止维护或缺少目标平台 prebuild；
- Node baseline、N-API 或 OS credential API 变化；
- 引入 daemon、多用户、远程环境或企业 credential broker；
- 需要 OAuth token 轮换、共享或审计；
- 发现凭据残留、日志泄漏或明文 fallback。
