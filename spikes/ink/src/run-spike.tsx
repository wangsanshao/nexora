import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { setImmediate as waitForImmediate } from "node:timers/promises";

import React, { useState } from "react";

process.env.FORCE_COLOR = "0";
process.env.NO_COLOR = "1";

const { Box, Text, useInput, render: renderInk } = await import("ink");
const { render } = await import("ink-testing-library");

interface LayoutProps {
  width: number;
}

function Layout({ width }: LayoutProps) {
  return (
    <Box flexDirection="column" width={width}>
      <Text wrap="wrap">分析中：你好世界 TypeScript workspace</Text>
      <Text color="green">Execution backend: host</Text>
      <Text>OS isolation: unavailable</Text>
    </Box>
  );
}

function TerminalLayout() {
  return (
    <Box flexDirection="column">
      <Text wrap="wrap">分析中：你好世界 TypeScript workspace</Text>
      <Text color="green">Execution backend: host</Text>
      <Text>OS isolation: unavailable</Text>
    </Box>
  );
}

function InterruptProbe() {
  const [interrupts, setInterrupts] = useState(0);

  useInput((input, key) => {
    if (input === "c" && key.ctrl) {
      setInterrupts((count) => count + 1);
    }
  });

  return <Text>{interrupts === 0 ? "Running" : interrupts === 1 ? "Interrupt requested" : "Shutdown requested"}</Text>;
}

const layout = render(<Layout width={16} />);
const compactFrame = layout.lastFrame();
assert(compactFrame, "Compact frame was not rendered");
assert.equal(
  compactFrame,
  "分析中：你好世界\n TypeScript\nworkspace\nExecution\nbackend: host\nOS isolation:\nunavailable",
);
assert(!compactFrame.includes("\u001B["), "NO_COLOR/non-TTY frame contains ANSI color");

layout.rerender(<Layout width={32} />);
const wideFrame = layout.lastFrame();
assert.equal(
  wideFrame,
  "分析中：你好世界 TypeScript\nworkspace\nExecution backend: host\nOS isolation: unavailable",
);
layout.unmount();

const interrupt = render(<InterruptProbe />);
assert.equal(interrupt.lastFrame(), "Running");
interrupt.stdin.write("\u0003");
await waitForImmediate();
assert.equal(interrupt.lastFrame(), "Interrupt requested");
interrupt.stdin.write("\u0003");
await waitForImmediate();
assert.equal(interrupt.lastFrame(), "Shutdown requested");
interrupt.unmount();

const terminalInput = new PassThrough() as unknown as NodeJS.ReadStream;
const terminalOutput = new PassThrough() as unknown as NodeJS.WriteStream;
const terminalError = new PassThrough() as unknown as NodeJS.WriteStream;
Object.assign(terminalInput, {
  isTTY: true,
  isRaw: false,
  setRawMode(enabled: boolean) {
    Object.assign(this, { isRaw: enabled });
    return this;
  },
});
Object.assign(terminalOutput, { columns: 16, rows: 24, isTTY: true });
Object.assign(terminalError, { columns: 16, rows: 24, isTTY: true });
let terminalFrames = "";
terminalOutput.on("data", (chunk) => {
  terminalFrames += chunk.toString();
});

const terminal = renderInk(<TerminalLayout />, {
  debug: true,
  exitOnCtrlC: false,
  interactive: true,
  patchConsole: false,
  stderr: terminalError,
  stdin: terminalInput,
  stdout: terminalOutput,
});
await terminal.waitUntilRenderFlush();
const beforeResize = terminalFrames;
Object.assign(terminalOutput, { columns: 32 });
terminalOutput.emit("resize");
await waitForOutputGrowth(() => terminalFrames.length, beforeResize.length);
await terminal.waitUntilRenderFlush();
const resizedOutput = stripAnsi(terminalFrames.slice(beforeResize.length));
assert(
  resizedOutput.includes("分析中：你好世界 TypeScript\nworkspace\nExecution backend: host\nOS isolation: unavailable"),
  "Resize event did not render the expected 32-column frame",
);
terminal.unmount();
await terminal.waitUntilExit();
terminal.cleanup();

async function waitForOutputGrowth(readLength: () => number, previousLength: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (readLength() <= previousLength && Date.now() < deadline) {
    await waitForImmediate();
  }
  assert(readLength() > previousLength, "Resize event did not produce output before timeout");
}

function stripAnsi(value: string): string {
  return value.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "");
}

console.log(JSON.stringify({
  node: process.version,
  platform: process.platform,
  compactFrame,
  wideFrame,
  ctrlC: ["Running", "Interrupt requested", "Shutdown requested"],
}, null, 2));
