import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";

export interface WindowsAclCommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface WindowsAclRunner {
  run(command: string, args: readonly string[], env: NodeJS.ProcessEnv): WindowsAclCommandResult;
}

export interface WindowsAclStat {
  isDirectory(): boolean;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

export interface WindowsStateAclOptions {
  readonly run?: WindowsAclRunner["run"];
  readonly stat?: (targetPath: string) => WindowsAclStat;
  readonly platform?: NodeJS.Platform;
}

const maxDiagnosticChars = 200;

const verifyScript = [
  "$ErrorActionPreference = 'Stop'",
  "$acl = Get-Acl -LiteralPath $env:NEXORA_ACL_PATH",
  "$ownerSid = (New-Object System.Security.Principal.NTAccount($acl.Owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value",
  "'OWNER:' + $ownerSid",
  "'PROTECTED:' + $acl.AreAccessRulesProtected",
  "foreach ($rule in $acl.Access) {",
  "  try { $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { $sid = 'UNRESOLVED' }",
  "  'ACE:' + $sid + ':' + $rule.AccessControlType + ':' + $rule.FileSystemRights + ':' + $rule.IsInherited + ':' + $rule.InheritanceFlags",
  "}",
].join("\n");

interface CachedAcl {
  readonly dev: string;
  readonly ino: string;
}

/**
 * Production Windows state-directory ACL enforcement.
 *
 * The state directory and every file the runtime opens must be readable only by
 * the current user (ADR-0032). There is no Node API for Windows ACLs and the
 * published package has no dependencies, so this uses the system `whoami`,
 * `icacls` and `powershell.exe`.
 *
 * Verification runs once per path (and again if the path is replaced, detected
 * through `dev`/`ino`). Every journal append re-checks the path shape but not the
 * ACL, because spawning two child processes per record would dominate append
 * latency; the residual risk is documented in ADR-0032.
 */
export function createWindowsStateAclHook(
  options: WindowsStateAclOptions = {},
): (targetPath: string) => void {
  const run = options.run ?? defaultRun;
  const stat = options.stat ?? ((targetPath: string) => lstatSync(targetPath));
  const platform = options.platform ?? process.platform;
  const verified = new Map<string, CachedAcl>();
  let cachedSid: string | null = null;

  const currentUserSid = (): string => {
    if (cachedSid !== null) return cachedSid;
    const result = run("whoami", ["/user", "/fo", "csv", "/nh"], process.env);
    const match = /"([^"]*)","(S-[0-9-]+)"/u.exec(result.stdout);
    if (result.status !== 0 || match?.[2] === undefined) {
      throw new Error(`Unable to determine the current Windows user SID: ${diagnostic(result)}`);
    }
    cachedSid = match[2];
    return cachedSid;
  };

  return (targetPath: string): void => {
    if (platform !== "win32") {
      throw new Error("Windows state ACL enforcement is only available on Windows");
    }
    const resolved = path.resolve(targetPath);
    const entry = stat(resolved);
    const identity = `${String(entry.dev)}:${String(entry.ino)}`;
    const cached = verified.get(resolved);
    if (cached && `${cached.dev}:${cached.ino}` === identity) return;

    const sid = currentUserSid();
    harden(run, resolved, sid, entry.isDirectory());
    verify(run, resolved, sid, entry.isDirectory());
    verified.set(resolved, { dev: String(entry.dev), ino: String(entry.ino) });
  };
}

function harden(
  run: WindowsAclRunner["run"],
  targetPath: string,
  sid: string,
  isDirectory: boolean,
): void {
  const rights = isDirectory ? `*${sid}:(OI)(CI)F` : `*${sid}:F`;
  const result = run("icacls", [targetPath, "/inheritance:r", "/grant:r", rights], process.env);
  if (result.status !== 0) {
    throw new Error(`Windows state ACL hardening failed for ${targetPath}: ${diagnostic(result)}`);
  }
}

function verify(
  run: WindowsAclRunner["run"],
  targetPath: string,
  sid: string,
  isDirectory: boolean,
): void {
  const result = run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", verifyScript],
    {
      ...process.env,
      NEXORA_ACL_PATH: targetPath,
      // GitHub Actions exports a PowerShell 7 PSModulePath; Windows PowerShell
      // 5.1 then cannot resolve Microsoft.PowerShell.Security (Get-Acl). Point
      // it at its own module directory, where Get-Acl is built in.
      PSModulePath: windowsPowerShellModulePath(),
    },
  );
  if (result.status !== 0) {
    throw new Error(`Windows state ACL verification failed for ${targetPath}: ${diagnostic(result)}`);
  }

  const lines = result.stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  const owner = lines.find((line) => line.startsWith("OWNER:"))?.slice("OWNER:".length);
  const protectedLine = lines.find((line) => line.startsWith("PROTECTED:"))?.slice("PROTECTED:".length);
  const aces = lines.filter((line) => line.startsWith("ACE:"));
  if (!owner || !protectedLine || aces.length === 0) {
    throw new Error(`Windows state ACL verification returned no usable data for ${targetPath}`);
  }
  if (owner !== sid) {
    throw new Error(`Windows state ACL verification failed for ${targetPath}: owner ${owner} is not the current user`);
  }
  if (isDirectory && protectedLine !== "True") {
    throw new Error(`Windows state ACL verification failed for ${targetPath}: inheritance is still enabled`);
  }

  for (const line of aces) {
    const parts = line.slice("ACE:".length).split(":");
    const [aceSid, accessType, rights, inherited, inheritanceFlags] = parts;
    if (aceSid === undefined || accessType === undefined || rights === undefined || inherited === undefined) {
      throw new Error(`Windows state ACL verification failed for ${targetPath}: unparsable access rule`);
    }
    if (aceSid === "UNRESOLVED") {
      throw new Error(`Windows state ACL verification failed for ${targetPath}: an access rule has an unresolved SID`);
    }
    if (aceSid !== sid) {
      throw new Error(`Windows state ACL verification failed for ${targetPath}: access granted to ${aceSid}`);
    }
    if (accessType !== "Allow") {
      throw new Error(`Windows state ACL verification failed for ${targetPath}: ${accessType} entry present`);
    }
    if (!rights.includes("FullControl")) {
      throw new Error(`Windows state ACL verification failed for ${targetPath}: access rule is not full control`);
    }
    if (isDirectory) {
      const flags = inheritanceFlags ?? "";
      if (!flags.includes("ContainerInherit") || !flags.includes("ObjectInherit")) {
        throw new Error(`Windows state ACL verification failed for ${targetPath}: directory ACE does not inherit`);
      }
    } else if ((inheritanceFlags ?? "None") !== "None") {
      throw new Error(`Windows state ACL verification failed for ${targetPath}: file ACE carries inheritance flags`);
    }
  }
}

function windowsPowerShellModulePath(): string {
  const systemRoot = process.env["SystemRoot"] ?? "C:\\Windows";
  return `${systemRoot}\\system32\\WindowsPowerShell\\v1.0\\Modules`;
}

function defaultRun(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): WindowsAclCommandResult {
  const result = spawnSync(command, [...args], {
    encoding: "utf8",
    env,
    shell: false,
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? (result.error ? result.error.message : ""),
  };
}

function diagnostic(result: WindowsAclCommandResult): string {
  const text = `${result.stderr}`.trim() || `exit ${result.status ?? "unknown"}`;
  return text.length > maxDiagnosticChars ? `${text.slice(0, maxDiagnosticChars)}...` : text;
}
