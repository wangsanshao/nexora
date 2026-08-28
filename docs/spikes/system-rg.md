# System ripgrep Timebox

## 状态

阶段 0 结论已形成：系统 `rg` 不能成为 Nexora 的必需运行时依赖。本机 PATH 中没有 `rg`；六格 CI 用于记录其他 runner 的状态。

## 探测原则

Spike 不直接执行任意 PATH 命中的同名程序。可执行文件必须满足其一：

1. 来自受信任配置/CLI 的显式绝对路径；或
2. POSIX 上 executable 及从父目录到文件系统根的完整祖先链均 root-owned，且不可被 group/other 写入。

Windows 当前只接受显式受信任绝对路径；没有便携 ACL 验证前，不因位于 PATH 或 Program Files 就自动信任。

所有调用：

- 使用绝对 executable；
- `shell:false`；
- 添加 `--no-config`；
- 移除 `RIPGREP_CONFIG_PATH`；
- 用户 pattern 位于 `--` 之后；
- stdout/stderr 有硬上限。

这样可以防止项目配置通过 ripgrep `--pre` 间接启动 shell，也避免仓库或用户可写 PATH 目录中的假 `rg` 自动获得 host 权限。

## 诊断状态

探测区分：

- `missing`；
- `access-denied`；
- `resolution-error`；
- `untrusted-executable`；
- `spawn-error`；
- `nonzero`；
- `unsupported-version`；
- `available`。

Doctor 不得把损坏、权限错误或不可信候选都描述成“未安装”。

## 本地结果

本机结果为 `missing`。Spike 明确：

- 不自动下载；
- 阶段 0 不随包分发三平台 `rg` 二进制；
- 不能因为 CLI 开发机恰好安装 `rg`，就把它作为产品保证；
- system `rg` 只能作为经过信任验证的可选加速 backend。

## 产品结论

阶段 3 `search_text` 必须选择以下之一：

- 实现受 workspace/path、symlink/hard-link、大小、深度、条目数、取消和输出上限约束的 owned fallback；或
- 在没有 trusted `rg` 时明确禁用搜索，并由 doctor 给出精确原因。

不能静默执行不可信 PATH binary，也不能在运行时下载工具。若未来随包分发 `rg`，需要独立的供应链、签名、SBOM、平台矩阵和升级 ADR。
