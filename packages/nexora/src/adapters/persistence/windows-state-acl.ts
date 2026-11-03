import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";

import { readWindowsAclReport } from "./windows-durability.js";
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

// Uses .NET types directly instead of cmdlets: GitHub Actions exposes a broken
// PSModulePath for Windows PowerShell 5.1, so `Get-Acl` (and every other cmdlet
// module) may fail to load. Constructors and ACL APIs live in the engine.
const verifyScript = [
  "$ErrorActionPreference = 'Stop'",
  "$path = $env:NEXORA_ACL_PATH",
  "$acl = if ([System.IO.Directory]::Exists($path)) { [System.IO.DirectoryInfo]::new($path).GetAccessControl() } else { [System.IO.FileInfo]::new($path).GetAccessControl() }",
  "$ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
  "'OWNER:' + $ownerSid",
  "'PROTECTED:' + $acl.AreAccessRulesProtected",
  "foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {",
  "  'ACE:' + $rule.IdentityReference.Value + ':' + $rule.AccessControlType + ':' + $rule.FileSystemRights + ':' + $rule.IsInherited + ':' + $rule.InheritanceFlags",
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
  let cachedOwnerSids: Set<string> | null = null;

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

  /**
   * The current identity plus its groups. An elevated process creates objects
   * owned by BUILTIN\Administrators rather than its user SID, so ownership must
   * accept any group the user belongs to.
   */
  const principalSids = (): Set<string> => {
    if (cachedOwnerSids !== null) return cachedOwnerSids;
    const sids = new Set<string>([currentUserSid()]);
    const result = run("whoami", ["/groups", "/fo", "csv", "/nh"], process.env);
    if (result.status === 0) {
      for (const match of result.stdout.matchAll(/,"(S-[0-9-]+)"/gu)) {
        const sid = match[1];
        if (sid !== undefined) sids.add(sid);
      }
    }
    cachedOwnerSids = sids;
    return sids;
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
    for (let round = 0; round < 3; round += 1) {
      const snapshot = readAcl(run, resolved);
      const extras = [...new Set(snapshot.aces.map((ace) => ace.sid))].filter((aceSid) => aceSid !== sid);
      if (extras.length === 0) {
        assertAcl(snapshot, resolved, principalSids(), sid, entry.isDirectory());
        verified.set(resolved, { dev: String(entry.dev), ino: String(entry.ino) });
        return;
      }
      stripAcl(run, resolved, extras);
    }
    // Removal did not converge: verify once more so the error names the principal.
    assertAcl(readAcl(run, resolved), resolved, principalSids(), sid, entry.isDirectory());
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

interface AclEntry {
  readonly sid: string;
  readonly accessType: string;
  readonly rights: string;
  readonly inheritanceFlags: string;
}

interface AclSnapshot {
  readonly owner: string;
  readonly aces: readonly AclEntry[];
}

function readAcl(run: WindowsAclRunner["run"], targetPath: string): AclSnapshot {
  const result = run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", verifyScript],
    { ...process.env, NEXORA_ACL_PATH: targetPath },
  );
  if (result.status !== 0) {
    throw new Error(`Windows state ACL verification failed for ${targetPath}: ${diagnostic(result)}`);
  }

  const lines = result.stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  const owner = lines.find((line) => line.startsWith("OWNER:"))?.slice("OWNER:".length);
  const aces = lines.filter((line) => line.startsWith("ACE:")).map(parseAce);
  if (!owner || aces.length === 0) {
    throw new Error(`Windows state ACL verification returned no usable data for ${targetPath}`);
  }
  return { owner, aces };
}

function parseAce(line: string): AclEntry {
  const [sid, accessType, rights, , inheritanceFlags] = line.slice("ACE:".length).split(":");
  if (sid === undefined || accessType === undefined || rights === undefined) {
    throw new Error("Windows state ACL contains an unparsable access rule");
  }
  return { sid, accessType, rights, inheritanceFlags: inheritanceFlags ?? "None" };
}

/** Removes every grant/deny ACE for the given principals so only the user remains. */
function stripAcl(run: WindowsAclRunner["run"], targetPath: string, sids: readonly string[]): void {
  for (const extraSid of sids) {
    run("icacls", [targetPath, "/remove:g", `*${extraSid}`], process.env);
    run("icacls", [targetPath, "/remove:d", `*${extraSid}`], process.env);
  }
}

function assertAcl(
  snapshot: AclSnapshot,
  targetPath: string,
  ownerSids: ReadonlySet<string>,
  sid: string,
  isDirectory: boolean,
  ownerAllowed?: boolean,
): void {
  if (ownerAllowed === false || (ownerAllowed === undefined && !ownerSids.has(snapshot.owner))) {
    throw new Error(
      `Windows state ACL verification failed for ${targetPath}: owner ${snapshot.owner} is not the current user`,
    );
  }
  for (const ace of snapshot.aces) {
    if (ace.sid === "UNRESOLVED") {
      throw new Error(`Windows state ACL verification failed for ${targetPath}: an access rule has an unresolved SID`);
    }
    if (ace.sid !== sid) {
      throw new Error(`Windows state ACL verification failed for ${targetPath}: access granted to ${ace.sid}`);
    }
    if (ace.accessType !== "Allow") {
      throw new Error(`Windows state ACL verification failed for ${targetPath}: ${ace.accessType} entry present`);
    }
    if (!ace.rights.includes("FullControl")) {
      throw new Error(`Windows state ACL verification failed for ${targetPath}: access rule is not full control`);
    }
    if (isDirectory) {
      if (!ace.inheritanceFlags.includes("ContainerInherit") || !ace.inheritanceFlags.includes("ObjectInherit")) {
        throw new Error(`Windows state ACL verification failed for ${targetPath}: directory ACE does not inherit`);
      }
    } else if (ace.inheritanceFlags !== "None") {
      throw new Error(`Windows state ACL verification failed for ${targetPath}: file ACE carries inheritance flags`);
    }
  }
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
