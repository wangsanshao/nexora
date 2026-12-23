import { describe, expect, it } from "vitest";
import { Text, render as renderInk } from "ink";

import { FakeStdin, FakeStdout, completeFrameBytes, renderScreen, stripAnsi } from "./render-harness.js";

const ESC = "\u001B";
const BEL = "\u0007";
const ST = `${ESC}\\`;

/** OSC 8 hyperlink: ESC]8;;URL BEL text ESC]8;; BEL */
const link = (url: string, text: string): string =>
  `${ESC}]8;;${url}${BEL}${text}${ESC}]8;;${BEL}`;

/** Same hyperlink, using ESC backslash (ST) as the terminator. */
const linkSt = (url: string, text: string): string =>
  `${ESC}]8;;${url}${ST}${text}${ESC}]8;;${ST}`;

describe("renderScreen OSC handling", () => {
  it("skips OSC 8 sequences terminated by BEL and shows only the link text", () => {
    const bytes = `see ${link("https://example.com", "example")} now`;
    expect(renderScreen(bytes)).toBe("see example now");
  });

  it("skips OSC 8 sequences terminated by ST (ESC \\)", () => {
    const bytes = `see ${linkSt("https://example.com", "example")} now`;
    expect(renderScreen(bytes)).toBe("see example now");
  });

  it("skips OSC 8 sequences carrying params", () => {
    const bytes = `${ESC}]8;id=abc123;https://example.com${BEL}example${ESC}]8;;${BEL}`;
    expect(renderScreen(bytes)).toBe("example");
  });

  it("handles adjacent links without leaking URLs or control bytes", () => {
    const bytes =
      `${ESC}]8;;https://a.example${BEL}aaa${ESC}]8;;${BEL} ` +
      `${ESC}]8;;https://b.example${BEL}bbb${ESC}]8;;${BEL}`;
    const screen = renderScreen(bytes);
    expect(screen).toBe("aaa bbb");
    expect(screen).not.toContain("https://");
    expect(screen).not.toContain("]8;");
  });

  it("skips non-hyperlink OSC sequences such as window titles", () => {
    const bytes = `${ESC}]0;my title${BEL}hello`;
    expect(renderScreen(bytes)).toBe("hello");
  });

  it("does not leak an unterminated OSC payload", () => {
    expect(renderScreen(`before${ESC}]8;;https://example.com`)).toBe("before");
  });

  it("still applies CSI cursor movement and SGR around OSC 8 links", () => {
    const bytes =
      `${ESC}[2J${ESC}[H` +
      `${ESC}[1m${link("https://example.com", "example")}${ESC}[0m` +
      `${ESC}[K\r\nsecond`;
    expect(renderScreen(bytes)).toBe("example\nsecond");
  });
});

describe("completeFrameBytes", () => {
  it("drops a trailing synchronized frame that has not been terminated yet", () => {
    const first = `${ESC}[?2026hfirst${ESC}[?2026l`;
    const partial = `${ESC}[?2026hstill painting`;
    expect(completeFrameBytes(first + partial)).toBe(first);
    expect(completeFrameBytes(`${ESC}[?2026hfirst`)).toBe("");
  });

  it("keeps a complete synchronized frame and unsynchronized streams unchanged", () => {
    expect(completeFrameBytes(`${ESC}[?2026hready${ESC}[?2026l`)).toBe(`${ESC}[?2026hready${ESC}[?2026l`);
    expect(completeFrameBytes("plain text")).toBe("plain text");
  });
});

describe("renderScreen CSI behavior", () => {
  it("keeps cursor movement, erase, and newline behavior unchanged", () => {
    expect(renderScreen("one\ntwo")).toBe("one\ntwo");
    expect(renderScreen(`abcd${ESC}[2DXY`)).toBe("abXY");
    expect(renderScreen(`abcdef${ESC}[3D${ESC}[K`)).toBe("abc");
    expect(renderScreen(`abcdef${ESC}[H${ESC}[2C!`)).toBe("ab!def");
  });

  it("keeps SGR and mode sequences out of the visible grid", () => {
    const bytes = `${ESC}[31mred${ESC}[0m ${ESC}[?25l${ESC}[?25h`;
    expect(renderScreen(bytes)).toBe("red");
  });
});

describe("stripAnsi OSC handling", () => {
  it("removes OSC 8 sequences and keeps the visible link text", () => {
    expect(stripAnsi(`a ${link("https://example.com", "example")} b`)).toBe("a example b");
    expect(stripAnsi(`a ${linkSt("https://example.com", "example")} b`)).toBe("a example b");
  });

  it("removes non-hyperlink OSC sequences", () => {
    expect(stripAnsi(`${ESC}]0;title${BEL}ok`)).toBe("ok");
  });

  it("keeps stripping CSI sequences as before", () => {
    expect(stripAnsi(`${ESC}[31mred${ESC}[0m ${ESC}[2J`)).toBe("red ");
  });
});

describe("renderScreen on real Ink output with OSC 8", () => {
  it("reconstructs the visible text without leaking the hyperlink payload", async () => {
    const stdout = new FakeStdout(80);
    const stdin = new FakeStdin();
    const stderr = new FakeStdout(80);
    const instance = renderInk(
      <Text>{`see ${link("https://example.com", "example")} and ${link("https://a.example", "another")} now`}</Text>,
      {
        exitOnCtrlC: false,
        interactive: true,
        patchConsole: false,
        incrementalRendering: true,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
      },
    );

    try {
      await instance.waitUntilRenderFlush();
      await new Promise((resolve) => setTimeout(resolve, 60));
      const raw = stdout.frames.join("");

      expect(raw).toContain("https://example.com");
      expect(raw).toContain(`${ESC}]8;;`);
      expect(stripAnsi(raw).trimEnd()).toBe("see example and another now");
      expect(renderScreen(raw).trimEnd()).toBe("see example and another now");
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
      instance.cleanup();
    }
  });
});
