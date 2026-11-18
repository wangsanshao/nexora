import { describe, expect, it } from "vitest";

import { browserCommand, createSystemBrowserLauncher, type BrowserSpawn } from "../../../../src/adapters/mcp/oauth/browser-launcher.js";

const url = "https://auth.example.com/authorize?response_type=code&client_id=c&state=s%26t&resource=https%3A%2F%2Fmcp.example.com%2Fmcp";

describe("browser launcher", () => {
  it("uses the platform opener with the URL as a single array element", () => {
    expect(browserCommand(url, "darwin")).toEqual({ command: "open", args: [url] });
    expect(browserCommand(url, "linux")).toEqual({ command: "xdg-open", args: [url] });
    const windows = browserCommand(url, "win32")!;
    expect(windows.command).toBe("cmd");
    expect(windows.args.slice(0, 5)).toEqual(["/d", "/v:off", "/c", "start", ""]);
    expect(windows.args).toHaveLength(6);
  });

  it("passes quotes and spaces on only after the URL parser percent-encoded them", () => {
    const command = browserCommand("https://a.example/\"; rm -rf /", "linux")!;
    expect(command.args).toEqual(["https://a.example/%22;%20rm%20-rf%20/"]);
  });

  it("escapes cmd operators on Windows so a URL cannot add a command", () => {
    const hostile = "https://auth.example.com/a?x=1&calc.exe|y=(2)<3>^";
    const windows = browserCommand(hostile, "win32")!;
    const argument = windows.args[5]!;
    // Every operator is preceded by the caret escape.
    expect(argument.replace(/\^[&|<>()^]/g, "")).not.toMatch(/[&|<>()^]/);
  });

  it("refuses anything that is not a plain http(s) URL", () => {
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "calc.exe", "", "-a Calculator"]) {
      expect(browserCommand(bad, "linux"), bad).toBeUndefined();
      expect(browserCommand(bad, "darwin"), bad).toBeUndefined();
      expect(browserCommand(bad, "win32"), bad).toBeUndefined();
    }
  });

  it("spawns with an argument array, no shell, no inherited stdio, and detaches", () => {
    const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    let unrefs = 0;
    const spawn: BrowserSpawn = (command, args, options) => {
      calls.push({ command, args, options });
      return { once: () => undefined, unref: () => { unrefs += 1; } };
    };
    createSystemBrowserLauncher({ platform: "linux", spawn })(url);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("xdg-open");
    expect(Array.isArray(calls[0]!.args)).toBe(true);
    expect(calls[0]!.args).toEqual([url]);
    expect(calls[0]!.options).toMatchObject({ stdio: "ignore", detached: true });
    expect(calls[0]!.options).not.toHaveProperty("shell");
    expect(unrefs).toBe(1);
  });

  it("is not fatal when the opener cannot be started, and never starts one for a bad URL", () => {
    let spawned = 0;
    const throwing: BrowserSpawn = () => { spawned += 1; throw new Error("ENOENT"); };
    expect(() => createSystemBrowserLauncher({ platform: "linux", spawn: throwing })(url)).not.toThrow();
    expect(spawned).toBe(1);
    createSystemBrowserLauncher({ platform: "linux", spawn: throwing })("file:///x");
    expect(spawned).toBe(1);
  });

  it("swallows an asynchronous spawn error", () => {
    let onError: (() => void) | undefined;
    const spawn: BrowserSpawn = () => ({ once: (_event, listener) => { onError = listener; }, unref: () => undefined });
    createSystemBrowserLauncher({ platform: "darwin", spawn })(url);
    expect(onError).toBeDefined();
    expect(() => onError!()).not.toThrow();
  });
});
