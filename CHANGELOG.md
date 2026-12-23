# Changelog

本文件记录 Nexora 的**版本发布变更**，按版本倒序排列，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 风格。

> 说明：`docs/CHANGELOG.md` 是阶段 6/7 的**批次流水账**（按阶段分组，不含发布版本号），保留为开发过程历史；本文件只记录对外发布版本（npm `@nexora-codeworks/nexora-code`）的用户可见变更。

## [0.0.1-beta.5] - 2026-12-23

### Added

- **多厂商联网搜索基础层**：`providers.<name>.webSearch` 支持 `{ "mode": "active", "backend": "deepseek" | "kimi" | "glm" | "stepfun" | "wsa", "baseUrl"?, "searchEngine"? }` 与既有 `{ "mode": "hosted" }`；`WebSearchBackend` 增加 `capabilities`（search 必需、fetch 可选），search-only 后端不注册 `web_fetch`；路由抽为纯 `resolveWebSearchRoute` 并新增 active 后端注册表/公共 HTTP helper；`deepseek` provider 未配置 `webSearch` 时保持 legacy 自动路由。
- **Kimi（Moonshot）主动搜索后端**：新增 `kimi-web-search.ts`，接入 `POST /v1/tools/search`（`text_query`/`limit`）与 `/v1/tools/fetch`（Markdown），复用 provider 凭据（如 `MOONSHOT_API_KEY`），默认 baseUrl `https://api.moonshot.cn`，可用 `webSearch.baseUrl` 覆盖。
- **GLM 智谱主动搜索后端**：新增 `glm-web-search.ts`，接入 `POST /web_search` + `/reader`，支持可选 `searchEngine`（`search_std` 默认 / `search_pro` / `search_pro_sogou` / `search_pro_quark`），默认 baseUrl `https://open.bigmodel.cn/api/paas/v4`，可用 `webSearch.baseUrl` 覆盖。
- **StepFun 阶跃星辰主动搜索后端**：新增 `stepfun-web-search.ts`，接入 `POST /v1/search`，支持可选严格枚举 `category`（`programming`/`research`/`gov`/`business`）；`capabilities={ search: true, fetch: false }`，仅注册 `web_search` 不注册 `web_fetch`；默认 baseUrl `https://api.stepfun.com`，支持 `webSearch.baseUrl` 覆盖。
- **MiniMax hosted 搜索路径**：复用通用 `openai-responses` hosted `web_search`（`webSearch: { mode: "hosted" }`，如 `baseUrl: https://api.minimax.cn/v1` + `MINIMAX_API_KEY`）；mapper 显式安全忽略 `response.web_search_call.*` 生命周期事件并补充 MiniMax 形状测试；Server Tools 为 Beta，`pause_turn` 续跑/结构化 citations 仍待实测。
- 未实现 backend（如 `wsa`）fail-closed 报 `web_search_backend_unavailable`，不回退 DeepSeek；同步更新 ADR-0058、厂商调研、用户指南与 `--allow-web-search` 帮助文案。

### Changed

- **CI/Release 加固**：CI 增加按 repo/branch 的 `concurrency`（main 不取消，superseded 分支/PR run 取消）；Release workflow 在安装/检查前增加 npm registry 版本预检（已发布 → `release_version_already_published`，registry 异常 → `release_registry_check_failed`），避免重复版本跑完 checks 才在 publish 报 E403；同步 `docs/RELEASE.md`。

### Fixed

- **TUI PTY 测试稳定性**：测试 harness 基于 Ink 同步帧标记（`\u001b[?2026h`/`\u001b[?2026l`）只渲染/等待完整帧，修复 macOS PTY 分块读取导致状态栏断言间歇性失败；无生产代码行为变化。

### Docs

- 刷新 `docs/STATUS.md`、`docs/ADR_INDEX.md`、`docs/ROADMAP.md` 与 ADR-0049/0050/0051/0052/0056/0058/0059/0060/0061 的实现/验证说明，使文档与 beta.4 之后的实现一致。

## [0.0.1-beta.4] - 2026-12-22

### Added

- **TUI 输入区占位文案与历史候选（ghost）**：空闲空输入框占位更新为 `Ask nexora anything · @ reference resources · / commands & skills`（运行中仍为 `working…`，modal/picker/浮层打开或开始输入后隐藏）；无 modal/slash/`@` 浮层且输入前缀匹配本地输入历史时，输入框显示弱化 ghost 后缀候选，`Tab`（无 `Shift`）填入完整文本（不自动提交、光标末尾），`Esc` 临时关闭，`Enter` 仅提交用户实际输入；`↑`/`↓` 历史召回、`Shift+Tab` 审批绕过、`/` 与 `@` 既有 `Tab` 行为不变。候选仅本地展示层，不额外请求模型、不改协议。
- **TUI `/commands` 自定义命令选择器**：新增内置 `/commands` 打开 command picker，列出所有可用自定义命令（`~/.nexora/commands/**/*.md` + `~/.codex/prompts/*.md`；项目层不读取），显示命令名、来源 `[user]`/`[codex]`、description 与 argument-hint；支持 `j`/`k`/方向键、`Enter` 选择、`Esc` 取消。选中后仅把 `/${name} ` 动态插入输入框（不自动发送），补参数后回车走现有展开执行；每次打开调用一次 refresh（1s 节流），空目录显示空状态提示并指向 `nexora commands list`。
- **联网搜索（tokenlink hosted server-side）**：`tokenlink` provider（hy4 / hy4-flash）新增可选的 `webSearch: { "mode": "hosted" }` 配置；开启 `--allow-web-search` 或用户配置 `allowWebSearch: true` 后，请求 `tools` 追加 `{"type":"web_search"}`，由服务端执行搜索，复用 `TOKENLINK_API_KEY`。hosted 模式不注册本地 `web_search`/`web_fetch`，Phase 1 不支持 `web_fetch`；未声明 hosted 的 provider 仍返回 `web_search_unavailable_for_provider`。
  - 已知限制：非流式响应暂未返回 `annotations`（来源依赖正文链接），`search_source`/`search_context_size` 暂不透传；费用按 TokenHub 口径约 7/12 元/千次（以网关确认为准），可用 `usage.tool_usage.web_search_call` 观测调用次数。

- **TUI 模型切换持久化**：在 TUI 中通过 `/model` 选择器、`/model <id>` 或 `/model @provider <id>` 切换成功后，将顶层 `model: { provider, id }` 原子写回用户配置 `~/.nexora/config.jsonc`（保留其它字段与 JSONC 注释、写前校验完整配置、文件权限 `0600`；不修改项目配置，项目配置也不允许声明 `model`）。下次启动未传 `--model` / `-c model=...` / profile 覆盖时自动使用该模型；同时支持安全写回已有 `~/.nexora/config.toml` 的顶层 `model`（结构无法安全编辑时返回 `model_persist_unsupported`）。写入失败时当前会话仍切换并提示未保存（固定错误码，如 `model_persist_failed`），不改写原文件。

### Changed

- 更新 `--allow-web-search` 帮助文案、`docs/USER_GUIDE.md`、`README.md` 与 ADR-0058，说明按 provider 路由（deepseek 主动 API / tokenlink hosted server-side）及限制与费用提示。
- 精简内置斜杠命令：移除与 `/attach` 等价的重复 `/mention` 别名（保留 `/image` 及 `@` 文件选择器），并在帮助/用户指南中同步。
- 版本更新提示改为状态栏下方独立一行展示，不再与状态栏提示混排。

### Fixed

- **TUI 历史完整展示与显示行滚动**：去除 transcript 投影的 2000 字符单条截断与最后 50 条裁剪，历史消息、推理摘要、工具输入/输出与 `apply_patch` diff 完整保留（流式临时文本不再按 8000 字符截断）；展开工具卡片显示完整内容，折叠态保持单行摘要；视口改为按终端显示行滚动与切片，中文长段落折行后可连续滚动、无重复/跳行，隐藏提示使用真实显示行数；鼠标/键盘选择与复制与渲染共用同一显示行模型，`Shift+Y` 可复制完整对话。
- **图片粘贴跨平台**：修复 Windows 下剪贴板图片路径识别（`path.isAbsolute`）与 `file://` 粘贴图片路径解析（含无盘符路径回退），并同步相关测试。
- 加固 TUI/PTY 与图片相关测试的 Windows 兼容性（ConPTY 下跳过不可靠的 Ctrl+G PTY 用例）。

### Docs

- 新增 `docs/spikes/tokenlink-hunyuan-web-search.md`（tokenlink/腾讯混元联网搜索能力与接入方案调研），同步更新 `docs/spikes/web-search-vendors.md` 与 ADR-0058。
- 同步 TUI 完整历史/显示行滚动、`/commands` picker、`/model` 持久化与输入区占位/候选文案相关用户指南、技术设计与 ADR 文档。

## [0.0.1-beta.3] - 2026-12-21

基于上一版本 `0.0.1-beta.2`（提交 `12d517c`）以来的 69 个提交归纳。

### Added

- **联网搜索**：新增 `web_search` / `web_fetch` 工具（sideEffect 归为 `read`），引入 `WebSearchBackend` 端口抽象与 DeepSeek 主动 API 后端（`POST /v1/tools/search`、`/v1/tools/fetch`，复用 `DEEPSEEK_API_KEY`，不新增运行时依赖）；每轮上限 search ≤ 5 / fetch ≤ 10，带来源标注、URL 约束（仅 http/https 且不含内嵌凭据）与固定错误码。
  - 新增 `--allow-web-search` invocation-only 开关，并支持在用户配置中持久化 `allowWebSearch: true`（仅用户层，项目层与 profile 禁止）。
  - 当前仅路由到 `deepseek` provider，其他 provider 返回可读错误 `web_search_unavailable_for_provider`（ADR-0058 一期范围）。
  - 新增厂商调研文档 `docs/spikes/web-search-vendors.md` 并复核更新 ADR-0058。
- **TUI 权限与审批**：
  - 新增 `/permissions` 两级审批层选择器（Ask for approval / Bypass approvals）。
  - 新增 `Shift+Tab` 审批绕过切换（等价于在审批层启用 `--dangerously-bypass-approvals`），开启时状态栏显示持久警告并输出 "bypass ON/OFF" notice。
  - TUI 的 surface notice 增加语义 tone（success / danger / warning / muted）。
- **TUI 选择与复制**：
  - 对话区与输入区支持鼠标左键拖选并高亮（只选中、不自动复制），鼠标右键复制当前活动选区。
  - 输入区与对话区支持 `Shift+←` / `Shift+→` 扩展选区；对话区支持 `Ctrl+G` 进入/退出浏览模式，用 `←` / `→` 移动选择光标。
  - 新增终端剪贴板写入（系统剪贴板命令优先，不可用时 OSC 52 兜底）与 URL opener 适配器。
  - 对话区链接高亮（linkify）与 OSC 8 超链接渲染，支持键盘打开链接（仅 http/https）。
- **TUI 输入历史**：输入框支持 `↑` / `↓` 召回已发送文本，记录持久化到 `<stateDir>/tui-input-history.json`（`0600`，最多 100 条、单条 32K 截断、连续去重、不记录 slash 命令与附件）。
- **TUI 版本检测与更新**：
  - 新增 `nexora update` 与 `nexora update --check` 命令，以及 update service 核心（npm registry 客户端、semver 判断、npm 全局安装执行器）。
  - TUI 启动时异步检查新版本并在底部提示（不阻塞启动、失败静默），新增 `/update` 斜杠命令。
  - 检测结果缓存于 `<stateDir>/update-check.json`（TTL 24 小时）；可通过 `NEXORA_DISABLE_UPDATE_CHECK=1`、`NO_UPDATE_NOTIFIER=1` 或用户配置 `tui.updateCheck: false` 禁用。
- **图片交互**：
  - 修复并接线 TUI 输入框 `Ctrl+V` 从剪贴板粘贴图片，成功后插入 `[Image #N]` 占位；占位可编辑/删除，破坏占位会移除对应附件并重新编号；等价命令 `/paste-image`。
  - 剪贴板图片读取支持多格式兜底：macOS（`PNGf` 及 TIFF/JPEG/GIF/HEIC/BMP/JP2/PICT 与 file URL）、Linux（`wl-paste`/`xclip`）、Windows/WSL（PowerShell），并强化错误分类与失败回退。
  - 粘贴内容全为图片文件路径（绝对/相对/引号包裹/`file://`/多行）时自动 attach 为图片。
  - 输入框 `@` 触发文件选择器：选中图片会附加，选中其他文件插入 `@path`。
  - 新增 `/image` 作为 `/attach` 的别名。
  - 新增 `nexora tui --image <path>` 启动参数（可重复），启动前校验图片与模型 `imageInput` 能力。
- **apply_patch 扩展**：支持 `create` / `delete` / `move`（重命名）文件操作，延续既有原子性、回滚与 durability 门禁；TUI 的 apply_patch 卡片与参数摘要同步支持新操作（ADR-0060）。

### Changed

- `allowWebSearch` 成为用户层可持久化配置项，与命令行 `--allow-web-search` 合并生效。
- 联网搜索路由收敛到 `deepseek`，非 DeepSeek provider 明确报错而非静默不可用。

### Fixed

- 修复 TUI 对话框无法通过 `Ctrl+V` 粘贴剪贴板图片的问题，并更新输入提示文案。
- 强化剪贴板图片读取器的多格式与 file URL 回退及错误分类。
- 修复通知/提示语义不统一问题，统一使用 tone 区分成功、危险、警告与弱化信息。

### Docs

- 新增 ADR-0058（联网搜索架构，一期验证完成，状态仍为 Proposed）、ADR-0059（终端文本选择、复制与链接打开）、ADR-0060（apply_patch 文件操作）。
- 新增 `docs/spikes/web-search-vendors.md`（web_search 厂商全量调研）与 `docs/spikes/paste-image-diagnosis.md`（TUI 粘贴图片接线诊断）。
- 更新 `docs/USER_GUIDE.md`：版本检测与更新（1.4）、联网搜索（5.7）、TUI 选择与复制 / 输入历史 / 图片输入（4.2、4.4）、apply_patch 新操作（5.2）及斜杠命令速查。
- 同步 README、`docs/TECHNICAL_DESIGN.md` 与 CLI `--help` 文案。

### Internal

- 新增 TUI 纯函数模块及单测：`selection.ts`（鼠标拖选坐标映射）、`linkify.ts`（链接提取）、composer 选区模型、对话区键盘选择辅助、输入历史存储、update service、semver 等。
- 新增真实 PTY 测试覆盖 `Shift+Tab`（`ESC[Z]`）与 `/permissions` picker；`renderScreen` 测试工具跳过 OSC 序列（含 OSC 8）。
- 新增 OSC 8 在 cell-diff 渲染路径下的兼容性 spike（`spikes/osc8`）。
- `apply_patch` 核心与 TUI 卡片、剪贴板读取器、版本检测与更新服务均补充单测与 contract tests。

## [0.0.1-beta.2] - 2026-12-19

- 无参数运行 `nexora` 时直接进入 TUI（等价于 `nexora tui`）。
- 发布流程参数化：`dist-tag` 支持 beta / latest，预发布使用 `--tag beta` 发布。
- 修复 CI 在 Windows 与 macOS（Node 22.13.1 矩阵）上的若干失败与超时，固定 checkout/setup-node v7 action SHA，release-workflow 守卫兼容 CRLF，Windows 跳过 Codex PTY 用例。

## [0.0.1-beta.1] - 2026-12-18

- 新增完整用户使用指南 `docs/USER_GUIDE.md`，README 精简为导航入口。
- 打包产物内附带 `LICENSE`。
- 修复 TUI PTY 测试的输入竞态：新增 opt-in input-readiness marker，并加严 PTY 测试超时与耗时诊断。
- 版本号 bump 至 `0.0.1-beta.1`，用于验证 npm trusted publisher 发布链路。

## [0.0.1-beta.0] - 2026-12-18

- 版本号首次从 `0.0.0` 升为 `0.0.1-beta.0`；采用 Apache-2.0 许可并在仓库根新增 `LICENSE`。
- 明确 MCP 不纳入 1.0 稳定兼容面，标记为 experimental（ROADMAP / STATUS 同步）。
- 此前阶段 6/7 的功能实现与批次记录见 `docs/CHANGELOG.md`。
