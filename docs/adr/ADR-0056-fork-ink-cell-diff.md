# ADR-0056：Fork Ink 渲染内核实现 cell 级 diff + 双缓冲

## 状态

Proposed

实现已合入：`pnpm-workspace.yaml` 的 `patchedDependencies` 启用 `patches/ink@7.1.1.patch`，`NEXORA_TUI_CELL_DIFF` 默认开、`=0` 回退 stock 行级 diff；`cell-diff.test.tsx`、`viewport.test.tsx`、`pty.test.ts` 等覆盖。保留 Proposed，待负责人确认后升 Accepted（复审条件含升级 Ink 重放 patch 与真实终端 CPU 观测）。

## 背景

ADR-0054 曾得出结论「行级 diff + 视口虚拟化 + 备用屏已消除闪烁，不追平 ratatui 单元格级 diff（收益/成本不匹配）」。该结论在「只修闪烁」的语境下成立：整屏 erase 与 overflow `clearTerminal` 两个根因已被消除。

本任务反转该决策：用户决定对齐 Claude Code 的 TUI 渲染方案。Claude Code fork 了 Ink，用 `screen.ts`（Int32Array cell 缓冲）+ `diffEach`（整数比较）+ `frontFrame/backFrame` 双缓冲 + cell 级增量 diff，取代 stock Ink 7 的行级 diff。目标是把 cell 级 diff 引入 nexora，作为流式 token / 光标闪烁等高频局部重绘场景的根治手段，并保留可回退 stock Ink 的开关。

### 调研事实（Phase 1）

1. stock Ink 7.1.1 **没有** `screen.ts`。cell 缓冲、双缓冲、`diffEach`、`StylePool.transition`、DECSTBM 都是 Claude Code fork 的产物。
2. stock Ink 的 `output.js` `Output.get()` 内部**已经构建了 cell 网格**（`{type:'char', value, fullWidth, styles}` 的二维数组），但随后 `styledCharsToString(...).trimEnd()` 把它序列化成字符串，cell 粒度被丢弃。
3. `log-update.js` `createIncremental` 只做**行级**比较：`nextLines[i] === previousLines[i]`，不同行整行重写 `cursorTo(0) + line + eraseEndLine`。
4. `ink.js` `shouldClearTerminalForFrame` 在 overflow / fullscreen 转换时写 `clearTerminal`（`\x1b[2J\x1b[3J\x1b[H`），是闪烁的直接元凶；nexora 已用视口虚拟化 + 单条截断把帧高压到视口以下规避。
5. Ink 7 **没有自定义渲染器扩展点**（`render` 只暴露 `incrementalRendering: boolean`），无法注入自定义 diff 后端，只能 fork。

### Spike 结论（`spikes/ink-cell-diff`，React-free）

对 6 类更新模式做 cell 级 diff 与行级 diff 的字节对比：总字节 = 行级的 53.5%；静态帧 0 字节；单 cell 变化 / 流式 append / 每行单 cell 变化分别省 64% / 71% / 67%；frame shrink 场景不触发 `clearTerminal`，改用 `eraseDown` 增量清除。结论**支持**实现 cell 级 diff。

## 决策

采用 **pnpm `patchedDependencies` 机制 patch `ink@7.1.1`**，只改 `build/log-update.js` 一个文件，其余保持不变：

1. 新增 `createCellDiff`：把 Ink 的 ANSI 输出用 `@alcalzone/ansi-tokenize`（`output.js` 生成字符串用的同一库）重新 tokenize 成 per-cell 的 `StyledChar[]`（即 `output.js` 序列化前的逆操作），维护 `previousCells`（backFrame，屏幕上已有）与 `nextCells`（frontFrame，目标帧）双缓冲，逐 cell diff，只写变化 cell。
2. cell 内样式用 `diffAnsiCodes` + `ansiCodesToString` 做**最小 SGR 过渡**，并在行首 `\x1b[0m` 建立已知样式基线，避免局部写改变终端 SGR 状态导致未变 cell 染色错乱；宽字符（CJK）行回退整行重写（罕见，代价等同行级 diff）。
3. 行导航（`cursorUp`/`cursorNextLine`/`eraseLines`）与 `createIncremental` 完全一致，且行首显式 `cursorTo(0)` 锚定列位置（真实 PTY 的 `\n` 不带 ONLCR，LF 不回到列 0）。
4. **cell diff 只在「帧高不变」时启用**：`visibleCount === previousVisible` 时才做行内 cell run diff；帧高变化（grow/shrink，即插入/删除整行导致下方内容整体平移）时对每个变化行退化为整行重写——此时 cell 级比较无对齐性、不可靠，整行重写与 stock 行级 diff 等价且正确。同一帧内若某行变化过半（dense change，如布局把完全无关的行换到该行）也退化为整行重写。流式 token、光标闪烁、单 cell 编辑等「同行稀疏变化」才是 cell diff 的优化目标。
5. 开关 `NEXORA_TUI_CELL_DIFF`：默认开（cell diff），`NEXORA_TUI_CELL_DIFF=0` 回退 stock 行级 diff；仅当 `incrementalRendering: true` 时生效（不改变 `createStandard` 全量重绘路径）。
6. **不改 `ink.js`**：`shouldClearTerminalForFrame` 保留为真实 overflow（如极小终端 resize）的安全兜底；正常操作下视口虚拟化已保证帧高低于视口，cell diff 不引入 overflow，故该全清路径不触发。

### 为什么用 pnpm patch 而不是整目录 vendor 到 packages/nexora

初版尝试把 `node_modules/ink/build` 整体复制到 `packages/nexora/vendor/ink` 并 alias `ink`，但 esbuild / vitest 无法从该位置解析 ink 的传递依赖（`yoga-layout`、`react-reconciler`、`chalk` 等只存在于 ink 的 pnpm 私有 `node_modules` 作用域）。pnpm `patchedDependencies` 让 ink 留在原 pnpm 位置，依赖解析对 esbuild（构建期打包）与 vitest（测试期）天然成立，patch 只作为一个 diff 文件提交（`patches/ink@7.1.1.patch`），diff 面最小、可审计。

## 替代方案

| 方案 | 结论 |
| --- | --- |
| 整目录 vendor ink 到 packages/nexora + alias | 未采用。pnpm 依赖作用域导致传递依赖无法解析，需额外 nodePaths/别名插件，脆弱且 diff 巨大（61 个文件） |
| 自定义渲染器（给 Ink 传扩展点） | 不可行。Ink 7 无此扩展点 |
| 完整复刻 Claude Code fork（Int32Array cell 缓冲从 renderer 出、StylePool.transition、DECSTBM 滚动区） | 暂不采用。功能目标（cell 级 diff + 双缓冲 + 不触发 clearTerminal）已被「写层 re-tokenize」子集达成，DECSTBM / 整数 cell 缓冲列为后续 refinements（见复审条件） |
| pnpm `patchedDependencies` patch `log-update.js` | **采用** |

## 后果

- **正面**：流式 token / 光标闪烁 / spinner 列只写变化 cell，输出字节显著下降，局部重绘不整行擦写；正常操作下 `clearTerminal` 全清路径不触发。
- **代价**：fork 与上游 Ink 解耦，升级 Ink 时须重放 patch 并复核 `log-update.js` / `ink.js` 的 diff 与门控行为（已写入 `patches/ink@7.1.1.patch` 与下方复审条件）；cell diff 每帧多做一次 tokenize（`output.js` 已做一次，这是第二次），CPU 开销可忽略（相对 Yoga 布局与 diff 本身）。
- **边界风险**：
  - 宽字符行回退整行重写，行为与 stock 一致，无回归。
  - cell diff 的样式过渡依赖 `@alcalzone/ansi-tokenize` 的 `diffAnsiCodes`（`output.js` 已在用同一依赖），不新增直接依赖。
  - 渲染层只接触字符与样式，不接触 prompt / 工具参数，满足「不得泄漏」约束。

## 验证

- `pnpm spike:ink-cell-diff`：cell 级 diff 字节数 ≤ 行级 diff、静态帧 0 字节、shrink 不触发 clearTerminal。
- `pnpm typecheck` + `pnpm vitest run` 全量：`test/tui/pty.test.ts`（真 PTY）、`viewport.test.tsx`（断言帧高 ≤ 视口且 `clearTerminal` 不出现）、`mouse.test.tsx`、`render-diagnostics.test.ts` 全部不回归。
- 新增 `test/tui/cell-diff.test.tsx`：单 cell 变化只写该 cell；静态帧零输出；cell diff 输出 ≤ 行级 diff；`clearTerminal` 不出现；`NEXORA_TUI_CELL_DIFF=0` 回退 stock 行级 diff。
- `test/tui/render-harness.ts` 新增 `renderScreen`（最小 ANSI 终端仿真，重建屏幕文本）：`pty.test.ts` 的 `clean()`/`waitFor()` 改用它。stock 行级 diff 整行重写，`stripAnsi` 展平字节即可断言；cell diff 只写变化 cell + 光标移动，必须重建屏幕才能断言最终内容——这也是「真 PTY 套件验证 cell diff」的正确方式。

## 复审条件

- 升级 Ink 后 `log-update.js` / `ink.js` 的 diff 与门控行为变化（尤其 `shouldClearTerminalForFrame` 触发条件放宽），需重放 patch 并复核。
- 出现真实可测量的流式渲染 CPU 开销（第二次 tokenize 被 profiler 证实），再评估「cell 缓冲从 renderer 直出」以省去 re-tokenize。
- 需要更极致的输出压缩（DECSTBM 滚动区、Int32Array 整数 cell 比较、StylePool.transition 缓存），再升级为完整 Claude Code 式 fork。
- 用户要求默认关闭 cell diff（当前默认开，`NEXORA_TUI_CELL_DIFF=0` 回退）。
