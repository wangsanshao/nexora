# Ink Spike

## 状态

阶段 0 结论已形成。GitHub Actions run `33180866893` 已在 macOS、Linux、Windows × Node 22.13.1/24.20.0 通过。

## 范围

使用 `ink@7.1.1`、`react@19.2.8` 和 `ink-testing-library@4.0.0` 验证：

- ESM、TypeScript 7 和 React JSX 构建；
- 16/32 列宽下 CJK 与英文混排的确定性换行；
- `NO_COLOR=1`、`FORCE_COLOR=0` 和非 TTY 渲染不含 ANSI；
- 自定义 TTY-like output stream 修改 `columns` 并触发 `resize` event；
- 测试 stdin 中第一次 Ctrl+C 产生 interrupt、第二次产生 shutdown 的输入解析语义。

可执行命令：

```text
pnpm spike:ink
```

## 本地结果

Node 22.13.1 和 Node 24.20.0 的 compact/wide frame 完全一致，CJK wrap 稳定；带 `color="green"` 的组件在显式无颜色环境中不输出 ANSI。`ink-testing-library` 的 stdin 对 `\x03` 能稳定生成两阶段状态。

## 结论

Ink 已通过阶段 0 六格 contract，ADR-0019 为 Accepted。当前 spike 证明纯渲染、TTY-like output 的 resize event 和输入解析 contract；它不等价于 OS 真实 SIGWINCH/SIGINT 或 PTY 测试，也不证明 raw mode 恢复、异常退出后的 cursor 状态、高频 delta backpressure 或不同终端模拟器行为。

真实 PTY 能力与 TUI 验收见 [PTY Spike](./pty.md) 与 `test/tui/pty.test.ts`：前者在六格验证 node-pty 的窗口尺寸、live resize、raw 输入、Ctrl+C 130 与 cursor 序列，后者在 macOS/Linux 上用真实终端驱动 `nexora tui`。

正式 TUI 仍须增加 80/120 列、Windows Terminal、真实 SIGINT、resize、审批/diff/stream、慢订阅者和 stdout/stderr 隔离测试。
