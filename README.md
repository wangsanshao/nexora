# Nexora

Nexora 是一个面向生产级可靠性建设的 Coding Agent CLI，目标是帮助开发者在本地代码库中完成代码理解、检索、修改、命令执行、测试和调试等软件工程任务。

项目使用 Node.js 22.13.1 及以上版本和 TypeScript 实现，目标是通过 npm 分发。架构参考成熟 Coding Agent 的核心设计，包括 Thread/Turn/Item、模型—工具循环、上下文治理、权限审批、会话恢复和扩展边界，但不会机械复刻任何现有项目。

## 当前状态

阶段 5（产品 Surface）已完成：`nexora exec --jsonl` 输出稳定候选 `jsonl/v1`，`nexora tui` 提供交互界面（含审批、diff/命令卡片、resume picker、usage/context 面板与宽度自适应），`nexora app-server` 提供 experimental JSON-RPC/NDJSON 服务，`doctor`/`config`/`auth status` 提供只读运维入口。阶段 3/4 的持久化、恢复与上下文治理能力已落地，真实副作用仍受 durability、policy 与 approval 门槛约束；目前仍没有可发布版本。

阶段 6（OpenAI 完整化与运维）进行中：OpenAI adapter 已具备零依赖 `node:https` 流式 transport、有界 SSE 分帧、真实事件映射与 HTTP 错误分类（ADR-0039），并有受保护的 live smoke；但 CLI flag、配置分层与凭据选择尚未接入，因此 `nexora` 目前仍只能运行 scripted/fake provider。

## 设计目标

- 生产级可靠性，而不是一次性 Demo。
- OpenAI Provider 首发完整支持，并保留可验证的 Provider 扩展边界。
- 同时支持 Ink TUI、headless exec 和版本化 JSONL 输出。
- JSONL 作为会话事实源，SQLite 作为可重建索引。
- 文件、命令和外部工具统一经过权限、审批、取消和持久化流程。
- macOS、Linux 和 Windows 一致的领域语义。
- 对纯 Node 版本的 sandbox 能力保持诚实，不把逻辑路径检查宣传为 OS 隔离。

## 文档

- [完整技术方案](./docs/TECHNICAL_DESIGN.md)
- [分阶段实施路线图](./docs/ROADMAP.md)
- [架构决策索引](./docs/ADR_INDEX.md)
- [阶段 0 状态矩阵](./docs/STAGE_0_STATUS.md)
- [阶段 1 实现说明](./docs/STAGE_1_IMPLEMENTATION.md)

## 退出码（候选，1.0 前可能调整）

| 退出码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 运行时失败：工具、projection 或存储错误 |
| 2 | 用法或参数校验失败 |
| 130 | 被 Ctrl+C 中断 |

`nexora --help` 输出同一张表。130 由 interrupt coordinator 统一映射；进程级测试覆盖 0/1/2，130 在 `cli-interrupt.test.ts` 中以可控信号源验证。

## 实施路线

```text
技术风险验证
→ 领域内核与 Thread Actor
→ 模型—工具闭环
→ 生产工具与权限安全
→ 持久化、恢复和上下文治理
→ TUI/headless/app-server
→ OpenAI 完整化与 Alpha
→ MCP 与 Beta
→ RC 和 1.0
```

具体交付和退出条件见 [ROADMAP.md](./docs/ROADMAP.md)。
