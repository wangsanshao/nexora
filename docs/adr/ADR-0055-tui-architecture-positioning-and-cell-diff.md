# ADR-0055：TUI 渲染架构定位：page CLI / Ink 路线与 cell 级 diff 差距

## 状态

Accepted

## 背景

用户问：nexora 现在的 TUI 是不是「page CLI（全屏 TUI）」方案，和 Codex / Claude Code 的实现对比如何。本 ADR 把调研结论、nexora 的定位、以及「是否 fork Ink 补齐 cell 级 diff + 双缓冲」的收益与成本沉淀下来，并给出一段明确的取舍与触发条件。本 ADR 是 ADR-0019（Ink 只在 surface 层）与 ADR-0054（防闪烁三层组合）之上的**定位与差距评估**，不改渲染代码。

### 三个实现的同族关系与差距

三者在「page CLI 全屏 TUI」这一形态上是同构的，但渲染层处在三档：

- **Claude Code**：深度 fork 的 Ink（React）+ Yoga Flexbox + 备用屏 + **cell 级 diff** + `frontFrame`/`backFrame` **双缓冲** + `VirtualMessageList`/`ScrollBox` **虚拟滚动**。与 nexora 同族（都是 Ink/React 声明式），但 Claude Code fork 了 Ink 的输出后端，把 diff 粒度做到 cell 级。
- **Codex CLI**：2025 年从 TypeScript 重写为 **Rust + Ratatui**（即时模式 + buffer cell 级 diff + 零依赖单二进制）。范式与 Ink 族不同（即时模式 vs 声明式），是「换框架」的极端。
- **nexora**：stock Ink 7 + 行级 `incrementalRendering` + 手动备用屏 + 手写视口虚拟化。同族于 Claude Code，但渲染层在**行级**一档。

关键结论：**追平 cell 级 diff 不必换框架**——Claude Code 已证明可以 fork Ink 的输出后端实现，无需整体迁移到 Ratatui。

## 决策

### 1. 定位：page CLI 全屏 TUI，声明式 Ink/React，同族 Claude Code

nexora 的 TUI 是 page CLI（全屏 TUI）方案：进入终端备用屏独占一块私有屏幕，用 Ink/React 声明式渲染 header / transcript / composer / status 全屏布局，退出时恢复主屏（`packages/nexora/src/tui/app.tsx:1323` 写入 `\x1b[?1049h`）。这与 Codex / Claude Code 的 page CLI 形态一致，而非 readline/plain 降级路径（后者在 ADR-0019 已明确排除为唯一交互面）。

### 2. 三方案对比

| 维度 | Claude Code（fork Ink） | Codex CLI（Ratatui） | nexora（stock Ink 7） |
| --- | --- | --- | --- |
| 架构范式 | 声明式 React（fork Ink） | 即时模式 Rust | 声明式 React（stock Ink） |
| Diff 粒度 | **cell 级**（`frontFrame`/`backFrame` 逐 cell 比较） | **cell 级**（buffer 逐 cell 比较） | **行级**（`nextLines[i] === previousLines[i]` 整行比较） |
| 双缓冲 | 有（frontFrame/backFrame） | 有（上一帧 buffer vs 当前帧 buffer） | 无（单份输出网格，`previousLines` 只是行数组快照） |
| 备用屏 | 有 | 有 | 有（手动 `\x1b[?1049h/l`，`app.tsx:1323/1369`） |
| 虚拟滚动 | `VirtualMessageList`/`ScrollBox` 组件 | 终端 widget 视口 | 手写 `windowTranscriptEntries` + `scrollOffset`（`app.tsx:424-449`） |
| 溢出全清风险 | 无（buffer 恒等于视口尺寸，无 overflow 概念） | 无（同上） | 有——靠「帧高恒低于终端高」规避（见下） |
| 依赖形态 | 自维护 fork | 零依赖单二进制 | 发布包 `dependencies` 为空，构建期 esbuild 打包 Ink/React |

### 3. 闪烁问题链与 stock Ink 行级 diff 的因果

闪烁不是单个 bug，而是一条由 stock Ink 渲染模型决定的因果链，逐环修复后仍受制于「行级 diff」这一底层假设：

1. **全量重绘（naive）**：stock Ink 默认 `createStandard` 每次 repaint 都 `eraseLines(previousLineCount)` 擦整帧再全写。→ `19155b7` 开启 `incrementalRendering: true`（`app.tsx:1354`），切到 `createIncremental`。
2. **overflow clearTerminal**：Ink 的 `shouldClearTerminalForFrame`（`node_modules/ink/build/ink.js:89`）在 `isOverflowing`/`wasOverflowing` 时每帧写 `clearTerminal`（`ink.js:768`）。transcript 超过终端高度即命中。→ 视口虚拟化：按 `stdout.rows` 减去固定 chrome 与 `VIEWPORT_SAFETY_ROWS = 1` 裁剪 transcript，**帧高恒低于终端高**（`app.tsx:968-994`）。
3. **单条截断**：虚拟化只决定「显示哪些条」，一条超长 tool output 仍可能撑爆帧。→ `truncateEntryToRows` 把单条截到预算内（`app.tsx:401-410`）。
4. **鼠标滚动**：备用屏隐藏了终端原生 scrollbar，历史无法用鼠标浏览，且触发 scrollback 抖动（`e219294` 备用屏的动因）。→ SGR 鼠标上报（`mouse.ts`）+ `handleMouseEvent` wheel 滚动 + 右侧 scrollbar 指示（`app.tsx:622-632`、`978-1004`），`scrollTranscript` 驱动 `scrollOffset` 平移可见窗口。

**因果**：这一整条链——视口虚拟化、单条截断、备用屏、鼠标滚动——存在的根本原因是 stock Ink 只有行级 diff，且其 `shouldClearTerminalForFrame` 在帧溢出时会退化为全屏清除。cell 级 diff + 双缓冲方案里「输出 buffer 恒等于视口尺寸」，**不存在 overflow 这个状态**，上述规避手段（除「历史可达」的产品需求外）大半会消失。

### 4. 决策结论：短期维持 stock Ink，不 fork、不换框架

- **短期（现在）**：维持 stock Ink 7 + 行级 `incrementalRendering` + 备用屏 + 手写视口虚拟化 + 单条截断 + 鼠标滚动。现有修复已覆盖实测闪烁场景（ADR-0054 的三层组合 + 后续 mouse/scroll 补丁），无必要代码改动。
- **中期（触发式）**：当剩余渲染 bug **不可在 stock Ink 层解决**时，fork Ink 的输出后端补齐 cell 级 diff + `frontFrame`/`backFrame` 双缓冲（Claude Code 已证明路径可行）。
- **长期（仅当战略需要）**：换 Ratatui（Rust 重写），成本最高，仅在「需要零依赖单二进制发布」或「Ink/React 生态无法维持」时才考虑。

## 替代方案

### 方案 A：fork Ink，补齐 cell 级 diff + 双缓冲（中期选项）

在 stock Ink 之上 fork 其输出后端（`log-update.js` 的 `createStandard`/`createIncremental` 与 `ink.js` 的输出网格），改为双 buffer + 逐 cell diff，并移除/替代 `shouldClearTerminalForFrame` 的 overflow 全清路径。

- **收益**：根除行级重写与 overflow clearTerminal 类问题；渲染输出更小（只写变化 cell，而非变化行整行重写）；闪烁彻底避免；性能接近 Claude Code。
- **成本**：fork 并长期维护 Ink 的 diff 引擎，与上游 Ink 解耦，后续 Ink 升级需自行合入；破坏 ADR-0019 的「Ink 只在 surface 层、打包/供应链不变量」（fork 后打包入口需改为本地 fork，`verify-pack` 的离线安装不变量需重新论证）。
- **结论**：**不现在做**。当前闪烁根因已由行级 diff + 视口虚拟化消除；cell 级相较行级的边际收益（每帧少写若干未变化 cell 的字节）在行数少、文本密集的 TUI 里很小。作为中期触发式选项保留。

### 方案 B：整体迁移 Ratatui / tcell（长期选项）

重写渲染层为 Rust + Ratatui（即时模式 + buffer cell 级 diff + 双缓冲 + 零依赖单二进制）。

- **收益**：cell 级 diff 金标准、零依赖单二进制、无 JS 运行时体积。
- **成本**：渲染层从 TS/React 重写为 Rust，跨越语言边界，需重新打通 AgentClient/事件投影/输入/PTY 验收全链路；与 ADR-0019「Ink 只在 surface 层」的既有投入（审批 modal、resume picker、usage 面板、composer 编辑、mouse 滚动等全部组件）全部作废。
- **结论**：**不采用**。成本最高，与「追平 cell 级 diff」这一目标不成比例——fork Ink 即可达到同等渲染效果。

### 方案 C：继续堆 surface 层规避（当前路径，已验证）

在 stock Ink 上继续用手写视口虚拟化 + 单条截断 + 备用屏 + 鼠标滚动规避行级 diff 的缺陷（ADR-0054 + 后续 mouse/scroll 补丁）。

- **收益**：零框架改动、零维护成本、复用现有组件与测试。
- **成本**：每引入一类新 chrome 行都要重算预算与安全余量；历史可达性受 `scrollOffset` 边界限制；规避手段随组件增长而变脆。
- **结论**：**短期采用**，直至触发条件（见「复审条件」）成立。

## 后果

- **正面**：明确了 nexora 的行业坐标（同族 Claude Code、渲染层差一档），沉淀了闪烁因果链，避免后续把「cell 级 diff」误判为「换框架」才能解决的问题。
- **代价**：无代码改动，无运行时影响；新增一条「升级 Ink 需复核输出后端行为」的维护提醒（在 ADR-0019 的 `react-devtools-core` 与 ADR-0054 的 `log-update.js` 之上再记一条）。
- **边界风险**：
  - 视口虚拟化的行高估算（`entryLineCount`/`wrappedLineCount`）与 Yoga 实际布局存在 ±1 行偏差，靠 `VIEWPORT_SAFETY_ROWS = 1` 吸收；组件增多使预算计算变脆。
  - 手写虚拟滚动（`windowTranscriptEntries` + `scrollOffset`）与 Claude Code 的 `ScrollBox`/`VirtualMessageList` 相比是「自研」而非「组件复用」，后续若历史浏览需求复杂化（跨条选择、滚动锚定）成本会上升。
  - 若未来 fork Ink，`verify-pack` 的「发布包 `dependencies` 为空、空缓存离线安装」不变量需重新论证（本地 fork 需进 build 打包链）。

## 验证

本 ADR 为纯文档与评估，无渲染代码改动。验证方式：

- `pnpm typecheck`（含 `tsc -b` + `build-tui.mjs` + test tsconfig `--noEmit`）应通过；
- `pnpm vitest run` 全量应通过（纯文档，预期零代码变化；仅更新 `ADR_INDEX.md` 索引条目）。
- 文中引用的 Ink 内部行为（`log-update.js:175` 行级 diff、`ink.js:89/768` overflow 全清）经 Ink 7.1.1 源码逐行核实；nexora 侧引用（`app.tsx`、`mouse.ts`、`render-diagnostics.ts`）经当前 worktree 源码核实。

## 复审条件

以下事实变化时需重新评估本决策：

1. **触发 fork Ink**：出现真实渲染 bug，且根因落在 stock Ink 的输出后端（行级 diff / `shouldClearTerminalForFrame`）上，无法再用 surface 层规避解决。
2. **触发换 Ratatui**：产品需要零依赖单二进制发布，或 Ink/React 停止支持最低 Node / 生态无法维持。
3. **组件增长**：新增 chrome 行使行高估算系统性偏差、安全余量失效、帧重新溢出，且 surface 层规避成本超过 fork 成本。
4. **历史浏览复杂化**：产品要求跨条选择、滚动锚定、完整 scrollback 保留等，使手写虚拟滚动的复杂度逼近需要组件化（`ScrollBox`/`VirtualMessageList` 级别）的程度。
5. **Ink 上游变化**：Ink 上游合并了 cell 级 diff / 双缓冲能力，或 fork 所需的输出后端 API 发生破坏性变更。

## 实施更新（2026-12-22）

- 手写视口虚拟化已升级为按终端显示行展开/切片的行模型（`tui/transcript-rows.ts` 的 `DisplayRow`/`DisplayLineMeta`），`windowTranscriptEntries` + 整条截断的旧方案被替换；`offset` 按显示行从底部计数，隐藏计数为真实显示行数。
- 鼠标/键盘选择与复制复用同一显示行 cell 与源文本 span，不再维护独立的屏幕行估算；折叠工具保持单行摘要，展开显示完整工具输入/输出与 `apply_patch` diff。
- 仍维持 stock Ink 7 + 行级 diff + 备用屏路线，未触发 fork Ink 的复审条件。
