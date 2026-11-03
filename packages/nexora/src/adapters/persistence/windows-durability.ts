import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Windows durability and ACL probes without npm dependencies.
 *
 * Node cannot open a directory handle, so both concerns need P/Invoke or .NET:
 * `CreateFileW(..., FILE_FLAG_BACKUP_SEMANTICS) + FlushFileBuffers`,
 * `MoveFileExW(MOVEFILE_WRITE_THROUGH)`, and `DirectoryInfo.GetAccessControl`.
 * The C# below is compiled once with the system `csc.exe` into a cached console
 * executable; each call is a ~20-40ms process spawn. A PowerShell `Add-Type`
 * fallback keeps the guarantees when the compiler is unavailable.
 *
 * Measurements and design rationale: docs/spikes/windows-durability.md.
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

export interface WindowsAclEntry {
  readonly sid: string;
  readonly accessType: string;
  readonly rights: string;
  readonly inherited: boolean;
  readonly inheritanceFlags: string;
}

export interface WindowsAclReport {
  readonly userSid: string;
  readonly ownerSid: string;
  readonly ownerAllowed: boolean;
  readonly protectedAcl: boolean;
  readonly aces: readonly WindowsAclEntry[];
}

const helperVersion = "v2";
const executableName = `NexoraVolume.${helperVersion}.exe`;
const assemblyName = `NexoraVolume.${helperVersion}.dll`;
const cacheDirectoryName = `nexora-durability-${helperVersion}`;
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
using System.IO;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

public static class NexoraVolumeProgram {
${nativeDeclarations}

    public static int Main(string[] args) {
        if (args.Length < 2) return 87;
        if (args[0] == "flush") return NexoraVolume.FlushDirectory(args[1]);
        if (args[0] == "rename" && args.Length >= 3) return NexoraVolume.RenameWriteThrough(args[1], args[2]);
        if (args[0] == "acl") {
            Console.Write(AclReport(args[1]));
            return 0;
        }
        return 87;
    }

    static string AclReport(string target) {
        WindowsIdentity identity = WindowsIdentity.GetCurrent();
        string userSid = identity.User.Value;
        FileSystemSecurity acl = Directory.Exists(target)
            ? (FileSystemSecurity)new DirectoryInfo(target).GetAccessControl()
            : new FileInfo(target).GetAccessControl();
        string owner = acl.GetOwner(typeof(SecurityIdentifier)).Value;
        bool ownerAllowed = owner == userSid;
        if (!ownerAllowed) {
            foreach (IdentityReference group in identity.Groups) {
                if (group.Value == owner) { ownerAllowed = true; break; }
            }
        }
        StringBuilder builder = new StringBuilder();
        builder.AppendLine("USER:" + userSid);
        builder.AppendLine("OWNER:" + owner);
        builder.AppendLine("OWNER_ALLOWED:" + (ownerAllowed ? "True" : "False"));
        builder.AppendLine("PROTECTED:" + (acl.AreAccessRulesProtected ? "True" : "False"));
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
            builder.AppendLine("ACE:" + rule.IdentityReference.Value + ":" + rule.AccessControlType + ":" + rule.FileSystemRights + ":" + rule.IsInherited + ":" + rule.InheritanceFlags);
        }
        return builder.ToString();
    }
}
`;

interface HelperRuntime {
  /** Runs the compiled helper; null when the executable cannot be built. */
  run(args: readonly string[]): WindowsDurabilityCommandResult | null;
  runViaPowerShell(method: string, args: readonly string[]): void;
  readonly platform: NodeJS.Platform;
}

function createHelperRuntime(options: WindowsDurabilityOptions): HelperRuntime {
  const run = options.run ?? defaultRun;
  const platform = options.platform ?? process.platform;
  const cacheDirectory = options.cacheDirectory ?? path.join(tmpdir(), cacheDirectoryName);
  const executablePath = path.join(cacheDirectory, executableName);
  const assemblyPath = path.join(cacheDirectory, assemblyName);
  const resolveCsc = options.cscPath ?? cscPath;
  let executableAvailable: boolean | null = null;

  const compileClassWithPowerShell = (): string => {
    if (existsSync(assemblyPath)) return assemblyPath;
    const tempAssembly = path.join(cacheDirectory, `${assemblyName}.${process.pid}.tmp`);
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
      { ...process.env, NEXORA_DURABILITY_SOURCE: classSource, NEXORA_DURABILITY_ASSEMBLY: tempAssembly },
    );
    if (compile.status !== 0 || !existsSync(tempAssembly)) {
      rmSync(tempAssembly, { force: true });
      throw new Error(`Windows helper compilation failed: ${diagnostic(compile)}`);
    }
    publish(tempAssembly, assemblyPath);
    return assemblyPath;
  };

  const ensureExecutable = (): boolean => {
    if (executableAvailable !== null) return executableAvailable;
    mkdirSync(cacheDirectory, { recursive: true });
    if (existsSync(executablePath)) {
      executableAvailable = true;
      return true;
    }
    const csc = resolveCsc();
    if (csc === null) {
      executableAvailable = false;
      return false;
    }
    const sourcePath = path.join(cacheDirectory, "NexoraVolumeProgram.cs");
    writeFileSync(sourcePath, programSource);
    // Access-control types live in a separate reference assembly on some
    // runtimes; retry without it before giving up on the compiled path.
    for (const references of [["/reference:System.Security.AccessControl.dll"], []]) {
      const tempExecutable = path.join(cacheDirectory, `${executableName}.${process.pid}.tmp`);
      rmSync(tempExecutable, { force: true });
      const compile = run(csc, ["/nologo", "/target:exe", `/out:${tempExecutable}`, ...references, sourcePath], process.env);
      if (compile.status === 0 && existsSync(tempExecutable)) {
        try {
          publish(tempExecutable, executablePath);
          executableAvailable = true;
          return true;
        } catch {
          executableAvailable = existsSync(executablePath);
          return executableAvailable;
        }
      }
      rmSync(tempExecutable, { force: true });
    }
    executableAvailable = false;
    return false;
  };

  return {
    platform,
    run(args: readonly string[]): WindowsDurabilityCommandResult | null {
      if (platform !== "win32") return null;
      if (!ensureExecutable()) return null;
      return run(executablePath, args, process.env);
    },
    runViaPowerShell(method: string, args: readonly string[]): void {
      const assembly = compileClassWithPowerShell();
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
        throw new Error(`Windows helper ${method} failed with code ${result.status ?? "unknown"}: ${diagnostic(result)}`);
      }
    },
  };
}

export function createWindowsDurability(options: WindowsDurabilityOptions = {}): WindowsDurability {
  const runtime = createHelperRuntime(options);
  const invoke = (command: "flush" | "rename", args: readonly string[], method: string): void => {
    if (runtime.platform !== "win32") {
      throw new Error("Windows directory durability is only available on Windows");
    }
    const executed = runtime.run([command, ...args]);
    if (executed === null) {
      runtime.runViaPowerShell(method, args);
      return;
    }
    if (executed.status !== 0) {
      throw new Error(`Windows durability helper ${method} failed with code ${executed.status ?? "unknown"}: ${diagnostic(executed)}`);
    }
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

/**
 * Reads the ACL through the compiled helper. Returns null when the helper is
 * unavailable (non-Windows, no compiler), so callers can fall back to the
 * PowerShell probe instead of losing the guarantee.
 */
let sharedAclRuntime: HelperRuntime | null = null;

export function readWindowsAclReport(
  targetPath: string,
  options: WindowsDurabilityOptions = {},
): WindowsAclReport | null {
  const runtime = Object.keys(options).length === 0
    ? (sharedAclRuntime ??= createHelperRuntime(options))
    : createHelperRuntime(options);
  const executed = runtime.run(["acl", targetPath]);
  if (executed === null || executed.status !== 0) return null;
  return parseAclReport(executed.stdout);
}

export function parseAclReport(stdout: string): WindowsAclReport | null {
  const lines = stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  const userSid = valueOf(lines, "USER:");
  const ownerSid = valueOf(lines, "OWNER:");
  const ownerAllowed = valueOf(lines, "OWNER_ALLOWED:");
  const protectedAcl = valueOf(lines, "PROTECTED:");
  if (userSid === null || ownerSid === null || ownerAllowed === null || protectedAcl === null) return null;
  const aces: WindowsAclEntry[] = [];
  for (const line of lines) {
    if (!line.startsWith("ACE:")) continue;
    const [sid, accessType, rights, inherited, inheritanceFlags] = line.slice("ACE:".length).split(":");
    if (sid === undefined || accessType === undefined || rights === undefined) return null;
    aces.push({
      sid,
      accessType,
      rights,
      inherited: inherited === "True",
      inheritanceFlags: inheritanceFlags ?? "None",
    });
  }
  return { userSid, ownerSid, ownerAllowed: ownerAllowed === "True", protectedAcl: protectedAcl === "True", aces };
}

function valueOf(lines: readonly string[], prefix: string): string | null {
  const line = lines.find((candidate) => candidate.startsWith(prefix));
  return line === undefined ? null : line.slice(prefix.length);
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
