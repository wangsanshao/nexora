# PTY Spike

## 状态

阶段 5 遗留项已验证。六格 CI 通过（run `41428372384`），macOS/Linux/Windows 全部 `ctrlC: delivered`、`cursor: restored`、`exitCode: 130`。

## 范围

用 `node-pty@1.1.0` 在真实伪终端里验证终端契约，为 `test/tui/pty.test.ts` 的真实 TUI 验收提供依据：

- `cols/rows` 初始窗口尺寸是否透传到子进程（80×30）；
- 运行中 `resize(120, 30)` 是否让子进程收到 `resize` 事件并重绘 119 列分隔线；
- raw mode 下按键字节是否原样投递（`a` → `KEY:61`）；
- Ctrl+C 字节能否让子进程以 130 退出（POSIX；Windows ConPTY 只观察，不断言）；
- 子进程退出时是否恢复光标（`\u001b[?25h`）。

spike 用极简 `child.ts` 而非 Ink：Ink 的渲染契约已由 `spike:ink` 覆盖，这里只验证 PTY 层。

可执行命令：

```text
pnpm spike:pty
```

## 实现要点

- **`spawn-helper` 执行位**：pnpm 安装的 node-pty 预编译包把 `prebuilds/<platform>-<arch>/spawn-helper` 落成 `0644`，macOS 上会直接报 `posix_spawnp failed`。`scripts/ensure-node-pty-helper.mjs` 在 `postinstall` 与 `spike:pty` 里幂等补 `0755`，Windows 上为 no-op。
- **`CI` 环境变量**：Ink 及同类框架把任何 `CI` 进程视为非交互，spike 在派生 PTY 前把 `CI` 置空，确保走交互路径（GitHub Actions 默认 `CI=true`）。
- **exit signal**：node-pty 对正常退出上报 `signal: 0`，断言接受 `0` 或 `undefined`。

## 本地结果

macOS（Node 22.19.0，node-pty 1.1.0）：

```json
{
  "initial": { "columns": 80, "rows": 30, "isTTY": true, "raw": true },
  "resized": { "columns": 120, "separator": 119 },
  "rawKey": "KEY:61",
  "ctrlC": "delivered",
  "cursor": "restored",
  "exitCode": 130,
  "signal": 0
}
```

## 六格结果

run `41428372384`（commit `74d3356`），六格全部成功，输出一致：

| 平台 / Node | 初始 80×30 | resize → 120 | raw key | Ctrl+C | cursor | exit |
| --- | --- | --- | --- | --- | --- | --- |
| ubuntu / 22.13.1 | ✓ | ✓ | ✓ | delivered | restored | 130 |
| ubuntu / 24.20.0 | ✓ | ✓ | ✓ | delivered | restored | 130 |
| macos / 22.13.1 | ✓ | ✓ | ✓ | delivered | restored | 130 |
| macos / 24.20.0 | ✓ | ✓ | ✓ | delivered | restored | 130 |
| windows / 22.13.1 | ✓ | ✓ | ✓ | delivered | restored | 130 |
| windows / 24.20.0 | ✓ | ✓ | ✓ | delivered | restored | 130 |

Windows ConPTY 也会把 `\x03` 作为输入字节投递（并非只发控制事件），因此 spike 的 ConPTY 分支当前不会触发，保留为兼容路径。

首次 run `41425267474` 发现两个问题并已修复：`spawn-helper` 缺执行位（macOS `posix_spawnp failed`），以及 Windows 子进程退出后 ConPTY master 句柄阻止 Node 事件循环退出（补 `process.exit(0)` 与 60s watchdog）。

## 结论

`node-pty` 能提供验收所需的真实终端能力（窗口尺寸、SIGWINCH resize、raw 输入、退出码、光标序列），因此 TUI 验收测试采用它。Windows 的 PTY 层已被证明可用，但 TUI 本身仍被 ADR-0032 的 state 目录 ACL 缺口阻塞，验收用例在 Windows skip。
