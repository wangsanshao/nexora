# TUI 对话框粘贴图片不可用诊断报告

## 状态

只读诊断完成。针对本机（macOS，`~/.nexora/config.jsonc` 选中 `deepseek / deepseek-flash`）定位到：**配置与剪贴板读取链路均正常，对话框里直接按 Cmd+V/Ctrl+V 没有接线到图片粘贴；图片粘贴只能通过 `/paste-image` 斜杠命令触发**。本报告只产出结论与修复建议，未修改 `packages/nexora/src` 业务代码，未改动剪贴板内容，未记录图片或凭据内容。

## 范围与证据

- 静态代码阅读：`packages/nexora/src/tui/{app.tsx,session.ts,banner.ts,help.ts,slash-commands.ts}`、`packages/nexora/src/adapters/images/clipboard-image-reader.ts`、`packages/nexora/src/adapters/model/openai-chat-model-provider.ts`、`packages/nexora/src/application/model/provider-registry.ts`、`packages/nexora/src/application/config/schema.ts`、`packages/nexora/src/cli/{provider-runtime.ts,commands/tui.ts,commands/exec.ts}`、`packages/nexora/src/application/client/agent-client.ts`。
- 依赖行为：`ink@7.1.1` 的 `build/input-parser.js` 与 `build/hooks/use-paste.js`（bracketed paste 只解析 `ESC[200~ … ESC[201~` 之间的文本）。
- 本机只读验证（2026-12-21）：
  - 环境：`TERM=xterm`，存在 `SUPERSET_*` / `PARADEV_*` 变量，`TERM_PROGRAM` 为空。
  - `command -v osascript` → `/usr/bin/osascript`。
  - `osascript -e 'clipboard info'` 显示剪贴板同时含 `«class PNGf»` 等类型（仅查看类型列表，未输出内容）。
  - 直接调用真实 `createClipboardImageReader()`（Node 22.13.1 只读运行）：返回 `status:"ok"`，解出 37,741 字节、PNG magic `89504e470d0a1a0a`。证明本机 macOS 读取路径可用。
  - 用真实 `resolveProviderTarget()` 对用户配置等价输入求值：`deepseek-flash` → `imageInput: true`；`deepseek-v4-pro` → `false`；未列出模型 → 继承 `openai-chat` 预设 `true`。
  - 对 `~/.nexora/logs` 全量检索 `clipboard` / `paste-image` 关键字命中数为 0（最新日志为 2026-12-10，未记录到粘贴尝试；日志不用于证明用户操作）。
- 测试：`pnpm install --frozen-lockfile` 成功（退出码 0）；`pnpm exec vitest run packages/nexora/test/adapters/images/clipboard-image-reader.test.ts packages/nexora/test/tui/app.test.tsx packages/nexora/test/tui/session.test.ts -t "paste|clipboard|image"` 33 通过；`packages/nexora/test/tui/app.test.tsx` 全量 84 通过。

## 现状流程（文字）

1. **文本粘贴**：Ink `usePaste` 开启 bracketed paste，只把终端以 `ESC[200~ … ESC[201~` 包裹的文本交给 `app.tsx:1159-1161` 的 `appendPaste`（`app.tsx:807-816`）；超长文本折叠成占位符，提交时还原。`useInput` 显式不处理 bracketed paste 文本（`app.tsx:957-963` 注释与分支）。
2. **键盘输入**：`useInput`（`app.tsx:833-1155`）处理 Enter、方向键、Ctrl+A/E/K/U/W/R/G/C、Shift+Tab 等；末尾 `app.tsx:1150-1151` 把所有未列出的 Ctrl/Meta/Esc 组合键直接吞掉，其中没有任何 Cmd+V / Ctrl+V / `/paste-image` 的按键绑定。
3. **图片粘贴入口（唯一实际入口）**：输入 `/paste-image` 回车 → `app.tsx:1005-1013` 调用 `session.pasteImage()`；`/attach <path>` 走 `app.tsx:1014-1022` 的 `session.attachImages`。`/paste-image` 注册在 `slash-commands.ts:60,66`，会出现在 `/` 候选和 `/help`（`help.ts:66-68`）中，但欢迎语（`banner.ts:120` 只写 `/attach <path>`）与底部提示（`app.tsx:1198` 只写 `/attach <path>`）都没有提到它。
4. **`pasteImage` 内部**（`session.ts:939-998`）：依次检查会话关闭 → Turn 运行中（`Interrupt the Turn before attaching images`）→ `client.modelCapabilities.imageInput`（`The selected model does not accept images`）→ 已附图片数 ≥4（`At most 4 images per Turn`）→ 调用 `#readClipboardImage()`（默认 `createClipboardImageReader()`，`session.ts:415`）→ 成功则经 `copyImageInputs` 结构/字节预算校验（单张 ≤512KiB、合计 ≤1MiB、PNG/JPEG/WebP、静态图）后追加为 `[Image #N]`，并通知视图刷新；失败给出 `No image on the clipboard` / `Install xclip…` / `Clipboard image paste is not supported on this platform` / `Clipboard could not be read`。
5. **剪贴板读取器**（`clipboard-image-reader.ts:60-71,132-154`）：macOS 用 `osascript -e 'the clipboard as «class PNGf»'`，解码 `«data PNGf<hex>»`（:86-93）；Linux Wayland 用 `wl-paste --type image/png`，X11 用 `xclip -selection clipboard -t image/png -o`；Windows/WSL 等直接 `unsupported_platform`。
6. **提交**：附件随 `session.submit` 进入 `AgentClient.runTurn`，`agent-client.ts:417-430` 再次做预算与 `imageInput` 校验；`openai-chat` 线协议把图片映射为 `image_url` data URL（`openai-chat-model-provider.ts:403-408`）。

## 开关结论

1. **没有专门的「粘贴图片」开关/flag/env**：在 `application/config/schema.ts`、`cli/`、`tui/slash-commands.ts` 中检索 `paste`，仅有 `codex-compat.ts` 里忽略兼容的 Codex TUI 键（`disable_paste_burst`、`right_click_paste` 等，非 nexora 功能开关），没有 `pasteImage` / `enablePasteImage` 之类的配置项、CLI flag 或环境变量。
2. **实际生效的能力开关是模型级 `capabilities.imageInput`**：
   - 配置 schema 允许在 `providers.<name>.models[].capabilities.imageInput` 写 boolean（`schema.ts:311-322,357,449-463`），`parseCapabilities` 只接受 `capabilityKeys` 白名单（`schema.ts:374-382,475-482`）。
   - 解析时先取 provider `kind` 的预设能力（`provider-registry.ts:59-87`），再用模型描述符收窄：`true` 不能覆盖预设为 `false` 的能力（会报 `provider_kind_unavailable`），`false` 可以关闭预设能力（`provider-registry.ts:167-180`）。
   - TUI 图片入口的硬门控在 `session.ts:901`（`/attach`）与 `session.ts:946`（`/paste-image`），读的是 `this.#client.modelCapabilities.imageInput`（`agent-client.ts:344-346`）。
   - `nexora exec --image` 另有遗留的 `config.provider === "openai"` 判断（`exec.ts:163-168`），只影响 `exec`，不影响 TUI。
   - TUI 的 `/model` 选择器提示（`cli/commands/tui.ts:87-90`）用 `providerKindCapabilities[entry.kind]` 而非模型描述符，属于展示层不一致，不是粘贴门控。
   - 没有「仅 openai-responses」限制：`providerKindCapabilities` 中 `openai-responses`、`openai-chat`、`anthropic-messages` 三个 kind 都预设 `imageInput: true`（`provider-registry.ts:59-87`）。

## 用户当前配置是否满足

**满足。** 用户配置 `~/.nexora/config.jsonc`：

- `model = { provider: "deepseek", id: "deepseek-flash" }`；
- `providers.deepseek.kind = "openai-chat"`，`models[deepseek-flash].capabilities.imageInput = true`。

推导链：`openai-chat` 预设 `imageInput: true`（`provider-registry.ts:77`）→ 描述符声明 `true` 通过收窄校验（`provider-registry.ts:167-180`）→ `resolveProviderTarget` 得到 `capabilities.imageInput: true`（`provider-registry.ts:120-146`；已用真实函数验证）→ `provider-runtime.ts:192-199` 把 `resolved.capabilities` 传给 `OpenAiChatModelProvider`，覆盖构造器默认的 `imageInput: false`（`openai-chat-model-provider.ts:70-77`）→ `AgentClient.modelCapabilities` 返回 `true` → `session.pasteImage()` 门控通过。`openai-chat` 适配器本身也实现了图片到 `image_url` 的映射（`openai-chat-model-provider.ts:403-408`）。

补充：`session.ts:901/946` 的检查读的是初始 `client.modelCapabilities`，而 `/model` 切换只更新 `#modelSelection` 并在提交时作为 `configOverrides` 传给 `runTurn`（`session.ts:507`）。如果切换到描述符 `imageInput: false` 的模型（如本机配置里的 `deepseek-v4-pro`），粘贴阶段仍会放行，直到 `runTurn` 才以 `image_input_not_supported` 拒绝（`agent-client.ts:424-429`）；反向切换则会在粘贴阶段被误拦。当前初始模型为 `true`，不触发该问题，但属于同类交互缺陷。

## 根因结论（按可能性排序）

### 根因 1（直接原因，高置信）：对话框没有 Cmd+V / Ctrl+V 到 `pasteImage` 的接线

- `app.tsx` 全文没有把 `pasteImage` 绑定到任何快捷键；`/paste-image` 只在 `app.tsx:1005-1013` 的 Enter 提交分支里分发。
- macOS 上 Cmd+V 由终端模拟器自己处理，不会作为按键字节发给 TUI。对图片剪贴板，常规终端不会产生可粘贴文本，也就不会发送 bracketed paste 文本；即便发送其他私有图片协议序列，Ink 的输入解析只识别 `ESC[200~ … ESC[201~` 文本（`ink/build/input-parser.js:2,148-154`），`usePaste` 也只回调纯文本（`ink/build/hooks/use-paste.js`），不会触发 `pasteImage`。结果就是完全没有反应。
- Ctrl+V 在 raw mode 下是 `0x16` 控制字符，即使到达 `useInput`，也会在 `app.tsx:1150-1151` 被 `if (key.ctrl || key.meta || key.escape) return;` 吞掉。
- 用户所在环境是 Superset/paradev 终端（`SUPERSET_*`/`PARADEV_*` 存在，`TERM=xterm`）。该类基于 Web/Electron 的终端通常把 Cmd+V 绑定到宿主粘贴菜单，图片剪贴板仍不会向 PTY 写入任何文本或事件；这是假设，但即使换到 Terminal.app，根因同样成立（无文本可粘、无快捷键接线）。

验证方法（只读、不改剪贴板内容）：
- 在 TUI 中复制一张截图后按 Cmd+V：输入框无变化、无 `[Image #N]`、无 notice；按 Ctrl+V 同样无变化。
- 在 TUI 中输入 `/paste-image` 回车：应出现 `attachments: 1 image(s) · [Image #1]`（本机剪贴板当前确有 PNG，已用真实读取器验证）；`app.test.tsx:591-613` 与 `session.test.ts:991-1095` 覆盖该路径。
- 可在普通 shell 跑 `cat -v`（或 `xxd`）后按 Cmd+V 粘贴图片，观察 stdin 是否确实没有字节进入 PTY（不修改剪贴板）。

### 根因 2（放大因素，高置信）：`/paste-image` 可发现性差

- 功能存在且可执行：`slash-commands.ts:60,66` 注册、`/` 候选第 4 项（`maxSlashRows = 8`，首屏可见）、`/help` 列出（`help.ts:66-68`），`app.test.tsx`/`session.test.ts` 有覆盖；按 Tab 补全或直接回车都能执行。
- 但 UI 引导只展示 `/attach <path>`：欢迎语 `banner.ts:118-123` 的 tips 没有 `/paste-image`，状态栏提示 `app.tsx:1198` 也没有；用户自然只看到「附件需要路径」，不会知道有剪贴板命令。文档 `docs/USER_GUIDE.md:362-377` 提到了三个入口，但未说明不支持 Cmd+V 直接粘贴。

验证方法：启动 TUI 输入 `/` 查看候选；输入 `/help` 回车查看命令列表；输入 `/paste-image` 回车验证 `[Image #1]` 附件行。

### 已排除的原因

- **配置门控**：解析结果 `imageInput: true`（真实函数验证），不是 `The selected model does not accept images`。
- **macOS osascript / 平台支持**：`/usr/bin/osascript` 存在；`clipboard info` 含 `«class PNGf»`；真实 `createClipboardImageReader()` 返回 `ok` 与 37,741 字节 PNG。解码正则与输出格式匹配（`clipboard-image-reader.ts:86-93`）。
- **容量限制**：当前剪贴板图片 37,741 字节，远小于 512KiB/1MiB，且附件数为 0。
- **provider kind**：`openai-chat` 预设允许图片，不是仅 `openai-responses`。

### 其他低概率假设（若 `/paste-image` 在用户会话中仍报错）

- 终端/会话运行在无 WindowServer/TCC 权限的上下文，或通过 SSH/远程终端，`osascript` 访问剪贴板失败 → notice 为 `Clipboard could not be read`（`session.ts:993-995`）；可在同一终端直接执行 `osascript -e 'clipboard info'` 验证。
- 剪贴板里不是图片（纯文本/文件 URL）→ `No image on the clipboard`（`session.ts:984-986`）；复制截图后再试 `clipboard info` 是否出现 `PNGf`。
- Turn 运行中 → `Interrupt the Turn before attaching images`（`session.ts:941-945`）；等 Turn 结束后重试。
- 图片超过 512KiB 或触发动图/非静态格式 → `session.ts:966-974` 的 `attachmentFailureNotice`，可压缩后重试。
- Windows/WSL 当前直接返回 `unsupported_platform`（`clipboard-image-reader.ts:70,141`），显示 `Clipboard image paste is not supported on this platform`（`session.ts:990-992`）；本机 macOS 不涉及。

## 修复建议（拆分小任务）

> 以下仅建议，不在本次诊断中实施；均需在 `packages/nexora/src` 外无改动前提下另开实现任务。

1. **快捷键接线（核心）**：在 `tui/app.tsx` 的 `useInput` 中识别 Ctrl+V（`input === "\u0016"` 且 `key.ctrl`），在 composer 空闲时调用 `session.pasteImage?.()`，避免被 `app.tsx:1151` 吞掉；不要抢占终端自身的 Cmd+V/文本粘贴。需处理模态打开（picker/help/approval/toolFocus）时忽略该键，并避免一次按键重复触发。修改文件：`tui/app.tsx`。安全/依赖：仅调用既有能力门控与字节校验，无新增依赖；注意不要读取/记录剪贴板文本或图片内容。
2. **若希望支持 Cmd+V 图片粘贴**：应用层无法直接收到 Cmd+V（终端拦截）。可选方案：
   - 文档与提示明确「文本用 Cmd+V，图片用 Ctrl+V 或 `/paste-image`」；这是最低成本、跨终端一致的做法。
   - 或让 TUI 在收到 Ctrl+V 时同时尝试剪贴板图片读取；若 `no_image` 再走终端文本粘贴（但终端文本粘贴不经过应用，应用无法主动读取文本剪贴板，需谨慎，避免破坏现有 bracketed paste）。
   - 不建议自行等待 `ESC[200~` 中夹带私有图片扩展；Ink 当前只解析文本。修改文件：无新增依赖，主要为 `tui/app.tsx` 与文档。
3. **`usePaste` 分流（可选增强）**：当剪贴板同时含图片和文本、或终端发送空/路径文本时，`app.tsx:1159` 可先尝试文本；若为图片且需要自动附加，需定义明确策略（例如文本粘贴中检测到 `file://` 图片路径不自动读图，避免误把用户剪贴板变成上传）。建议默认保持「文本走 `usePaste`，图片走显式 Ctrl+V/斜杠命令」，不把 `usePaste` 变成隐式图片上传。修改文件：`tui/app.tsx`（如做）及文档。
4. **可发现性与门控文案**：
   - 底部 `statusHint`（`app.tsx:1198`）与欢迎语 tips（`banner.ts:118-123`）加入 `/paste-image` 或 `Ctrl+V 粘贴图片`（按实际实现的快捷键写）。
   - 模型不支持图片时，`session.ts:901/946` 的提示可补充「当前模型 <provider>/<model> 的 imageInput=false，可用 /model 切换支持图片的模型」，或在使用 `/paste-image` 前预检并给出更具体指引。
   - 修正 `/model` 选择器提示使用模型描述符能力而非仅 kind 预设（`cli/commands/tui.ts:87-90`），避免 `deepseek-v4-pro` 等被误标为可输入图片。
   - 统一 `session.ts` 门控与 Turn 选择：检查当前 `#modelSelection`（或提取 helper 解析该模型 capabilities），避免切换模型后粘贴门控与 `runTurn` 校验不一致（`session.ts:507,901,946`；`agent-client.ts:424-429`）。
   修改文件：`tui/app.tsx`、`tui/banner.ts`、`tui/session.ts`、`cli/commands/tui.ts`、`docs/USER_GUIDE.md`（如同步文档）。
5. **Windows/WSL 支持（后续独立任务）**：在 `adapters/images/clipboard-image-reader.ts` 为 `win32` 增加 PowerShell 剪贴板读取（如 `Get-Clipboard -Format Image` 转 PNG 字节），WSL 视环境走 Windows 侧或 wl-paste/xclip；为 `defaultRun` 增加对应的 `no_command` 提示。修改文件：`clipboard-image-reader.ts` 及其测试。风险：PowerShell 输出编码/路径、WSL 跨边界访问、依赖系统命令存在性；需保留 `no_command`/`failed` 分支与超时/大小上限（当前 `maxClipboardReadBytes = 8MiB`，`clipboard-image-reader.ts:53`）。
6. **文档与帮助**：`docs/USER_GUIDE.md` 4.4 明确：图片粘贴入口是 `/paste-image`（以及实现后的快捷键）；macOS 需要剪贴板含 PNG/JPEG/WebP 静态图；Windows 暂不支持；Cmd+V 在终端中只发送文本，不保证发送图片。`tui/help.ts` 已自动列出斜杠命令，无需改结构。

## 测试点

- 在 TUI 中，剪贴板含图片且模型 `imageInput: true` 时，按约定的新快捷键（如 Ctrl+V）→ 出现 `[Image #1]` 附件，Enter 后可发送图片。
- 剪贴板为纯文本时按新快捷键 → 不应报错覆盖文本输入（应按约定给出 `No image on the clipboard` 或无操作，不丢失用户已输入内容）。
- 剪贴板无图片 / 图片超大 / 非静态格式 / 超过 4 张 / Turn 运行中 → 分别出现既有 notice 文案，不产生附件。
- 模型 `imageInput: false`（如 `/model @deepseek deepseek-v4-pro` 后）→ 粘贴被拒并提示切换模型；切换回 `deepseek-flash` 后可粘贴（覆盖模型切换门控一致性）。
- 模态框（help/model picker/approval/tool focus/命令候选）打开时按快捷键 → 不触发粘贴。
- 真实 PTY 测试（`test/tui/pty.test.ts` 已有设施）覆盖 Ctrl+V 字节到达 TUI 后 attachment 行出现；macOS 上可用真实 `osascript` 的只读测试或注入 fake reader，避免 CI 依赖剪贴板。
- 回归：`pnpm exec vitest run packages/nexora/test/tui/app.test.tsx packages/nexora/test/tui/session.test.ts packages/nexora/test/adapters/images/clipboard-image-reader.test.ts`；`pnpm typecheck`（实现任务时）。

## 风险与待确认项

- **待确认**：用户所说的「粘贴图片」具体指 Cmd+V 还是 Ctrl+V；本诊断证明两者当前都不会触发图片粘贴，`/paste-image` 可用。
- **待确认**：实际使用终端是否为 Superset/paradev 以外的终端（如 Terminal.app/iTerm2/VS Code 终端），以及是否在本地 GUI 会话中运行 `nexora tui`（决定 osascript 是否总能访问剪贴板）。本机当前终端环境可用。
- **安全**：新增快捷键读取剪贴板属于用户显式动作，但仍应保持既有上限（≤4 张、单张 ≤512KiB、合计 ≤1MiB、静态 PNG/JPEG/WebP）和结构校验，不记录图片/剪贴板内容；不要把 `usePaste` 改成隐式读取剪贴板上传。
- **依赖**：macOS 路径仅依赖系统自带 `osascript`；Linux 依赖 `xclip`/`wl-paste`（缺失时已有 `no_command` 提示）；Windows 支持需要 PowerShell 或额外工具，需评估安装/权限差异。
- **行为边界**：终端对 Cmd+V 的拦截因终端而异，应用无法可靠监听 Cmd+V；修复应以 Ctrl+V 与 `/paste-image` 为可控入口，并在文档/提示中明示。

## 验证方式（只读命令摘要）

```bash
# 基线与依赖
git rev-parse HEAD && git rev-parse origin/main
pnpm install --frozen-lockfile

# 相关测试（已通过）
pnpm exec vitest run packages/nexora/test/adapters/images/clipboard-image-reader.test.ts \
  packages/nexora/test/tui/app.test.tsx packages/nexora/test/tui/session.test.ts \
  -t "paste|clipboard|image"
pnpm exec vitest run packages/nexora/test/tui/app.test.tsx

# 只读验证本机剪贴板（不打印内容）
command -v osascript
osascript -e 'clipboard info'
node --experimental-strip-types -e 'const m=await import("./packages/nexora/src/adapters/images/clipboard-image-reader.ts"); const o=await m.createClipboardImageReader()(); console.log(o.status, o.status==="ok"?o.content.byteLength:"");'

# 只读验证配置能力解析
node --experimental-strip-types -e 'const m=await import("./packages/nexora/src/application/model/provider-registry.ts"); const r=m.resolveProviderTarget({deepseek:{kind:"openai-chat",baseUrl:"https://api.deepseek.com/v1",models:[{id:"deepseek-flash",capabilities:{imageInput:true}}]}},{provider:"deepseek",model:"deepseek-flash"}); console.log(r.capabilities.imageInput);'
```
