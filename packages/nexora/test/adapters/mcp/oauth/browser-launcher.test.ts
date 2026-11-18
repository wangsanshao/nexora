import { describe, expect, it } from "vitest";

import { browserCommand, createSystemBrowserLauncher, type BrowserSpawn } from "../../../../src/adapters/mcp/oauth/browser-launcher.js";

const url = "https://auth.example.com/authorize?response_type=code&client_id=c&state=s%26t&resource=https%3A%2F%2Fmcp.example.com%2Fmcp";

describe("browser launcher", () => {
  it("uses the platform opener with the URL as a single array element", () => {
    expect(browserCommand(url, "darwin")).toEqual({ command: "open", args: [url] });
    expect(browserCommand(url, "linux")).toEqual({ command: "xdg-open", args: [url] });
    const windows = browserCommand(url, "win32")!;
    expect(windows).toEqual({ command: "rundll32", args: ["url.dll,FileProtocolHandler", url] });
  });
  it("passes quotes and spaces on only after the URL parser percent-encoded them", () => {
    const command = browserCommand("https://a.example/\"; rm -rf /", "linux")!;
    expect(command.args).toEqual(["https://a.example/%22;%20rm%20-rf%20/"]);
  });

  it("never routes a Windows URL through a command interpreter, so %VAR% and operators stay literal", () => {
    const hostile = "https://auth.example.com/a?x=%USERPROFILE%&y=%PATH%&calc.exe|z=(2)<3>^!HOME!";
    const windows = browserCommand(hostile, "win32")!;
    const parsedHref = new URL(hostile).href;
    expect(windows.command).toBe("rundll32");
    expect(windows.command).not.toMatch(/^(cmd|powershell|pwsh)(\.exe)?$/i);
    expect(windows.args).toEqual(["url.dll,FileProtocolHandler", parsedHref]);
    // The percent signs reach the opener byte for byte; nothing rewrote or "escaped" them.
    expect(windows.args[1]).toContain("%USERPROFILE%");
    expect(windows.args[1]).toContain("%PATH%");
    // No interpreter switch or shell metacharacter rewriting was added to the URL element.
    expect(windows.args).not.toContain("/c");
    expect(windows.args[1]).not.toContain("^%");
  });

  it("spawns the Windows opener directly with the URL as the last single argument", () => {
    const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    const spawn: BrowserSpawn = (command, args, options) => {
      calls.push({ command, args, options });
      return { once: () => undefined, unref: () => undefined };
    };
    createSystemBrowserLauncher({ platform: "win32", spawn })("https://auth.example.com/a?x=%PATH%&y=1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("rundll32");
    expect(calls[0]!.args).toEqual(["url.dll,FileProtocolHandler", "https://auth.example.com/a?x=%PATH%&y=1"]);
    expect(calls[0]!.options).not.toHaveProperty("shell");
  });

  it("refuses whitespace, control characters and quotes on every platform", () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      for (const bad of ["https://a.example/ b", "https://a.example/\u0001", "https://a.example/\n", "https://a.example/\t"]) {
        // The URL parser encodes these, so what reaches the opener never contains them.
        const command = browserCommand(bad, platform);
        const href = command?.args.at(-1) ?? "";
        expect(href, `${platform} ${JSON.stringify(bad)}`).not.toMatch(/[\s\x00-\x1f\x7f"]/);
      }
    }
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
