/**
 * Credential store for MCP OAuth: one JSON file per (server name, server URL)
 * under `~/.nexora/mcp-oauth/`.
 *
 * STABLE INTERFACE — `nexora mcp login` / `logout` (next task) and the runtime
 * (`stdio-mcp-tool-source.ts`, `mcp status`) depend on exactly these exports:
 *
 *   normalizeMcpServerUrl(url)             canonical URL used for identity
 *   deriveMcpOAuthKey(serverName, url)     file key; a changed URL is a new key
 *                                          (= "not logged in"), never a migration
 *   defaultMcpOAuthDirectory(home?)        ~/.nexora/mcp-oauth
 *   class McpOAuthStore
 *     read(key)                            record | undefined; throws McpOAuthStoreError
 *     update(key, mutate)                  locked read-modify-write, atomic file replace
 *     withLock(key, fn)                    cross-process mutual exclusion, re-entrant
 *                                          within one async call chain
 *     delete(key)                          logout; works even on an insecure file
 *     loginState(key, now?)                "needs-login" | "authenticated" (never throws)
 *   McpOAuthRecord / McpOAuthStoredTokens  persisted shapes
 *
 * Properties this module guarantees:
 * - directory 0700, file 0600, owned by the current user, regular file, single
 *   link, not a symlink; anything else is refused on read AND write
 *   (`mcp_oauth_store_insecure`) rather than "fixed", because a permissive file
 *   may already have been read by someone else. (Not enforced on Windows, where
 *   POSIX modes do not apply.)
 * - writes are atomic (temp file in the same directory, fsync, rename), so a
 *   crash leaves the previous or the new record, never a torn one.
 * - an advisory lock file serialises writers across processes. Refresh-token
 *   rotation needs this: two processes refreshing with the same refresh token
 *   would make the authorisation server revoke the second (or the whole
 *   family), and the loser would then wipe the winner's new token.
 *   A lock whose owner process is gone, or that is older than `lockStaleMs`,
 *   is broken; breaking has a small unavoidable race window and is only ever
 *   tried for locks that are demonstrably dead.
 * - nothing here logs, and no error carries a path or a value from the record.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  renameSync, unlinkSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";

import { McpOAuthStoreError } from "./oauth-errors.js";

export interface McpOAuthStoredTokens {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly tokenType: "Bearer";
  readonly scope?: string;
  /** Epoch milliseconds; absent when the authorisation server gave no `expires_in`. */
  readonly expiresAt?: number;
  /** Authorisation server these tokens were issued by (SDK binds refresh to it). */
  readonly issuer?: string;
}

export interface McpOAuthRecord {
  readonly version: 1;
  readonly serverName: string;
  /** Normalised MCP server URL this record belongs to. */
  readonly resource: string;
  readonly updatedAt: number;
  readonly tokens?: McpOAuthStoredTokens;
  readonly clientInformation?: OAuthClientInformationMixed;
  readonly discoveryState?: OAuthDiscoveryState;
}

export type McpOAuthLoginState = "needs-login" | "authenticated";

const maxRecordBytes = 65_536;
const keyPattern = /^[a-z][a-z0-9_-]{0,31}-[0-9a-f]{32}$/;
const expirySkewMs = 30_000;
const posix = process.platform !== "win32";

/** Canonical form of an MCP server URL: lower-case origin, default port dropped, no credentials or fragment. */
export function normalizeMcpServerUrl(url: string): string {
  const parsed = new URL(url);
  parsed.username = "";
  parsed.password = "";
  parsed.hash = "";
  return parsed.href;
}

export function deriveMcpOAuthKey(serverName: string, serverUrl: string): string {
  const digest = createHash("sha256").update(`${serverName}\n${normalizeMcpServerUrl(serverUrl)}`).digest("hex").slice(0, 32);
  const key = `${serverName}-${digest}`;
  if (!keyPattern.test(key)) throw new McpOAuthStoreError("mcp_oauth_store_unavailable");
  return key;
}

export function defaultMcpOAuthDirectory(homeDirectory: string = homedir()): string {
  return path.join(homeDirectory, ".nexora", "mcp-oauth");
}

/** True when the access token is expired or about to be. Tokens without an expiry never are. */
export function isMcpOAuthTokenExpired(tokens: McpOAuthStoredTokens, now: number = Date.now()): boolean {
  return tokens.expiresAt !== undefined && tokens.expiresAt - expirySkewMs <= now;
}

export interface McpOAuthStoreOptions {
  /** Directory holding the credential files. Defaults to `~/.nexora/mcp-oauth`. */
  readonly directory?: string;
  /** Used for the default directory; lets tests and `--home` style hosts avoid the real one. */
  readonly homeDirectory?: string;
  /** How long to wait for another process's lock before failing. */
  readonly lockTimeoutMs?: number;
  /** A lock older than this is considered abandoned even if its owner looks alive. */
  readonly lockStaleMs?: number;
}

interface LockBody {
  readonly pid: number;
  readonly token: string;
}

const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>();

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

/** Deliberately ref'd: a process waiting for the lock must not exit mid-wait. The wait is bounded by `lockTimeoutMs`. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

export class McpOAuthStore {
  readonly #directory: string;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;

  constructor(options: McpOAuthStoreOptions = {}) {
    this.#directory = path.resolve(options.directory ?? defaultMcpOAuthDirectory(options.homeDirectory));
    this.#lockTimeoutMs = options.lockTimeoutMs ?? 30_000;
    this.#lockStaleMs = options.lockStaleMs ?? 300_000;
  }

  get directory(): string {
    return this.#directory;
  }

  #filePath(key: string): string {
    if (!keyPattern.test(key)) throw new McpOAuthStoreError("mcp_oauth_store_unavailable");
    return path.join(this.#directory, `${key}.json`);
  }

  #lockPath(key: string): string {
    this.#filePath(key);
    return path.join(this.#directory, `${key}.lock`);
  }

  /** Refuses a directory that is not private. Returns false when it does not exist. */
  #checkDirectory(create: boolean): boolean {
    let stat;
    try {
      stat = lstatSync(this.#directory);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw new McpOAuthStoreError("mcp_oauth_store_unavailable");
      if (!create) return false;
      try {
        mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
        stat = lstatSync(this.#directory);
      } catch {
        throw new McpOAuthStoreError("mcp_oauth_store_unavailable");
      }
    }
    if (!stat.isDirectory()) throw new McpOAuthStoreError("mcp_oauth_store_insecure");
    if (posix && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())) {
      throw new McpOAuthStoreError("mcp_oauth_store_insecure");
    }
    return true;
  }

  /** Reads one record. `undefined` means "not logged in". */
  read(key: string): McpOAuthRecord | undefined {
    const file = this.#filePath(key);
    if (!this.#checkDirectory(false)) return undefined;
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      // ELOOP: a symlink where a credential file should be.
      if (errorCode(error) === "ELOOP") throw new McpOAuthStoreError("mcp_oauth_store_insecure");
      throw new McpOAuthStoreError("mcp_oauth_store_unavailable");
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new McpOAuthStoreError("mcp_oauth_store_insecure");
      if (posix && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())) {
        throw new McpOAuthStoreError("mcp_oauth_store_insecure");
      }
      if (stat.size > maxRecordBytes) throw new McpOAuthStoreError("mcp_oauth_store_corrupt");
      const buffer = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < buffer.length) {
        const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (count === 0) break;
        offset += count;
      }
      return parseRecord(buffer.subarray(0, offset).toString("utf8"));
    } finally {
      closeSync(fd);
    }
  }

  /** Never throws: any problem reading the store simply means the user has to log in. */
  loginState(key: string, now: number = Date.now()): McpOAuthLoginState {
    try {
      const tokens = this.read(key)?.tokens;
      if (tokens === undefined) return "needs-login";
      // An expired access token with no refresh token cannot be used again.
      return isMcpOAuthTokenExpired(tokens, now) && tokens.refreshToken === undefined ? "needs-login" : "authenticated";
    } catch {
      return "needs-login";
    }
  }

  /**
   * Locked read-modify-write. `mutate` receives the current record (or
   * undefined) and returns the next one, or undefined to remove the file.
   */
  async update(
    key: string,
    mutate: (current: McpOAuthRecord | undefined) => McpOAuthRecord | undefined,
  ): Promise<McpOAuthRecord | undefined> {
    return this.withLock(key, () => {
      let current: McpOAuthRecord | undefined;
      try {
        current = this.read(key);
      } catch (error) {
        // An unreadable (torn or hand-edited) record is replaced by the next
        // login; an insecure one is never touched.
        if (!(error instanceof McpOAuthStoreError) || error.code !== "mcp_oauth_store_corrupt") throw error;
      }
      const next = mutate(current);
      if (next === undefined) {
        this.#remove(key);
        return undefined;
      }
      const stamped: McpOAuthRecord = { ...next, version: 1, updatedAt: Date.now() };
      this.#write(key, stamped);
      return stamped;
    });
  }

  /** Removes the credentials of one server (logout). Does not validate the file it deletes. */
  async delete(key: string): Promise<boolean> {
    try {
      return await this.withLock(key, () => this.#remove(key));
    } catch (error) {
      // Logout must still work when the directory is too open to lock safely.
      if (error instanceof McpOAuthStoreError && error.code === "mcp_oauth_store_insecure") return this.#remove(key);
      throw error;
    }
  }

  /**
   * Runs `fn` while holding the cross-process lock for `key`. Calls made while
   * `fn` is running (including from awaited callees) re-enter without waiting.
   */
  async withLock<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    const lockPath = this.#lockPath(key);
    const held = heldLocks.getStore();
    if (held?.has(lockPath)) return fn();
    this.#checkDirectory(true);
    const token = await this.#acquire(lockPath);
    try {
      return await heldLocks.run(new Set([...(held ?? []), lockPath]), fn);
    } finally {
      this.#release(lockPath, token);
    }
  }

  async #acquire(lockPath: string): Promise<string> {
    const token = randomBytes(12).toString("hex");
    const body = JSON.stringify({ pid: process.pid, token } satisfies LockBody);
    const deadline = Date.now() + this.#lockTimeoutMs;
    for (;;) {
      try {
        const fd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        try {
          writeSync(fd, body);
        } finally {
          closeSync(fd);
        }
        return token;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw new McpOAuthStoreError("mcp_oauth_store_unavailable");
      }
      if (this.#breakIfAbandoned(lockPath)) continue;
      if (Date.now() >= deadline) throw new McpOAuthStoreError("mcp_oauth_store_locked");
      await sleep(20 + Math.floor(Math.random() * 30));
    }
  }

  /** Removes a lock whose owner is gone or which is far older than any refresh. */
  #breakIfAbandoned(lockPath: string): boolean {
    let text: string;
    let ageMs: number;
    try {
      const stat = lstatSync(lockPath);
      ageMs = Date.now() - stat.mtimeMs;
      text = readFileSync(lockPath, "utf8");
    } catch {
      // Vanished between the failed create and now: just retry.
      return true;
    }
    let owner: LockBody | undefined;
    try {
      const parsed = JSON.parse(text) as Partial<LockBody>;
      if (typeof parsed.pid === "number" && typeof parsed.token === "string") owner = { pid: parsed.pid, token: parsed.token };
    } catch {
      // Created but not yet written (or garbage): only old ones are broken.
    }
    const abandoned = owner === undefined ? ageMs > 5_000 : (!processAlive(owner.pid) || ageMs > this.#lockStaleMs);
    if (!abandoned) return false;
    const graveyard = `${lockPath}.${randomBytes(6).toString("hex")}.stale`;
    try {
      // Re-check identity right before moving: do not take a lock somebody just re-created.
      if (owner !== undefined && readFileSync(lockPath, "utf8") !== text) return true;
      renameSync(lockPath, graveyard);
      unlinkSync(graveyard);
    } catch {
      // Someone else broke it first.
    }
    return true;
  }

  #release(lockPath: string, token: string): void {
    try {
      const owner = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LockBody>;
      if (owner.token === token) unlinkSync(lockPath);
    } catch {
      // Already gone or replaced after being broken as stale; nothing of ours to remove.
    }
  }

  #write(key: string, record: McpOAuthRecord): void {
    const file = this.#filePath(key);
    this.#checkDirectory(true);
    // An existing credential file must itself be private before we replace it:
    // read() validates, and a failure here aborts the write. A corrupt one is
    // exactly what a rewrite repairs.
    try {
      this.read(key);
    } catch (error) {
      if (!(error instanceof McpOAuthStoreError) || error.code !== "mcp_oauth_store_corrupt") throw error;
    }
    const text = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(text, "utf8") > maxRecordBytes) throw new McpOAuthStoreError("mcp_oauth_store_unavailable");
    const temporary = path.join(this.#directory, `.${key}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    let fd: number | undefined;
    try {
      fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      writeSync(fd, text);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temporary, file);
    } catch {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(temporary); } catch { /* temp file may not exist */ }
      throw new McpOAuthStoreError("mcp_oauth_store_unavailable");
    }
    try {
      const dirFd = openSync(this.#directory, constants.O_RDONLY);
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } catch {
      // Directory fsync is best effort (unsupported on some platforms).
    }
  }

  #remove(key: string): boolean {
    const file = this.#filePath(key);
    try {
      unlinkSync(file);
      return true;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw new McpOAuthStoreError("mcp_oauth_store_unavailable");
    }
  }
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new McpOAuthStoreError("mcp_oauth_store_corrupt");
  return value;
}

function parseRecord(text: string): McpOAuthRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new McpOAuthStoreError("mcp_oauth_store_corrupt");
  }
  if (!isRecordObject(raw) || raw["version"] !== 1 || typeof raw["serverName"] !== "string"
    || typeof raw["resource"] !== "string" || typeof raw["updatedAt"] !== "number") {
    throw new McpOAuthStoreError("mcp_oauth_store_corrupt");
  }
  let tokens: McpOAuthStoredTokens | undefined;
  const rawTokens = raw["tokens"];
  if (rawTokens !== undefined) {
    if (!isRecordObject(rawTokens) || typeof rawTokens["accessToken"] !== "string" || rawTokens["tokenType"] !== "Bearer") {
      throw new McpOAuthStoreError("mcp_oauth_store_corrupt");
    }
    const refreshToken = optionalString(rawTokens["refreshToken"]);
    const scope = optionalString(rawTokens["scope"]);
    const issuer = optionalString(rawTokens["issuer"]);
    const expiresAt = rawTokens["expiresAt"];
    if (expiresAt !== undefined && (typeof expiresAt !== "number" || !Number.isFinite(expiresAt))) {
      throw new McpOAuthStoreError("mcp_oauth_store_corrupt");
    }
    tokens = {
      accessToken: rawTokens["accessToken"],
      tokenType: "Bearer",
      ...(refreshToken === undefined ? {} : { refreshToken }),
      ...(scope === undefined ? {} : { scope }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(issuer === undefined ? {} : { issuer }),
    };
  }
  const clientInformation = raw["clientInformation"];
  if (clientInformation !== undefined && (!isRecordObject(clientInformation) || typeof clientInformation["client_id"] !== "string")) {
    throw new McpOAuthStoreError("mcp_oauth_store_corrupt");
  }
  const discoveryState = raw["discoveryState"];
  if (discoveryState !== undefined && (!isRecordObject(discoveryState) || typeof discoveryState["authorizationServerUrl"] !== "string")) {
    throw new McpOAuthStoreError("mcp_oauth_store_corrupt");
  }
  return {
    version: 1,
    serverName: raw["serverName"],
    resource: raw["resource"],
    updatedAt: raw["updatedAt"],
    ...(tokens === undefined ? {} : { tokens }),
    ...(clientInformation === undefined ? {} : { clientInformation: clientInformation as unknown as OAuthClientInformationMixed }),
    ...(discoveryState === undefined ? {} : { discoveryState: discoveryState as unknown as OAuthDiscoveryState }),
  };
}
