# Execa Spike

## 状态

阶段 0 结论已形成。GitHub Actions run `33180866893` 已在 macOS、Linux、Windows × Node 22.13.1/24.20.0 通过基础 contract。

## 范围

使用 `execa@10.0.1` 验证：

- `program + args[]` 在 `shell:false` 下保留空格、shell 元字符和 CJK 参数；
- stdout/stderr 可以边运行边读取，最终结果保持完整；
- timeout 产生 `timedOut`；
- AbortSignal 产生 `isCanceled`；
- POSIX `.sh` 与 Windows `.cmd` 的平台脚本启动；
- raw shell 必须显式 `shell:true`；
- 取消父进程后，派生后代是否仍能运行。

可执行命令：

```text
pnpm spike:execa
```

## 本地结果

Node 22.13.1 与 24.20.0 均通过结构化 argv、stream、timeout、AbortSignal、POSIX 脚本和 raw shell contract。

关键结果：`descendantSurvivedCancellation=true`。测试父进程派生一个短生命周期后代，随后通过 Execa cancelSignal 取消父进程；后代仍写出了 marker。由此可见，**Execa 的取消只足以证明直接子进程终止，不能证明整个 process tree 已停止**。

## 结论

Execa 可作为进程启动和直接进程取消的基础库，但不能单独满足 Nexora 的 process-tree 安全语义。阶段 3 backend 必须增加逐平台 tree tracking/termination：

- POSIX 评估 process group/session 和信号升级；
- Windows 评估 Job Object 或受控 `taskkill /T`，不能把 `.cmd` shell shim 当作真实被跟踪进程；
- 只有确认所有受跟踪后代停止时才记录 `cancelled`；否则记录 `uncertain`，不得自动重试。

Windows `.cmd/.bat`、process tree 与 quoting 结果必须由六格 CI 补齐。当前 spike 不实现 production exec、PTY、raw shell 工具或 OS sandbox。

## Stage 3 当前实现状态

当前工作树已经在 spike 结论基础上实现了最小 process/exec backend 闭环：

- `ProcessExecBackend` contract 使用结构化 `program + argv[]`，不提供 raw command string。
- `ExecaProcessExecBackend` 固定 `shell:false`、stdin 关闭、`extendEnv:false`，并对 stdout/stderr 做字节上限。
- `node_exec` tool 标记为 `sideEffect: "process"`、`concurrency: "exclusive"`、backend revision `execa:v1`，并将 cwd realpath、`shell:false`、timeout 和输出上限纳入 intent preconditions。
- timeout 或 AbortSignal cancellation 后，由于当前还不能证明整棵 process tree 已停止，结果映射为 `uncertain`，而不是 confirmed `cancelled`。
- `node_exec` 当前不注册到 CLI，也没有 `--allow-exec`；production side-effect gate 仍拒绝 process。

因此，这一实现只表示 backend/tool/schema/intent/测试链路已经出现，不表示真实 host execution 已对用户开放，也不改变本文 Stage 0 的边界结论。
