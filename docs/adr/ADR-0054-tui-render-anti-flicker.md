# ADR-0054：TUI 渲染防闪烁：增量 diff + 视口虚拟化 + 备用屏

## 状态

Accepted

## 背景

TUI 整屏闪烁的根因在近期提交中已修复（`19155b7` incrementalRendering + 视口虚拟化、`e219294` 备用屏、`bc91958` 时间驱动光标）。本 ADR 把「为什么这样修」和「业界方案对比」沉淀下来，并评估是否还有残余可优化的渲染点（结论先行：当前实现已最优，无必要代码改动）。

### 问题与根因

闪烁由三个因素叠加放大：

1. **全量重绘（naive）**：Ink 默认 `createStandard` 模式（`incrementalRendering` 缺省为 `false`，见 `node_modules/ink/build/render.js:17`）在每次 repaint 时 `eraseLines(previousLineCount)` 擦掉整帧再全量重写。任何微小变化（流式 token、光标）都会整屏 erase+rewrite。
2. **overflow clearTerminal**：Ink 的 `shouldClearTerminalForFrame`（`node_modules/ink/build/ink.js:89`）在输出高度超过视口高度时（`isOverflowing`/`wasOverflowing`）每帧都写 `clearTerminal`（`\x1b[2J\x1b[3J\x1b[H`）全清。transcript 一旦超过终端高度，就会命中这条「全屏清除」路径。
3. **高频重绘放大**：流式 delta（每 16ms 合并一次重绘）和光标闪烁（200ms 时钟）持续触发 repaint，把前两者的全清/全重写代价按帧数放大。

## 决策

采用三层组合，全部落在 surface 层（不改 Ink 核心，不换框架）：

1. **行级 diff**：`renderTui` 开启 `incrementalRendering: true`（`packages/nexora/src/tui/app.tsx:1026`）。Ink 切换到 `createIncremental`（`node_modules/ink/build/log-update.js:105`），只重写变化行——`nextLines[i] === previousLines[i]` 的行直接跳过（`log-update.js:175`），不再整帧 erase。
2. **transcript 视口虚拟化**：按 `stdout.rows` 减去固定 chrome（header/分隔线/modal/composer/状态行）的剩余行数裁剪 transcript，只保留最新的若干条（`app.tsx:680-710` 的 `fitTranscriptEntries`）。关键不变量是**帧高始终低于终端高度**，从而永远不触发 `shouldClearTerminalForFrame` 的 overflow 全清。行高按 `entryLineCount`（CJK 记 2 列、软换行）估算，并预留 `VIEWPORT_SAFETY_ROWS = 1` 的安全余量（`app.tsx:81`），宁可少显示一条也不让帧顶到终端高度。
3. **备用屏（alternate screen）**：进入 `\x1b[?1049h`、退出 `\x1b[?1049l`（`app.tsx:985-986`、`1000-1001`、`1039`），门控在 `stdout.isTTY`。备用屏让 TUI 独占一块私有屏幕，主屏幕的 scrollback 滚动不会把 Ink 底部锚定的增量重绘顶歪；退出时恢复原屏幕。保留 `alternate_screen` 配置（默认开）允许回到 scrollback 模式。

### 明确不换 Ink 追平 ratatui 单元格级 diff 的理由

ratatui/tcell 是「双缓冲 + 单元格级 diff」的金标准：每帧渲染进 buffer，与上一帧逐 cell 比较，只写变化 cell。Ink 的 `incrementalRendering` 只做到**行级** diff（整行字符串比较后 `cursorTo(0) + line + eraseEndLine` 重写），不是 cell 级。我们没有追平它，理由：

- **收益不匹配**：闪烁的根因是「整帧 erase」和「overflow 全清」，行级 diff 已消除这两者。cell 级 diff 相较行级 diff 的边际收益（每帧少写若干未变化 cell 的字节）在行数少、文本密集的 TUI 里很小，且 Ink 行 diff 已经用 `hasChanges` 短路了完全未变的帧。
- **重写成本高**：追平 cell 级 diff 意味着替换 Ink 的 `log-update` 输出后端（自实现双缓冲 + cell diff + `Begin/EndSynchronizedUpdate` 原子帧），或整体迁移到 ratatui 生态。两者都远超「防闪烁」这一目标的价值，且会破坏 ADR-0019 已定的「Ink 只在 surface 层」边界与打包/供应链不变量。

## 替代方案

| 方案 | 粒度 | 闪烁 | 代表 | 结论 |
| --- | --- | --- | --- | --- |
| 1. 全量重绘（naive） | 整屏 erase + 全帧重写 | 严重 | Ink `createStandard`（默认）、早期 nexora | 踩过的坑，已弃 |
| 2. 行级 diff | 只重写变化行 | 低 | Ink `incrementalRendering`（**已启用**）、Textual compositor | **采用** |
| 3. 单元格级 diff（双缓冲） | 每帧入 buffer 与上帧逐 cell diff | 极低 | ratatui、tcell（lazygit/k9s/htop）、curses physical/virtual screen | 金标准，收益/成本不匹配，不追平 |
| 4. 双缓冲 + 同步更新 | cell diff + Begin/EndSynchronizedUpdate 原子帧 | 极低、无撕裂 | tetro-tui、Kitty | 不采用，理由同上 |
| 5. 备用屏 + 虚拟滚动 | 固定视口 + 内部滚动，避免 overflow clearTerminal | 低 | vim/less/htop | **采用**（备用屏 + 视口虚拟化是其组合） |

关键证据：

- cloudparts 原文：「Repainting every cell on each change sends more characters and flickers, so libraries keep two copies of the screen and send only the difference」。
- Claude Code TUI 研究（Ink 系）：Ink diff 引擎 patch 类型 `{ type: clearTerminal, reason }` 注释「全屏重绘（触发 flicker）」——即 `shouldClearTerminalForFrame` 在 overflow 时的全屏清除，nexora 已用视口虚拟化规避（`app.tsx:683-684` 注释即指向这一路径）。

## 残余优化点评估与结论

### 1. 光标闪烁 200ms 时钟的写出门控

`setInterval(blink, 200)`（`app.tsx:311`）每秒触发 5 次 re-render，但光标 glyph 是时间驱动的（`cursorGlyph(now, color)`，半周期 `CURSOR_BLINK_HALF_PERIOD_MS = 530`，`composer.ts:231/239`），相位翻转每 530ms 才发生一次。**门控是否真生效？——是。** 核实 Ink 7.1.1 源码，写出门控有三层，全部短路无变化帧：

1. `ink.js:791`：`output !== this.lastOutput || this.log.isCursorDirty()` 才进入写入。
2. `ink.js:224`：`this.log.willRender(output)`（即 `hasChanges`）决定是否包 `bsu`/`esu` 同步标记。
3. `log-update.js:128`：`hasChanges` = `str !== previousOutput || cursorChanged`，不变化直接 `return false` 不写。

blink tick 若未翻转 glyph，`output === lastOutput`，三层都短路，**零终端 I/O**。残余开销仅为 CPU 侧：React reconciliation + Ink 输出网格构建（80×N 字符矩阵）+ 字符串比较，5 次/秒，idle 树很小，可忽略。

**结论：不改 200ms。** 200ms 是对 530ms 半周期方波的 Nyquist 安全采样（5 次/秒采样 1.06s 周期），保证相位翻转最迟 200ms 内被下一次 repaint 捕获。改为 530ms 会以恰好等于周期的频率采样方波，定时器漂移/抖动会让相邻两次采样落在同一相位，造成肉眼可见的 1060ms「停顿」（混叠）。「仅在 glyph 相位翻转时触发」需要相位对齐的自调度 `setTimeout`（算下一次翻转时刻再定时），复杂度与收益不成比例，属过度设计。当前实现（时钟只跑在 `theme.color && !modalOpen`，`app.tsx:310`）已是合理取舍。

### 2. resize 触发的一次性 clearTerminal

resize 改变 `columns`/`rows` → viewport 预算重算。Ink 的 `viewportRows` 直接读 `getWindowSize(stdout).rows`（`ink.js:753`），而 React 组件的 `stdout.rows` 经 `resize` 事件异步更新（`app.tsx:329-336`），存在一次帧的瞬态错位，可能触发一次 `isOverflowing` 全清。

**结论：无需额外处理。** 这是一次性的、几何变化后的重新锚定，非逐帧闪烁；`pty.test.ts` 已覆盖运行中 resize 的帧正确性（80→120 列）。符合业界惯例（vim/htop resize 同样全清一次）。

### 3. 其他 clearTerminal 触发点（modal 开合、welcome 切换）

modal 开合、welcome 切换只改变 chrome 行预算 → `visibleEntries` 窗口平移 → 走增量行 diff，不触发 clearTerminal（帧始终低于视口高度）。未发现任何手工 `clearTerminal`/`eraseScreen` 写入点（源码仅 `app.tsx:683` 一处注释引用该路径）。

### 总体结论

当前实现已最优，无必要代码改动。上述残余点均为「一次性、退化场景、可忽略 CPU」类别，无一构成逐帧闪烁或真实开销，故不做无意义改动。

## 后果

- **正面**：消除整屏闪烁与 scrollbar 周期性闪烁；流式 token 与光标只在变化行上重写；备用屏隔离 scrollback 干扰。
- **代价**：视口虚拟化让老 transcript 在超长会话里被裁剪掉（仅显示最新 N 条），需要用户理解这是「只显示视口」而非「内容丢失」——权威数据仍在 ThreadState/journal，surface 只是投影（与 ADR-0019 的 surface 边界一致）。
- **边界风险**：
  - 行高估算（`entryLineCount`/`wrappedLineCount`）与 Ink Yoga 实际布局存在 ±1 行差异，已用 `VIEWPORT_SAFETY_ROWS = 1` 吸收；余量失败时宁可隐藏一条也不溢出。
  - 极小终端（`rows ≤ chrome`）时 `terminalRows - chromeRows - SAFETY` ≤ 0，`fitTranscriptEntries` 返回空、transcript 被压到 0 条（`app.tsx:267-278`、`710`）；welcome 盒在极小终端可能溢出触发一次全清。均为退化场景，一次性，无闪烁。
  - `incrementalRendering` 依赖 Ink 的 `createIncremental` 后端，升级 Ink 时需复核 `log-update.js` 的行为（已在 ADR-0019 的「升级 ink 复核 react-devtools-core」之上再记一条）。

## 验证

- `viewport.test.tsx`：断言帧高 ≤ 终端高度、且 `\x1b[2J\x1b[3J\x1b[H`（clearTerminal）从未出现在输出中（`viewport.test.tsx:146-150`）。
- `app.test.tsx`：时间驱动光标（`now` 注入固定相位、blink 不随按键翻转、idle composer 持续重绘）；`alternateScreen: false` 时不进备用屏。
- `pty.test.ts`：真实 PTY 下 80/120 列、运行中 resize、`\x1b[?1049h/l` 进/出备用屏、Ctrl+C 130 与光标恢复。
- 本文残余评估通过 Ink 7.1.1 源码（`ink.js`、`log-update.js`）逐层核实门控。

## 复审条件

- 升级 Ink 后 `log-update.js`/`ink.js` 的 diff 与门控行为变化（尤其 `shouldClearTerminalForFrame` 触发条件放宽）。
- 行高估算因新增组件（新的 chrome 行）再次与 Yoga 布局系统性偏差，导致安全余量不够、帧重新溢出。
- 产品需要保留完整 scrollback 内的老 transcript（届时视口虚拟化需改为可滚动历史，而非只保留最新 N 条）。
- 出现真实可测量的 idle 重绘 CPU 开销（例如被 profiler 证实），再考虑相位对齐的自调度 blink 时钟。

## 实施更新（2026-12-22）

- transcript 投影不再按 2000 字符截断消息、不再只保留最后 50 条；历史消息、推理摘要、工具输入/输出与 `apply_patch` diff 完整保留，流式临时文本不再按 8000 字符截断。
- 视口虚拟化改为按终端显示行展开与切片（`tui/transcript-rows.ts`），不再对旧 transcript 做条目级裁剪或单条破坏性截断；隐藏提示使用真实显示行数，中文长段落折行后可连续滚动。
- 帧高仍通过显示行预算与安全余量保持低于终端高度，避免 overflow `clearTerminal`；上文「只保留最新 N 条」的旧描述以本节为准。
