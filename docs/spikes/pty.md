# PTY Spike

## 状态

阶段 5 遗留项验证中。本地 macOS 已通过；六格 CI 证据待补（本页在首次 CI run 后记录 run id 与各格结论）。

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

待首次 CI run 后填写（macOS/Linux 预期 `ctrlC: delivered`；Windows 若 ConPTY 把 Ctrl+C 变成控制事件，会记录 `conpty-intercepted`，该平台不阻塞 POSIX 验收）。

## 结论

`node-pty` 能提供验收所需的真实终端能力（窗口尺寸、SIGWINCH resize、raw 输入、退出码、光标序列），因此 TUI 验收测试采用它；Windows 上的 TUI 本身仍被 ADR-0032 的 state 目录 ACL 缺口阻塞，PTY 结果只作参考。
