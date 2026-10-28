import { describe, expect, it } from "vitest";

import { terminateProcessTree } from "../../../src/adapters/process/process-tree-terminator.js";

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe("terminateProcessTree", () => {
  it("bounds Windows taskkill even when the hook never settles", async () => {
    const result = await terminateProcessTree({ rootPid: 123, reason: "timeout", platform: "win32", taskkillTimeoutMs: 10 }, {
      runTaskkill: () => new Promise(() => {}),
    });
    expect(result).toMatchObject({ confirmed: false, probe: "taskkill_best_effort", error: { code: "taskkill_timeout" } });
  });

  it("does not turn a nonzero taskkill exit into success", async () => {
    const result = await terminateProcessTree({ rootPid: 123, reason: "cancelled", platform: "win32" }, {
      runTaskkill: async () => ({ exitCode: 1 }),
    });
    expect(result).toMatchObject({ confirmed: false, probe: "taskkill_best_effort", error: { code: "taskkill_failed" } });
  });
  it("confirms POSIX process group termination when SIGTERM removes the group", async () => {
    const signals: string[] = [];
    const result = await terminateProcessTree({ rootPid: 123, reason: "cancelled", platform: "linux", graceMs: 0 }, {
      wait: async () => undefined,
      kill(pid, signal) {
        signals.push(`${pid}:${String(signal)}`);
        if (signal === 0) throw errno("ESRCH");
        return true;
      },
    });

    expect(result).toEqual({
      method: "posix_process_group",
      reason: "cancelled",
      rootPid: 123,
      confirmed: true,
      probe: "process_group_gone",
    });
    expect(signals).toEqual(["-123:SIGTERM", "-123:0"]);
  });

  it("escalates POSIX process group termination to SIGKILL", async () => {
    let probes = 0;
    const signals: string[] = [];
    const result = await terminateProcessTree({ rootPid: 123, reason: "timeout", platform: "darwin", graceMs: 0 }, {
      wait: async () => undefined,
      kill(pid, signal) {
        signals.push(`${pid}:${String(signal)}`);
        if (signal === 0) {
          probes += 1;
          if (probes === 2) throw errno("ESRCH");
        }
        return true;
      },
    });

    expect(result).toMatchObject({ confirmed: true, probe: "process_group_gone", reason: "timeout" });
    expect(signals).toEqual(["-123:SIGTERM", "-123:0", "-123:SIGKILL", "-123:0"]);
  });

  it("reports POSIX process group still alive after SIGKILL", async () => {
    const result = await terminateProcessTree({ rootPid: 123, reason: "cancelled", platform: "linux", graceMs: 0 }, {
      wait: async () => undefined,
      kill() { return true; },
    });

    expect(result).toMatchObject({ confirmed: false, probe: "process_group_still_alive" });
  });

  it("reports POSIX probe failures", async () => {
    const result = await terminateProcessTree({ rootPid: 123, reason: "cancelled", platform: "linux", graceMs: 0 }, {
      wait: async () => undefined,
      kill(_pid, signal) {
        if (signal === 0) throw errno("EINVAL");
        return true;
      },
    });

    expect(result).toMatchObject({ confirmed: false, probe: "probe_failed" });
  });

  it("uses Windows taskkill as best effort without confirmed termination", async () => {
    const calls: number[] = [];
    const result = await terminateProcessTree({ rootPid: 123, reason: "timeout", platform: "win32" }, {
      async runTaskkill(pid) {
        calls.push(pid);
        return { exitCode: 0 };
      },
    });

    expect(calls).toEqual([123]);
    expect(result).toEqual({
      method: "windows_taskkill",
      reason: "timeout",
      rootPid: 123,
      confirmed: false,
      probe: "taskkill_best_effort",
    });
  });
});
