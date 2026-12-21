import { describe, expect, it } from "vitest";

import {
  createUrlOpener,
  type UrlCommandRunner,
  type UrlOpenResult,
} from "../../../src/adapters/terminal/url-opener.js";

interface Call {
  readonly program: string;
  readonly args: readonly string[];
}

function fakeRunner(script: (call: Call) => Promise<UrlOpenResult>): {
  readonly run: UrlCommandRunner;
  readonly calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    run: async (program, args) => {
      calls.push({ program, args });
      return script({ program, args });
    },
  };
}

const missing = (): never => {
  throw Object.assign(new Error("command not found"), { code: "ENOENT" });
};

const ok = async (): Promise<UrlOpenResult> => ({ exitCode: 0 });

describe("url opener", () => {
  it("opens http URLs via `open` on macOS", async () => {
    const { run, calls } = fakeRunner(ok);
    const open = createUrlOpener({ platform: "darwin", run });

    await expect(open("http://example.com")).resolves.toEqual({ status: "ok" });
    expect(calls).toEqual([{ program: "open", args: ["http://example.com"] }]);
  });

  it("opens https URLs via xdg-open on Linux", async () => {
    const { run, calls } = fakeRunner(ok);
    const open = createUrlOpener({ platform: "linux", run });

    await expect(open("https://example.com")).resolves.toEqual({ status: "ok" });
    expect(calls).toEqual([{ program: "xdg-open", args: ["https://example.com"] }]);
  });

  it("opens URLs via `cmd /c start` on Windows with an empty title", async () => {
    const { run, calls } = fakeRunner(ok);
    const open = createUrlOpener({ platform: "win32", run });

    await expect(open("https://example.com")).resolves.toEqual({ status: "ok" });
    expect(calls).toEqual([{ program: "cmd", args: ["/c", "start", "", "https://example.com"] }]);
  });

  it("rejects file:// without running a command", async () => {
    const { run, calls } = fakeRunner(ok);
    const open = createUrlOpener({ platform: "darwin", run });

    await expect(open("file:///etc/passwd")).resolves.toEqual({ status: "invalid_scheme" });
    expect(calls).toEqual([]);
  });

  it("rejects javascript: without running a command", async () => {
    const { run, calls } = fakeRunner(ok);
    const open = createUrlOpener({ platform: "darwin", run });

    await expect(open("javascript:alert(1)")).resolves.toEqual({ status: "invalid_scheme" });
    expect(calls).toEqual([]);
  });

  it("rejects other schemes such as data: and mailto:", async () => {
    const { run } = fakeRunner(ok);
    const open = createUrlOpener({ platform: "darwin", run });

    await expect(open("data:text/html,<b>x</b>")).resolves.toEqual({ status: "invalid_scheme" });
    await expect(open("mailto:a@example.com")).resolves.toEqual({ status: "invalid_scheme" });
  });

  it("rejects scheme-less and unparsable URLs", async () => {
    const { run } = fakeRunner(ok);
    const open = createUrlOpener({ platform: "darwin", run });

    await expect(open("example.com")).resolves.toEqual({ status: "invalid_scheme" });
    await expect(open("https://")).resolves.toEqual({ status: "invalid_scheme" });
    await expect(open("")).resolves.toEqual({ status: "invalid_scheme" });
  });

  it("reports no_command when the system command is missing", async () => {
    const { run } = fakeRunner(() => missing());
    const open = createUrlOpener({ platform: "linux", run });

    await expect(open("https://example.com")).resolves.toEqual({ status: "no_command", program: "xdg-open" });
  });

  it("reports failed for any other command error", async () => {
    const { run } = fakeRunner(async () => {
      throw Object.assign(new Error("boom"), { code: "url_open_failed" });
    });
    const open = createUrlOpener({ platform: "darwin", run });

    await expect(open("https://example.com")).resolves.toEqual({ status: "failed" });
  });

  it("reports failed on a non-zero exit", async () => {
    const { run } = fakeRunner(async () => ({ exitCode: 1 }));
    const open = createUrlOpener({ platform: "darwin", run });

    await expect(open("https://example.com")).resolves.toEqual({ status: "failed" });
  });

  it("reports unsupported_platform for an unknown platform", async () => {
    const { run, calls } = fakeRunner(ok);
    const open = createUrlOpener({ platform: "freebsd", run });

    await expect(open("https://example.com")).resolves.toEqual({ status: "unsupported_platform", platform: "freebsd" });
    expect(calls).toEqual([]);
  });
});
