# ADR-0019：Ink TUI

## 状态

Accepted

GitHub Actions run `33180866893` 已在 macOS、Linux、Windows × Node 22.13.1/24.20.0 通过 CJK、无颜色、TTY-like resize 和 Ctrl+C 输入 contract。

## 实施进度

阶段 5 骨架已落地（`packages/nexora/src/tui`）：

- `transcript.ts`：从权威 `ThreadState` 生成本地 transcript，按 `appendedRecordSequence` 排序；user 消息取自 steered model item，tool_call/tool_output 只显示工具名、调用序号与状态，正文有长度上限。
- `session.ts`：`TuiSession` 持有 `InProcessTransport`，事件只作为“重新读取快照”的信号；submit/interrupt/close 全部经 transport，关闭顺序与 headless 一致。
- `app.tsx`：Ink 组件渲染 header、transcript、composer、状态行与常驻 degraded sandbox 提示；Ctrl+C 两阶段语义（运行中 interrupt，空闲时退出 130）；Enter 发送、Backspace 编辑。
- `index.ts`：`nexora tui` 要求 TTY；Ink/React 动态加载打包后的运行时，运行时缺失时仍 fail closed（`tui_runtime_missing`），而发布包通过构建期打包保持 `dependencies` 为空。
- CLI 使用 scripted echo provider（无网络、无工具副作用），并支持 `--workspace/--cwd/--state-dir/--thread`。
- token 级 delta：`session.ts` 订阅 `transport.onDelta`，按 `turnId|stepId|providerItemId` 累积成一条 pending 条目；durable agent item 或 turn 终态到达时立即丢弃对应 partial，所以流式文本永远只是 durable 内容的预览。文本上限 8000 字、并发 partial 上限 8，超限丢弃最旧条目。
- approval modal：`approval-controller.ts` 把 scheduler 的 `ApprovalResolver` 桥接成 FIFO 队列；modal 只显示工具名、risk、purpose、`relativePath/path/cwd/query` 派生目标（160 字、去控制字符）与 arguments hash，不含原始参数。`y` 批准、`n` 或 Esc 拒绝，abort 永远优先于迟到的批准，`close()` 把未决请求结算为 cancelled。`metadata-loss` 这类二次审批会在同一 Turn 内再次弹出，标题带 purpose。
- diff/command cards：`cards.ts` 从已提交的 tool_call `argumentsJson` 生成卡片正文——结构化 patch 显示 `path` + 前 4 行 `-`/`+`（超出用省略行），命令类工具显示 `$ program args`；按文件数（3）、行数、行长（120）和参数长度（32 KiB）设限，控制字符被净化。卡片是本地 surface 投影，只读 `ThreadState`，不进入 `jsonl/v1`。
- resume picker：`Ctrl+R` 通过 `ThreadCatalog`（CLI 用 projection `listThreads`，上限 20）列出 Thread，`j/k`/方向键移动、Enter 切换、Esc 取消。切换时先打开新 Thread 再关闭旧 Thread：打开失败保留当前会话并提示，成功则重建 transport/delta 订阅并按新 Thread 重放 transcript。运行中的 Turn 不允许切换，当前 Thread 被确认时只关闭 picker、不重开。
- usage/context 面板：`status.ts` 只读 durable 状态生成面板——最近 sampling step 的 `context.estimatedTokens`、最近 compaction checkpoint 的 `tokenAccounting`，以及 `AgentClient.contextWindow`（窗口减去 output reserve）；provider exact usage 尚未持久化，面板一律标注为估算，不虚构精确值。
- 宽度与 resize：`separatorWidth`/`truncateToColumns` 按显示宽度（CJK 记 2 列）约束单行 chrome（header、notice、审批目标、picker 行、status/context/compaction、degraded sandbox 提示），transcript 正文交给 Ink 自动换行；`TuiApp` 通过 `useStdout` 读取 `columns` 并订阅 `resize`，测试用伪 TTY（可写 `columns` + `emit("resize")`）覆盖 80/120 列。
- 测试互操作：Ink 在任何 `CI` 进程里默认按非交互处理并抑制帧，`renderTui` 因此提供显式 `interactive` 覆盖项，伪 TTY 测试必须传 `true`；生产路径仍由 TTY 检查决定，不改变运行时行为。
- delta 帧级合并：`#applyDelta` 只更新内存 partial，经 `#scheduleNotify` 合并为每 16 ms 最多一次重绘（`notifyIntervalMs`/`deltaScheduler` 可注入）；durable 事件与 submit/interrupt/resume 仍立即重绘并取消待处理帧，terminal 状态不会被延迟。
- 分发：`scripts/build-tui.mjs` 用 esbuild 把 `app.tsx` + ink + react + yoga（base64 wasm）打成单个 ESM 文件，覆盖 tsc 产出的 `dist/tui/app.js`（`app.d.ts` 保留）。发布包 `dependencies` 继续为空，`verify-pack` 的空缓存离线安装不受影响；安装后 smoke 直接 `import` 该 bundle 并断言导出，证明没有裸依赖残留。ink 的 `react-devtools-core`（DEV 模式可选依赖）在构建期替换为 no-op stub，CJS 依赖的 `require('assert')` 由 banner 注入的 `createRequire` 承接。构建自检要求 bundle 可被 `import` 且导出 `renderTui`/`TuiApp`。

- 完整历史与显示行视口（2026-12-22）：transcript 投影删除默认 2000 字符截断与最后 50 条裁剪，历史消息、推理摘要、工具输入/输出与 `apply_patch` diff 完整保留；流式临时文本不再按 8000 字符截断。视口改为按终端显示行展开与切片（`tui/transcript-rows.ts`），折叠工具保持单行摘要、展开查看完整正文，选择/复制与渲染共用同一行模型。
- 真实 PTY 验收：`test/tui/pty.test.ts` 用 node-pty 驱动构建产物（`dist/bin/nexora.js tui`），在 macOS/Linux/Windows 三平台覆盖 80/120 列、运行中 resize、Ctrl+C 退出 130、光标隐藏/恢复，以及真实键盘输入与流式回复（六格 CI run `41449590436`，Windows 复用 ConPTY）；PTY 工具能力由 `spikes/pty` 独立验证（run `41428372384`）。

## 背景

Nexora 阶段 5 需要交互式终端界面，同时保持 headless、JSONL 和 app-server 共用 AgentClient。TUI 需要 CJK、resize、Ctrl+C、无颜色、非 TTY 和稳定快照能力，不能把这些行为留到产品实现后才验证。

证据见 [Ink Spike](../spikes/ink.md)。

## 决策

首版 TUI 使用 Ink + React，但 Ink 只存在于 surface 层：

- 不直接依赖 Thread actor、ToolRouter、Provider、journal 或 SQLite；
- 通过 AgentClient 和 audience-specific event projection 获取状态；
- stdout/stderr、TTY/non-TTY 和机器协议边界由 CLI surface 决定；
- Ctrl+C 采用第一次 interrupt 当前 Turn、第二次 shutdown 的产品语义；
- 所有用户可见 UI 变更必须有确定性 snapshot/结构化 frame 测试；
- host execution 必须持续显示 ADR-0011 的 degraded sandbox 状态；
- 分发采用构建期打包而不是运行时依赖：Ink/React 及 yoga 被 esbuild 打成单个 ESM 运行时文件，发布包依赖集保持为空，离线安装与供应链策略不变。

## 替代方案

### 手写 ANSI TUI

未采用。输入、布局、CJK 宽度、cursor/raw mode 和组件生命周期成本高，会把精力从 Agent runtime 转移到终端框架。

### 只提供 readline/plain UI

未采用为唯一交互面。它适合 headless/降级路径，但不能承载审批、diff、stream、resume picker 和状态卡片。

### Ink 进入核心 runtime

未采用。它会让 headless/app-server 依赖 React 生命周期，并导致 TUI 与自动化走不同业务路径。

### 把 ink/react 声明为 package dependencies

未采用。`verify-pack` 要求发布包 `dependencies`/`optionalDependencies` 为空并在空缓存下离线安装；引入运行时依赖会破坏该不变量，也让 `nexora tui` 在离线环境不可预测。

## 后果

- 获得 React 组件模型、flex layout、输入 hook 和测试库；
- 增加 React/Ink runtime 体积和终端兼容矩阵；打包后单文件约 420 KiB，tarball 仍远低于 5 MB 上限；
- 构建链多一个仅开发期的 `esbuild` 依赖与 `scripts/build-tui.mjs`，发布物仍是纯 `dist`；
- ink 的 DEV 专属 `react-devtools-core` 需要构建期 stub，升级 ink 时要复核该可选依赖；
- 高频 delta 必须在 surface 层合并，不能让 Ink render backpressure 阻塞核心；
- 非 TTY 必须选择 plain/headless 行为，不能假装完整交互可用；
- raw mode、异常退出与真实 OS resize 仍依赖真实终端环境验证。

## 验证

接受前：

1. 六格矩阵通过 ESM/TS 构建；
2. CJK compact/wide frame 一致；
3. 无颜色的 mock/non-interactive frame 不输出 ANSI；
4. TTY-like output stream 的 `columns`/`resize` event 触发新 frame，两阶段 Ctrl+C 输入解析 contract 通过；
5. Windows 不出现不同换行或宽度快照；
6. Spike 依赖不进入公开包，直到阶段 5 正式采用。

阶段 5 已覆盖：审批、diff/命令卡片、delta stream、resume picker、usage/context 面板、80/120 列 frame、`resize` 重绘、两阶段 Ctrl+C、stdout 零污染、慢订阅者的帧级合并、打包产物的真实渲染与 `verify-pack` 安装后 import smoke；以及真实 PTY 下的 80/120 列、运行中 resize、raw 输入、Ctrl+C 130 与 cursor 恢复（`test/tui/pty.test.ts`，macOS/Linux）。

Windows 的 TUI 真实终端验收已启用：ConPTY 下同一组断言通过；目录级 durability 仍不可用（ADR-0031），但不影响 TUI 验收范围。

## 复审条件

- 六格矩阵出现无法规避的 CJK、输入或非 TTY 差异；
- Ink/React 停止支持最低 Node；
- 高频事件导致不可接受的 render/backpressure；
- 产品需要完整终端模拟器或 PTY pane；
- TUI 无法保持 AgentClient 边界。
