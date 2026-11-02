import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Directory durability primitives for Windows, without npm dependencies.
 *
 * Node cannot open a directory handle, so this needs
 * `CreateFileW(..., FILE_FLAG_BACKUP_SEMANTICS) + FlushFileBuffers` and
 * `MoveFileExW(MOVEFILE_WRITE_THROUGH)` through P/Invoke (see
 * docs/spikes/windows-durability.md: `GENERIC_READ` alone is denied,
 * `GENERIC_READ | GENERIC_WRITE` succeeds).
 *
 * The C# is compiled once into a tiny console executable cached under %TEMP%;
 * each barrier then costs a ~20-40ms process spawn instead of ~300ms for
 * PowerShell. When `csc.exe` is unavailable the helper falls back to compiling
 * a DLL with PowerShell's `Add-Type` and invoking it there, which is slower but
 * keeps the guarantee.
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
  /** Test seam: resolves the C# compiler; returning null forces the PowerShell fallback. */
  readonly cscPath?: () => string | null;
}

export interface WindowsDurability {
  flushDirectory(directoryPath: string): void;
  renameWriteThrough(from: string, to: string): void;
}

const executableName = "NexoraVolume.exe";
const assemblyName = "NexoraVolume.dll";
const maxDiagnosticChars = 200;

const nativeDeclarations = String.raw`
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
`;

const classSource = String.raw`
using System;
using System.Runtime.InteropServices;

public static class NexoraVolume {
${nativeDeclarations}
}
`;

const programSource = String.raw`
using System;

public static class NexoraVolumeProgram {
${nativeDeclarations}

    public static int Main(string[] args) {
        if (args.Length < 2) return 87;
        if (args[0] == "flush") return NexoraVolume.FlushDirectory(args[1]);
        if (args[0] == "rename" && args.Length >= 3) return NexoraVolume.RenameWriteThrough(args[1], args[2]);
        return 87;
    }
}
`;

export function createWindowsDurability(options: WindowsDurabilityOptions = {}): WindowsDurability {
  const run = options.run ?? defaultRun;
  const platform = options.platform ?? process.platform;
  const cacheDirectory = options.cacheDirectory ?? path.join(tmpdir(), "nexora-durability-v1");
  const executablePath = path.join(cacheDirectory, executableName);
  const assemblyPath = path.join(cacheDirectory, assemblyName);
  const interpreter = "powershell.exe";
  const resolveCsc = options.cscPath ?? cscPath;

  const assertPlatform = (): void => {
    if (platform !== "win32") {
      throw new Error("Windows directory durability is only available on Windows");
    }
    mkdirSync(cacheDirectory, { recursive: true });
  };

  const compileClassWithPowerShell = (): string => {
    if (existsSync(assemblyPath)) return assemblyPath;
    const tempAssembly = path.join(cacheDirectory, `${assemblyName}.${process.pid}.tmp`);
    rmSync(tempAssembly, { force: true });
    const compile = run(
      interpreter,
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
        NEXORA_DURABILITY_SOURCE: classSource,
        NEXORA_DURABILITY_ASSEMBLY: tempAssembly,
      },
    );
    if (compile.status !== 0 || !existsSync(tempAssembly)) {
      rmSync(tempAssembly, { force: true });
      throw new Error(`Windows durability helper compilation failed: ${diagnostic(compile)}`);
    }
    publish(tempAssembly, assemblyPath);
    return assemblyPath;
  };

  const invokeViaPowerShell = (method: string, args: readonly string[]): void => {
    const assembly = compileClassWithPowerShell();
    const result = run(
      interpreter,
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
      throw new Error(`Windows durability helper ${method} failed with code ${result.status ?? "unknown"}: ${diagnostic(result)}`);
    }
  };

  /** Compiles the console helper on first use; returns false when csc is unavailable. */
  const ensureExecutable = (): boolean => {
    if (existsSync(executablePath)) return true;
    const csc = resolveCsc();
    if (csc === null) return false;
    const sourcePath = path.join(cacheDirectory, "NexoraVolumeProgram.cs");
    const tempExecutable = path.join(cacheDirectory, `${executableName}.${process.pid}.tmp`);
    rmSync(tempExecutable, { force: true });
    writeFileSync(sourcePath, programSource);
    const compile = run(csc, ["/nologo", "/target:exe", `/out:${tempExecutable}`, sourcePath], process.env);
    if (compile.status !== 0 || !existsSync(tempExecutable)) {
      rmSync(tempExecutable, { force: true });
      return false;
    }
    try {
      publish(tempExecutable, executablePath);
      return true;
    } catch {
      return existsSync(executablePath);
    }
  };

  const invoke = (command: "flush" | "rename", args: readonly string[], method: string): void => {
    assertPlatform();
    if (ensureExecutable()) {
      const result = run(executablePath, [command, ...args], process.env);
      if (result.status === 0) return;
      throw new Error(`Windows durability helper ${method} failed with code ${result.status ?? "unknown"}: ${diagnostic(result)}`);
    }
    invokeViaPowerShell(method, args);
  };

  return {
    flushDirectory(directoryPath: string): void {
      invoke("flush", [directoryPath], "FlushDirectory");
    },
    renameWriteThrough(from: string, to: string): void {
      invoke("rename", [from, to], "RenameWriteThrough");
    },
  };
}

function cscPath(): string | null {
  const windowsDirectory = process.env["WINDIR"] ?? "C:\\Windows";
  const candidates = [
    path.join(windowsDirectory, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(windowsDirectory, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function publish(tempPath: string, finalPath: string): void {
  try {
    renameSync(tempPath, finalPath);
  } catch (error) {
    // A concurrent process may have published the artifact first.
    rmSync(tempPath, { force: true });
    if (!existsSync(finalPath)) throw error;
  }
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
