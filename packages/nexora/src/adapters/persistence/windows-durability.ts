import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Directory durability primitives for Windows, without npm dependencies.
 *
 * Node cannot open a directory handle, so the only user-mode route is
 * `CreateFileW(..., FILE_FLAG_BACKUP_SEMANTICS) + FlushFileBuffers` through
 * P/Invoke. Windows PowerShell ships `Add-Type`, which compiles the C# below to
 * an assembly once; later calls only load it, so the per-call cost is close to a
 * process spawn instead of a compile.
 *
 * Measurements (docs/spikes/windows-durability.md): `GENERIC_READ` alone is
 * rejected with ERROR_ACCESS_DENIED, `GENERIC_READ | GENERIC_WRITE` succeeds;
 * `MoveFileExW` with MOVEFILE_WRITE_THROUGH flushes a rename.
 */
export interface WindowsDurabilityCommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface WindowsDurabilityOptions {
  readonly run?: (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => WindowsDurabilityCommandResult;
  readonly platform?: NodeJS.Platform;
  readonly cacheDirectory?: string;
}

const assemblyName = "NexoraVolume";
const assemblyFileName = `${assemblyName}.dll`;
const maxDiagnosticChars = 200;

const nativeSource = String.raw`
using System;
using System.Runtime.InteropServices;

public static class NexoraVolume {
    const uint GENERIC_READ = 0x80000000;
    const uint GENERIC_WRITE = 0x40000000;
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

    public static int FlushDirectory(string directory) {
        IntPtr handle = CreateFileW(directory, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
        if (handle == new IntPtr(-1)) {
            return Marshal.GetLastWin32Error();
        }
        try {
            return FlushFileBuffers(handle) ? 0 : Marshal.GetLastWin32Error();
        } finally {
            CloseHandle(handle);
        }
    }

    public static int RenameWriteThrough(string from, string to) {
        return MoveFileExW(from, to, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) ? 0 : Marshal.GetLastWin32Error();
    }
}
`;

export interface WindowsDurability {
  flushDirectory(directoryPath: string): void;
  renameWriteThrough(from: string, to: string): void;
}

export function createWindowsDurability(options: WindowsDurabilityOptions = {}): WindowsDurability {
  const run = options.run ?? defaultRun;
  const platform = options.platform ?? process.platform;
  const cacheDirectory = options.cacheDirectory ?? path.join(tmpdir(), "nexora-durability-v1");
  const assemblyPath = path.join(cacheDirectory, assemblyFileName);
  let prepared = false;

  const ensureAssembly = (): string => {
    if (prepared) return assemblyPath;
    if (platform !== "win32") {
      throw new Error("Windows directory durability is only available on Windows");
    }
    mkdirSync(cacheDirectory, { recursive: true });
    if (!existsSync(assemblyPath)) {
      const tempAssembly = path.join(cacheDirectory, `${assemblyFileName}.${process.pid}.tmp`);
      rmSync(tempAssembly, { force: true });
      const compile = run(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          "$ErrorActionPreference='Stop'; Add-Type -TypeDefinition $env:NEXORA_DURABILITY_SOURCE -OutputAssembly $env:NEXORA_DURABILITY_ASSEMBLY",
        ],
        {
          ...process.env,
          NEXORA_DURABILITY_SOURCE: nativeSource,
          NEXORA_DURABILITY_ASSEMBLY: tempAssembly,
        },
      );
      if (compile.status !== 0 || !existsSync(tempAssembly)) {
        rmSync(tempAssembly, { force: true });
        throw new Error(`Windows durability helper compilation failed: ${diagnostic(compile)}`);
      }
      try {
        renameSync(tempAssembly, assemblyPath);
      } catch (error) {
        // Another process may have published the assembly first.
        rmSync(tempAssembly, { force: true });
        if (!existsSync(assemblyPath)) throw error;
      }
    }
    prepared = true;
    return assemblyPath;
  };

  const invoke = (method: string, args: readonly string[]): void => {
    const assembly = ensureAssembly();
    const result = run(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `[Reflection.Assembly]::LoadFrom($env:NEXORA_DURABILITY_ASSEMBLY) | Out-Null; exit ([NexoraVolume]::${method}(${args.map((_, index) => `$env:NEXORA_DURABILITY_ARG_${index}`).join(", ")}))`,
      ],
      {
        ...process.env,
        NEXORA_DURABILITY_ASSEMBLY: assembly,
        ...Object.fromEntries(args.map((value, index) => [`NEXORA_DURABILITY_ARG_${index}`, value])),
      },
    );
    if (result.status !== 0) {
      const code = typeof result.status === "number" ? result.status : "unknown";
      throw new Error(`Windows durability helper ${method} failed with code ${code}: ${diagnostic(result)}`);
    }
  };

  return {
    flushDirectory(directoryPath: string): void {
      invoke("FlushDirectory", [directoryPath]);
    },
    renameWriteThrough(from: string, to: string): void {
      invoke("RenameWriteThrough", [from, to]);
    },
  };
}

function defaultRun(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): WindowsDurabilityCommandResult {
  const result = spawnSync(command, [...args], {
    encoding: "utf8",
    env,
    shell: false,
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? (result.error ? result.error.message : ""),
  };
}

function diagnostic(result: WindowsDurabilityCommandResult): string {
  const text = `${result.stderr}`.trim() || `${result.stdout}`.trim() || `exit ${result.status ?? "unknown"}`;
  return text.length > maxDiagnosticChars ? `${text.slice(0, maxDiagnosticChars)}...` : text;
}
