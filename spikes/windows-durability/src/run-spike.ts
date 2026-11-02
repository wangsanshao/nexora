import { spawn, spawnSync } from "node:child_process";
import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/**
 * Measures the zero-dependency options for Windows directory durability:
 *
 * 1. Node itself (expected to fail: no directory handle on Windows).
 * 2. One-shot PowerShell P/Invoke: CreateFileW(FILE_FLAG_BACKUP_SEMANTICS) +
 *    FlushFileBuffers, including Add-Type compilation cost.
 * 3. A resident PowerShell helper: same P/Invoke loaded once, flush per line of
 *    stdin, which is the shape a runtime would use on the hot path.
 * 4. MoveFileExW with MOVEFILE_WRITE_THROUGH for rename durability.
 *
 * The spike records failures as data instead of throwing, so the six-cell run
 * always produces a report; the evaluation doc interprets it.
 */
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));

const nativeSource = String.raw`
using System;
using System.Runtime.InteropServices;

public static class NexoraVolume {
    const uint GENERIC_READ = 0x80000000;
    const uint GENERIC_WRITE = 0x40000000;
    const uint FILE_WRITE_ATTRIBUTES = 0x100;
    const uint SYNCHRONIZE = 0x00100000;
    const uint FILE_SHARE_ALL = 0x7;
    const uint OPEN_EXISTING = 3;
    const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
    const uint MOVEFILE_REPLACE_EXISTING = 0x1;
    const uint MOVEFILE_WRITE_THROUGH = 0x8;

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool FlushFileBuffers(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool MoveFileExW(string existing, string target, uint flags);

    // Reports each access mask as "mask:open:<code>" or "mask:flush:<code>".
    public static string ProbeDirectory(string directory) {
        uint[] masks = { GENERIC_READ, GENERIC_READ | GENERIC_WRITE, SYNCHRONIZE | FILE_WRITE_ATTRIBUTES };
        string[] results = new string[masks.Length];
        for (int index = 0; index < masks.Length; index++) {
            uint mask = masks[index];
            IntPtr handle = CreateFileW(directory, mask, FILE_SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
            if (handle == new IntPtr(-1)) {
                results[index] = mask + ":open:" + Marshal.GetLastWin32Error();
                continue;
            }
            try {
                int flushCode = FlushFileBuffers(handle) ? 0 : Marshal.GetLastWin32Error();
                results[index] = mask + ":flush:" + flushCode;
            } finally {
                CloseHandle(handle);
            }
        }
        return string.Join(",", results);
    }

    public static int MoveWriteThrough(string from, string to) {
        return MoveFileExW(from, to, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) ? 0 : Marshal.GetLastWin32Error();
    }
}
`;

const oneShotScript = `param([string]$Directory, [string]$From, [string]$To)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${nativeSource}
'@
$flushWatch = [System.Diagnostics.Stopwatch]::StartNew()
$flushResult = [NexoraVolume]::ProbeDirectory($Directory)
$flushWatch.Stop()
'FLUSH:' + $flushResult + ':' + $flushWatch.ElapsedMilliseconds
if ($From.Length -gt 0) {
  $moveWatch = [System.Diagnostics.Stopwatch]::StartNew()
  $moveCode = [NexoraVolume]::MoveWriteThrough($From, $To)
  $moveWatch.Stop()
  'MOVE:' + $moveCode + ':' + $moveWatch.ElapsedMilliseconds
}
`;

const residentScript = `param([string]$Directory)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${nativeSource}
'@
[Console]::Out.WriteLine('READY')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -eq 'EXIT') { break }
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  $result = [NexoraVolume]::ProbeDirectory($line)
  $watch.Stop()
  [Console]::Out.WriteLine('FLUSH:' + $result + ':' + $watch.ElapsedMilliseconds)
}
`;

const powershellArgs = (scriptPath: string, args: readonly string[]): string[] => [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-File",
  scriptPath,
  ...args,
];

const result: Record<string, unknown> = {
  platform: process.platform,
  node: process.version,
};

if (process.platform !== "win32") {
  console.log(JSON.stringify({ ...result, skipped: "not-win32" }, null, 2));
  process.exit(0);
}

const root = mkdtempSync(path.join(tmpdir(), "nexora-win-durability-"));
const directory = path.join(root, "state");
const oneShotPath = path.join(scriptDirectory, "one-shot.ps1");
const residentPath = path.join(scriptDirectory, "resident.ps1");
writeFileSync(oneShotPath, oneShotScript);
writeFileSync(residentPath, residentScript);
mkdirSync(directory, { recursive: true });

const watchdog = setTimeout(() => {
  console.error("Windows durability spike timed out");
  process.exit(1);
}, 120_000);
watchdog.unref();

try {
  // 1. Node's own directory handle attempt.
  try {
    const handle = openSync(directory, "r");
    try {
      fsyncSync(handle);
      result["nodeDirectorySync"] = { supported: true };
    } finally {
      closeSync(handle);
    }
  } catch (error) {
    result["nodeDirectorySync"] = {
      supported: false,
      code: (error as { code?: string }).code ?? null,
    };
  }

  // 2. One-shot PowerShell P/Invoke.
  const fromPath = path.join(directory, "from.tmp");
  const toPath = path.join(directory, "to.done");
  writeFileSync(fromPath, "probe\n");
  const oneShotStarted = Date.now();
  const oneShot = spawnSync("powershell.exe", powershellArgs(oneShotPath, [directory, fromPath, toPath]), {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
  });
  const oneShotLines = (oneShot.stdout ?? "").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const flushLine = oneShotLines.find((line) => line.startsWith("FLUSH:"));
  const moveLine = oneShotLines.find((line) => line.startsWith("MOVE:"));
  result["oneShot"] = {
    totalMs: Date.now() - oneShotStarted,
    status: oneShot.status,
    stderr: oneShot.stderr.trim().slice(0, 200),
    flush: parseProbe(flushLine),
    move: parseProbe(moveLine),
  };

  // 3. Resident helper round-trips.
  const resident = await measureResident(residentPath, directory, 20);
  result["resident"] = resident;

  // 4. Node rename for comparison (no write-through flag).
  try {
    renameSync(toPath, path.join(directory, "node-renamed.done"));
    result["nodeRename"] = { ok: true };
  } catch (error) {
    result["nodeRename"] = { ok: false, message: (error as Error).message };
  }

  console.log(JSON.stringify(result, null, 2));
} finally {
  clearTimeout(watchdog);
  rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
}

function parseProbe(line: string | undefined): { detail: string; ms: number } | null {
  if (!line) return null;
  const marker = line.indexOf(":");
  const lastMarker = line.lastIndexOf(":");
  if (marker < 0 || lastMarker <= marker) return null;
  return { detail: line.slice(marker + 1, lastMarker), ms: Number(line.slice(lastMarker + 1)) };
}

async function measureResident(
  scriptPath: string,
  directory: string,
  iterations: number,
): Promise<Record<string, unknown>> {
  const child = spawn("powershell.exe", powershellArgs(scriptPath, [directory]), {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout });
  const queue: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  lines.on("line", (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line.trim());
    else queue.push(line.trim());
  });
  const nextLine = (): Promise<string> =>
    new Promise((resolve) => {
      const queued = queue.shift();
      if (queued !== undefined) resolve(queued);
      else waiters.push(resolve);
    });

  const ready = await nextLine();
  if (ready !== "READY") {
    child.kill();
    return { ready, error: "helper did not become ready" };
  }

  const roundTrips: number[] = [];
  let lastDetail = "";
  for (let index = 0; index < iterations; index += 1) {
    const started = Date.now();
    child.stdin.write(`${directory}\n`);
    const line = await nextLine();
    roundTrips.push(Date.now() - started);
    const parsed = parseProbe(line);
    if (parsed) lastDetail = parsed.detail;
  }
  child.stdin.write("EXIT\n");
  child.stdin.end();
  const exited = await new Promise<number | null>((resolve) => {
    child.on("exit", (code) => resolve(code));
    setTimeout(() => resolve(null), 10_000);
  });

  roundTrips.sort((left, right) => left - right);
  const average = roundTrips.reduce((sum, value) => sum + value, 0) / Math.max(1, roundTrips.length);
  return {
    ready,
    flushDetail: lastDetail,
    iterations,
    averageMs: Number(average.toFixed(2)),
    medianMs: roundTrips[Math.floor(roundTrips.length / 2)] ?? null,
    maxMs: roundTrips.at(-1) ?? null,
    exitCode: exited,
  };
}
