# OS Keychain Timebox

## 状态

阶段 0 结论已形成。GitHub Actions run `33180866893` 已在 macOS、Linux、Windows × Node 22.13.1/24.20.0 完成候选加载、随机凭据 write/delete 或预期 headless 分类。

## 候选

选择 `@napi-rs/keyring@1.3.0` 作为 timebox 候选：

- N-API Node binding；
- 提供 macOS、Linux glibc/musl、Windows 的预编译 optional packages；
- API 支持异步 password/secret、AbortSignal 和 delete；
- 候选只位于根 devDependencies，不进入公开包。

旧 `keytar@7.9.0` 未进入可执行对比。当前 timebox 的目的不是证明所有库，而是判断一个现代候选能否满足目标矩阵。

## 可执行验证

```text
pnpm spike:keychain -- --write-test
```

测试使用固定 service、按 platform/arch/Node major 稳定的 fixture account，以及每次随机 password。稳定 account 允许下一次运行先清扫同矩阵遗留凭据，同时避免不同 Node major 的并发 job 相互覆盖。

顺序：

```text
清理同 account 的旧 fixture
→ 标记 write attempted
→ set random password
→ get 并精确比较
→ finally delete
→ get 确认缺失
```

输出不包含 service、account 或 password。删除失败、timeout、candidate error 在 write 已尝试后都会使 CI 失败。

## 本地结果

macOS Keychain 上：

- candidate native module 加载成功；
- set/get 成功；
- finally delete 成功；
- delete 后 get 返回空值；
- 无明文 fallback；
- 无凭据内容日志。

## Headless 与 CI 语义

Linux CI 没有 Secret Service/D-Bus session 时，`environment-unavailable` 或 interaction-required 是允许记录的阶段 0结果，但仅限**写入尚未开始**。一旦 write attempted，无法确认 cleanup 就必须失败，避免遗留未知凭据。

macOS/Windows write test 不允许把不可用无条件吞掉；候选错误、timeout、权限错误或 cleanup 错误产生非零退出。

六格 CI 结果要区分：

- API/ABI 不兼容；
- OS credential store 不可用；
- headless runner 没有 session；
- 用户拒绝或需要交互；
- cleanup 不确定。

## 结论

凭据顺序固定为：

1. 进程环境或显式一次性授权；
2. 经过目标平台验证的 OS credential store；
3. 不可用时要求重新授权、环境注入或停止功能。

不提供默认明文文件 fallback。候选在六格矩阵完成前不进入 production package。即使矩阵通过，正式 CredentialProvider 还需要 service/account naming、迁移、删除、doctor、用户取消、锁屏和 daemon/headless 语义。
