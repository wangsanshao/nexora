# Nexora

面向生产级可靠性建设的 Coding Agent CLI，帮助开发者在本地代码库中完成代码理解、检索、修改、命令执行、测试与调试。

## 特性

- 三种使用方式：交互式 TUI、headless `exec`、版本化 JSONL 输出（`jsonl/v1`）
- 多 Provider：OpenAI Responses、Chat Completions（OpenAI 兼容）、Anthropic Messages
- MCP 工具生态：stdio 与 Streamable HTTP（含 OAuth 授权）
- 联网搜索：`--allow-web-search` 开关（或用户配置 `allowWebSearch: true`）；DeepSeek 走主动 API（`web_search`/`web_fetch`），tokenlink 在 provider 配置 `webSearch: { "mode": "hosted" }` 后走服务端 hosted `web_search`（不含 `web_fetch`）
- 图片输入：`Ctrl+V` 粘贴剪贴板图片（输入框内 `[Image #N]` 占位）、`/attach`、`/image`、`@` 文件选择器、`--image` 启动参数
- 默认只读；写文件、进程、网络等副作用需显式开关，统一经过权限、审批与取消
- JSONL 会话事实源 + SQLite 可重建索引，支持崩溃恢复
- 本地结构化日志（默认关闭）、opt-in 遥测、只读诊断 `doctor`

## 安装

要求 Node.js ≥ 22.13.1。

```bash
npm install -g @nexora-codeworks/nexora-code
nexora --version   # 打印版本号
nexora --help      # 打印命令、选项与退出码总览
```

升级：

```bash
nexora update                                        # 检查并全局安装最新/适用版本
nexora update --check                                # 仅检查是否有新版本
npm install -g @nexora-codeworks/nexora-code@latest  # 全局重装稳定版
npm install -g @nexora-codeworks/nexora-code@beta    # 全局重装 beta 版
```

TUI 内也可使用 `/update`。启动时的新版本提示、缓存位置与禁用方式见 [用户使用指南 · 版本检测与更新](./docs/USER_GUIDE.md#14-版本检测与更新)。

## 快速开始

以 DeepSeek 为例，写入 `~/.nexora/config.jsonc`：

```jsonc
{
  "schemaVersion": 1,
  "model": { "provider": "deepseek", "id": "deepseek-chat" },
  "providers": {
    "deepseek": {
      "kind": "openai-chat",
      "baseUrl": "https://api.deepseek.com/v1",
      "models": [{ "id": "deepseek-chat", "contextWindowTokens": 65536 }]
    }
  }
}
```

```bash
export DEEPSEEK_API_KEY=sk-...   # 1. 提供 key（不写进配置或命令参数）

nexora exec --allow-model-network "用一句话解释这个仓库的主要模块"   # 2. 一句话任务（只读）

nexora tui --allow-model-network                                   # 3. 进入 TUI

# 4. 允许写文件的完整示例（三个开关缺一不可）
nexora exec --allow-model-network \
  --allow-apply-patch \
  --accept-process-crash-durability \
  --accept-metadata-loss \
  "把 README 的命令示例补全"
```

完整用法见 [用户使用指南](./docs/USER_GUIDE.md)。

## 文档

**用户文档**

- [用户使用指南](./docs/USER_GUIDE.md)

**开发者文档**

- [项目状态快照](./docs/STATUS.md)
- [分阶段实施路线图](./docs/ROADMAP.md)
- [发布变更日志（按版本）](./CHANGELOG.md)
- [阶段变更历史（按批次）](./docs/CHANGELOG.md)
- [架构决策索引](./docs/ADR_INDEX.md)
- [完整技术方案](./docs/TECHNICAL_DESIGN.md)
- [威胁模型](./docs/THREAT_MODEL.md)
- [沙箱边界](./docs/SANDBOX_BOUNDARY.md)
- [durability 契约](./docs/DURABILITY_CONTRACT.md)
- [发布与 provenance 门槛](./docs/RELEASE.md)
- [恢复手册](./docs/RECOVERY_RUNBOOK.md)
- [已知限制](./docs/KNOWN_LIMITATIONS.md)
- [阶段 0 状态矩阵](./docs/STAGE_0_STATUS.md)（已归档）
- [阶段 1 实现说明](./docs/STAGE_1_IMPLEMENTATION.md)（已归档）
