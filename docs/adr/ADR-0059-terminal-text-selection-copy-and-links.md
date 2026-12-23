# ADR-0059：终端文本选择、复制与链接打开

## 状态

Proposed

**实现与验证更新（2026-12-23）**：选择/复制/链接打开已合入并验证（系统剪贴板命令 + OSC 52 兜底、http/https URL opener、linkify/OSC 8、`Ctrl+G` 浏览模式、鼠标拖选/右键复制，并与渲染/视口共用 `tui/transcript-rows.ts` 显示行模型）；剩余项为完整 scrollback 保留（退出备用屏后仍可翻历史）。保留 Proposed，待负责人按验证/复审条件确认后升 Accepted。

## 背景

用户反馈两条交互缺陷：对话历史「选择不了、复制不了」，链接「无法点击打开外部浏览器」。这是 ADR-0055 复审条件第 4 条「历史浏览复杂化（跨条选择、滚动锚定、完整 scrollback 保留）」的首次触发。

现状盘点（基于 main `97db5f7`）：

- **已就绪**：历史滚动（`scrollOffset`/`scrollSpeed`/`/scroll-speed`、SGR 滚轮、键盘 PgUp/PgDn、右侧滚动条、`windowTranscriptByLines` 行级窗口化）；SGR 鼠标底层（`tui/mouse.ts` 已解析 press/release/motion 拖拽坐标，但 `app.tsx` 的 `handleMouseEvent` 只消费滚轮，左键按下/拖动/松开被丢弃）；读剪贴板图片（`adapters/images/clipboard-image-reader.ts`，零依赖系统命令 + 注入 runner 范式）。
- **缺失**：文本选择（键盘与鼠标都没有）、写系统剪贴板、链接高亮与打开。

硬约束（ADR-0019「Ink 只在 surface 层」、ADR-0026「发布包 `dependencies` 为空」）：Ink/React 是 optional 动态加载、构建期 esbuild 打包，发布包保持零运行时依赖。因此复制与打开必须零 npm 依赖，用**终端协议（OSC 52 / OSC 8）+ 系统命令**实现，测试沿用注入 runner / platform / env 的 seam。

## 决策

### 1. 复制到系统剪贴板：双通道兜底

新增零依赖 adapter `adapters/terminal/clipboard-writer.ts`：

- **系统命令优先**：`pbcopy`（macOS）/ `xclip` 或 `wl-copy`（Linux，按 `WAYLAND_DISPLAY`/`DISPLAY` 选择）/ `clip.exe` 或 `powershell -NoProfile -Command Set-Clipboard`（Windows）。
- **OSC 52 兜底**：命令缺失或失败时，向 stdout 写 `ESC]52;c;<base64>ESC\`，由终端把文本写入系统剪贴板（SSH 下也能传回本地）。
- 命令解析与 `clipboard-image-reader.ts` 同构：纯函数按 `platform`/`env` 解析，`run` 注入，测试永不触碰真实剪贴板与系统命令。

### 2. 打开外部浏览器：零依赖 + scheme 白名单

新增 `adapters/terminal/url-opener.ts`：`open`（macOS）/ `xdg-open`（Linux）/ `cmd /c start`（Windows），`execFile` 无 shell。**只允许 `http`/`https`**，其余 scheme（`file://`、`javascript:` 等）一律拒绝，杜绝命令注入与本地文件外泄。

### 3. 文本选择：键盘与鼠标两种交互都做

- **键盘浏览模式**：把现有 `toolFocus`（`Ctrl+G`，目前只聚焦 `tool_call` 条目）泛化为覆盖全部 entry（user / agent / reasoning / tool_call）的「浏览模式」。聚焦后 `y` 复制该条纯文本、`Shift+Y` 复制整段对话、`o` 打开该条内链接、`c` 复制该条内首个链接。
- **鼠标拖动选择**：复用 `mouse.ts` 已解析的 SGR 1002 拖拽（左键按下 = 锚点、`MOUSE_MOTION` 拖拽 = 扩展、松开 = 结束）。新建「屏幕显示行 → 源文本字符偏移」索引（复用 `entryLineCount`/`wrappedLineCount`/`sliceLinesMiddle` 的 wrap 算法，保持与 Ink 渲染一致），选中区域用 Ink `Text` 的 `inverse` 反白渲染，松开即复制（或 `y` 再复制）。这是本 ADR 成本最高的一项：行索引必须与 Ink 实际布局（前缀、wrap、truncate、滚动条占位列）逐 cell 对齐。

选择与复制是数据层 + 渲染样式，不触及 cell diff 内核（ADR-0056）：选中区只是给对应片段加 `inverse` SGR，cell diff 会按既有逻辑 diff 这些样式变化。

### 4. 链接高亮与点击

- **必做（零风险）**：`tui/linkify.ts` 提取 URL（裸 `http(s)://` + markdown `[text](url)`），渲染时高亮（accent + underline）；浏览模式 `o` 键盘打开。
- **可选（spike 决定）**：OSC 8 终端超链接（`ESC]8;;url ESC\ text ESC]8;; ESC\`），让终端 Cmd/Ctrl+Click 真正点击打开。**接入前必须 spike 验证两点**：(a) cell diff 路径下 `@alcalzone/ansi-tokenize` 对 OSC 8 序列的 tokenize 是否会破坏链接；(b) Ink 的宽度计算（`string-width`/`strip-ansi`）是否把 OSC 8 当作可见字符导致 wrap 错位。任一不通过，则本 ADR 记录「不支持 OSC 8 点击」的理由，退回「高亮 + 键盘打开」，不内嵌 OSC 8。

## 替代方案

| 方案 | 结论 |
| --- | --- |
| 引入 `clipboardy` / `open` / `terminal-link` 等 npm 依赖 | 未采用。违反 ADR-0026 发布包零依赖不变量，且 `clipboardy` 是 native 依赖链。OSC 52 + 系统命令覆盖同等能力。 |
| 仅 OSC 52 复制 | 未采用为主通道。部分终端默认禁用或需配置，确定性弱于系统命令；保留为兜底而非唯一通道。 |
| 仅键盘选择（不做到字符级鼠标拖动） | 未采用。用户明确要求「像终端一样选择」，鼠标拖动是核心体验；但键盘浏览模式先落地以降低风险。 |
| OSC 8 不验证直接接入 | 未采用。cell diff 的 re-tokenize 与宽度计算对 OSC 8 的兼容性未证实，直接接入可能引入 wrap 错位与链接损坏。 |
| 完整 scrollback 保留（退出备用屏后仍可翻历史） | 本次不做。产品目标仍是「备用屏内滚动 + 选择复制」，完整 scrollback 保留列入复审条件。 |

## 后果

- **正面**：补齐「选择 / 复制 / 链接打开」三项终端交互，对齐 Claude Code / 终端原生选择体验；全部零 npm 依赖，发布包不变量不变；复用 SGR 鼠标、行高估算、注入 runner 等既有投入。
- **代价**：鼠标拖动选择需维护「屏幕行 → 源文本偏移」索引，与 `entryLineCount` 等 wrap 算法强耦合，后续布局改动须同步索引；OSC 8 若 spike 通过，还需在 cell diff（ansi-tokenize）与行级 diff 两条路径各验证一次。
- **边界风险**：
  - 行索引与 Ink 实际布局 ±1 行偏差（ADR-0055 已记录的行高估算偏差）会直接表现为「选中偏移一格」，需用单测锁定 wrap/truncate 边界用例。
  - OSC 52 在少数终端默认关闭，复制会静默失败；fallback 顺序与「无命令且终端不支持 OSC 52」的双失败需给出明确 notice。
  - 链接打开依赖系统 `open`/`xdg-open` 存在；缺失时给出可操作的 notice（与 clipboard-image-reader 的 `no_command` 一致）。

## 验证

- `pnpm typecheck` + `pnpm vitest run` 全量不回归（`mouse.test.tsx`、`viewport.test.tsx`、`cell-diff.test.tsx`、`pty.test.ts`、`render-diagnostics.test.ts`）。
- 新增单测：`clipboard-writer`（平台/命令解析、OSC 52 base64、注入 runner 各分支）、`url-opener`（http/https 白名单、scheme 拒绝、no_command）、`linkify`（裸 URL / markdown / 边界）、浏览模式（键盘 y/Shift+Y/o、覆盖全部 entry）、鼠标选择（press/motion/release → 选中文本、坐标映射、inverse 高亮）。
- spike：`pnpm spike:<osc8>` 产出 ansi-tokenize 与 string-width 对 OSC 8 的处理结论，决定「接入 / 退回高亮 + 键盘打开」。

## 复审条件

- 出现真实终端「选中偏移一格」且无法用 wrap 边界单测锁定，需重新评估「屏幕行索引」是否应改为渲染层直出（复用 cell diff 的 cell 网格）。
- OSC 8 若 spike 不通过，未来 Ink 上游或 ansi-tokenize 支持 OSC 8 时重新评估接入。
- 产品要求「完整 scrollback 保留 / 退出备用屏后仍可翻历史」，需重新评估备用屏与虚拟滚动的取舍（ADR-0055 复审条件第 4 条的延续）。

## 实施更新（2026-12-22）

- 选择/复制/链接打开已落地：系统剪贴板命令 + OSC 52 兜底、http/https URL opener、linkify/OSC 8、`Ctrl+G` 浏览模式（`y` 复制条目、`Shift+Y` 复制完整对话、`o`/`c` 链接操作、`Enter` 展开/折叠工具卡片）与鼠标拖选/右键复制。
- 选择布局已改为与渲染、视口滚动共用 `tui/transcript-rows.ts` 的显示行模型；原决策中独立的「屏幕显示行→源文本偏移」索引与 wrap 估算已移除，降低 ±1 行选中偏移风险。
- 完整 scrollback 保留（退出备用屏后仍可翻历史）仍为未做项，继续保留在复审条件中。
