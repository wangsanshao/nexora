import { useEffect, useState } from "react";
import { Box, Text, render, useApp, useInput } from "ink";

import { formatUpdatedAt } from "./catalog.js";
import type { TuiEntry } from "./transcript.js";
import type { TuiSessionView } from "./session.js";

/** Structural port so render tests do not need a real AgentClient. */
export interface TuiSessionPort {
  view(): TuiSessionView;
  submit(text: string): Promise<void> | void;
  interrupt(): Promise<void> | void;
  approve(): void;
  deny(): void;
  openPicker(): Promise<void> | void;
  movePicker(delta: number): boolean | void;
  closePicker(): void;
  confirmPicker(): Promise<boolean> | Promise<void> | void;
  close(): Promise<void> | void;
  onChange(listener: () => void): () => void;
}

export interface TuiAppProps {
  readonly session: TuiSessionPort;
  readonly onExit: (code: number) => void;
}

const entryPrefixes: Readonly<Record<TuiEntry["kind"], string>> = {
  user: "> ",
  agent: "  ",
  reasoning: "~ ",
  tool_call: "$ ",
  tool_output: "= ",
};

export function TuiApp({ session, onExit }: TuiAppProps) {
  const { exit } = useApp();
  const [view, setView] = useState<TuiSessionView>(() => session.view());
  const [composer, setComposer] = useState("");
  const picker = view.picker;

  useEffect(() => session.onChange(() => setView(session.view())), [session]);

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      if (view.running) {
        void session.interrupt();
      } else {
        onExit(130);
        exit();
      }
      return;
    }
    if (picker) {
      if (input === "j" || key.downArrow) session.movePicker(1);
      else if (input === "k" || key.upArrow) session.movePicker(-1);
      else if (key.return || input.includes("\r")) void session.confirmPicker();
      else if (key.escape) session.closePicker();
      return;
    }
    if (view.approval) {
      if (input === "y" || input === "Y") session.approve();
      else if (input === "n" || input === "N" || key.escape) session.deny();
      return;
    }
    if (key.ctrl && (input === "r" || input === "R" || input === "\u0012")) {
      void session.openPicker();
      return;
    }
    if (key.return || input.includes("\r") || input.includes("\n")) {
      // A paste can arrive as one chunk that ends with a newline.
      const head = input.split(/[\r\n]/, 1)[0] ?? "";
      const text = `${composer}${head}`.trim();
      if (text.length === 0 || view.running) return;
      setComposer("");
      void session.submit(text);
      return;
    }
    if (key.backspace) {
      setComposer((value) => value.slice(0, -1));
      return;
    }
    if (key.ctrl || key.meta || key.escape || key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) {
      return;
    }
    if (input.length > 0) {
      setComposer((value) => value + input);
    }
  });

  return (
    <Box flexDirection="column">
      <Text>{`nexora · ${view.threadId}`}</Text>
      <Text>{"-".repeat(40)}</Text>
      {view.entries.map((entry) => (
        <Box key={entry.id} flexDirection="column">
          <Text>
            {`${entryPrefixes[entry.kind]}${entry.kind === "tool_call" || entry.kind === "tool_output" ? `${entry.title} ${entry.text}` : entry.text}`}
          </Text>
          {(entry.details ?? []).map((line, index) => (
            <Text key={`${entry.id}-detail-${index}`}>{`    ${line}`}</Text>
          ))}
        </Box>
      ))}
      {view.notice === null ? null : <Text>{`! ${view.notice}`}</Text>}
      <Text>{"-".repeat(40)}</Text>
      {view.approval === null ? null : (
        <Box flexDirection="column">
          <Text>{`! ${view.approval.title}`}</Text>
          {view.approval.target === null ? null : <Text>{`  target: ${view.approval.target}`}</Text>}
          <Text>{"  y approve · n deny · Esc deny"}</Text>
        </Box>
      )}
      {picker === null ? null : (
        <Box flexDirection="column">
          <Text>{`resume · ${picker.items.length} thread(s)`}</Text>
          {picker.items.map((item, index) => (
            <Text key={item.threadId}>
              {`${index === picker.index ? ">" : " "} ${item.threadId} · ${item.lifecycle} · ${formatUpdatedAt(item.updatedAtMs)}`}
            </Text>
          ))}
          <Text>{"Enter resume · Esc cancel · j/k move"}</Text>
        </Box>
      )}
      <Text>
        {picker !== null
          ? "resume picker · Enter selects"
          : view.approval !== null
            ? "approval pending · y/n"
            : view.running
              ? "running · Ctrl+C interrupts"
              : "ready · Enter sends · Ctrl+R resume"}
      </Text>
      <Text>{`${"> "}${composer}`}</Text>
      <Text>{`status: ${view.status} · projection: ${view.projection ? "on" : "off"} · durability: ${view.durabilityVerified ? "verified" : "unverified"}`}</Text>
      <Text>Execution backend: host (readonly)</Text>
      <Text>OS isolation: unavailable - this is not an OS sandbox</Text>
    </Box>
  );
}

export interface RenderTuiOptions {
  readonly session: TuiSessionPort;
  readonly stdin?: NodeJS.ReadStream;
  readonly stdout?: NodeJS.WriteStream;
  readonly stderr?: NodeJS.WriteStream;
}

export async function renderTui(options: RenderTuiOptions): Promise<number> {
  const result = { code: 0 };
  const instance = render(<TuiApp session={options.session} onExit={(code) => (result.code = code)} />, {
    exitOnCtrlC: false,
    ...(options.stdin ? { stdin: options.stdin } : {}),
    ...(options.stdout ? { stdout: options.stdout } : {}),
    ...(options.stderr ? { stderr: options.stderr } : {}),
  });
  await instance.waitUntilExit();
  return result.code;
}
