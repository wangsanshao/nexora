import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  McpOAuthStore, defaultMcpOAuthDirectory, deriveMcpOAuthKey, isMcpOAuthTokenExpired, normalizeMcpServerUrl,
  type McpOAuthRecord,
} from "../../../../src/adapters/mcp/oauth/oauth-store.js";

const roots: string[] = [];
const posix = process.platform !== "win32";
const posixIt = posix ? it : it.skip;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): { store: McpOAuthStore; directory: string; key: string } {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-oauth-store-"));
  roots.push(root);
  const directory = path.join(root, "mcp-oauth");
  return { store: new McpOAuthStore({ directory, lockTimeoutMs: 2_000 }), directory, key: deriveMcpOAuthKey("remote", "https://mcp.example.com/mcp") };
}

function record(accessToken = "token-a", extra: Partial<McpOAuthRecord> = {}): McpOAuthRecord {
  return {
    version: 1, serverName: "remote", resource: "https://mcp.example.com/mcp", updatedAt: 0,
    tokens: { accessToken, tokenType: "Bearer", refreshToken: "refresh-a" }, ...extra,
  };
}

describe("MCP OAuth key derivation", () => {
  it("derives the key from the server name and the normalised URL", () => {
    const base = deriveMcpOAuthKey("remote", "https://mcp.example.com/mcp");
    expect(base).toMatch(/^remote-[0-9a-f]{32}$/);
    // Spelling differences that do not change the resource do not change the key.
    expect(deriveMcpOAuthKey("remote", "HTTPS://MCP.EXAMPLE.COM:443/mcp#frag")).toBe(base);
    // Everything that does change it is "a different server": not logged in.
    expect(deriveMcpOAuthKey("remote", "https://mcp.example.com/mcp2")).not.toBe(base);
    expect(deriveMcpOAuthKey("remote", "https://mcp.example.com/mcp?tenant=a")).not.toBe(base);
    expect(deriveMcpOAuthKey("remote", "http://mcp.example.com/mcp")).not.toBe(base);
    expect(deriveMcpOAuthKey("other", "https://mcp.example.com/mcp")).not.toBe(base);
    expect(normalizeMcpServerUrl("https://user:pw@mcp.example.com/mcp")).toBe("https://mcp.example.com/mcp");
  });

  it("a changed URL is treated as not logged in", async () => {
    const { store, key } = fixture();
    await store.update(key, () => record());
    expect(store.loginState(key)).toBe("authenticated");
    expect(store.loginState(deriveMcpOAuthKey("remote", "https://mcp.example.com/other"))).toBe("needs-login");
  });

  it("never lets a key escape the directory", () => {
    const { store } = fixture();
    for (const key of ["../escape", "a/b", "remote-xyz", "", "remote-" + "0".repeat(32) + "/../x"]) {
      expect(() => store.read(key)).toThrow(expect.objectContaining({ code: "mcp_oauth_store_unavailable" }));
    }
  });

  it("defaults to ~/.nexora/mcp-oauth under the given home", () => {
    expect(defaultMcpOAuthDirectory("/home/someone")).toBe(path.join("/home/someone", ".nexora", "mcp-oauth"));
  });
});

describe("MCP OAuth store files", () => {
  posixIt("creates the directory 0700 and the file 0600, atomically (no temp or lock residue)", async () => {
    const { store, directory, key } = fixture();
    await store.update(key, () => record());
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(directory, `${key}.json`)).mode & 0o777).toBe(0o600);
    expect(readdirSync(directory)).toEqual([`${key}.json`]);
    expect(store.read(key)).toMatchObject({ serverName: "remote", tokens: { accessToken: "token-a", refreshToken: "refresh-a" } });
  });

  posixIt("keeps 0600 across rewrites even under a permissive umask", async () => {
    const { store, directory, key } = fixture();
    const previous = process.umask(0o000);
    try {
      await store.update(key, () => record("one"));
      await store.update(key, () => record("two"));
    } finally {
      process.umask(previous);
    }
    expect(statSync(path.join(directory, `${key}.json`)).mode & 0o777).toBe(0o600);
    expect(store.read(key)?.tokens?.accessToken).toBe("two");
  });

  posixIt("refuses to read or write a credential file that is group/world accessible", async () => {
    const { store, directory, key } = fixture();
    await store.update(key, () => record());
    chmodSync(path.join(directory, `${key}.json`), 0o644);
    expect(() => store.read(key)).toThrow(expect.objectContaining({ code: "mcp_oauth_store_insecure" }));
    expect(store.loginState(key)).toBe("needs-login");
    await expect(store.update(key, () => record("new"))).rejects.toMatchObject({ code: "mcp_oauth_store_insecure" });
    // The insecure file was neither fixed nor overwritten.
    expect(statSync(path.join(directory, `${key}.json`)).mode & 0o777).toBe(0o644);
    expect(JSON.parse(readFileSync(path.join(directory, `${key}.json`), "utf8")).tokens.accessToken).toBe("token-a");
    // Logout still removes it.
    expect(await store.delete(key)).toBe(true);
    expect(existsSync(path.join(directory, `${key}.json`))).toBe(false);
  });

  posixIt("refuses an open directory and a symlinked credential file", async () => {
    const { store, directory, key } = fixture();
    await store.update(key, () => record());
    chmodSync(directory, 0o755);
    expect(() => store.read(key)).toThrow(expect.objectContaining({ code: "mcp_oauth_store_insecure" }));
    await expect(store.update(key, () => record("x"))).rejects.toMatchObject({ code: "mcp_oauth_store_insecure" });
    chmodSync(directory, 0o700);

    const target = path.join(path.dirname(directory), "elsewhere.json");
    writeFileSync(target, readFileSync(path.join(directory, `${key}.json`)), { mode: 0o600 });
    rmSync(path.join(directory, `${key}.json`));
    symlinkSync(target, path.join(directory, `${key}.json`));
    expect(() => store.read(key)).toThrow(expect.objectContaining({ code: "mcp_oauth_store_insecure" }));
  });

  it("treats a missing file or directory as not logged in, and a corrupt one as an error that a new login repairs", async () => {
    const { store, directory, key } = fixture();
    expect(store.read(key)).toBeUndefined();
    expect(store.loginState(key)).toBe("needs-login");
    await store.update(key, () => record());
    writeFileSync(path.join(directory, `${key}.json`), "{not json", { mode: 0o600 });
    expect(() => store.read(key)).toThrow(expect.objectContaining({ code: "mcp_oauth_store_corrupt" }));
    expect(store.loginState(key)).toBe("needs-login");
    await store.update(key, () => record("repaired"));
    expect(store.read(key)?.tokens?.accessToken).toBe("repaired");
  });

  it("reports needs-login for an expired token without a refresh token, and authenticated when it can be refreshed", async () => {
    const { store, key } = fixture();
    const expired = Date.now() - 1_000;
    await store.update(key, () => record("t", { tokens: { accessToken: "t", tokenType: "Bearer", expiresAt: expired } }));
    expect(store.loginState(key)).toBe("needs-login");
    await store.update(key, () => record("t", { tokens: { accessToken: "t", tokenType: "Bearer", refreshToken: "r", expiresAt: expired } }));
    expect(store.loginState(key)).toBe("authenticated");
    expect(isMcpOAuthTokenExpired({ accessToken: "t", tokenType: "Bearer", expiresAt: Date.now() + 10_000 })).toBe(true); // inside the skew
    expect(isMcpOAuthTokenExpired({ accessToken: "t", tokenType: "Bearer", expiresAt: Date.now() + 120_000 })).toBe(false);
    expect(isMcpOAuthTokenExpired({ accessToken: "t", tokenType: "Bearer" })).toBe(false);
  });

  it("delete removes the file and reports whether there was one", async () => {
    const { store, key } = fixture();
    expect(await store.delete(key)).toBe(false);
    await store.update(key, () => record());
    expect(await store.delete(key)).toBe(true);
    expect(store.read(key)).toBeUndefined();
  });
});

describe("MCP OAuth store locking", () => {
  it("serialises concurrent updates in one process (no lost update)", async () => {
    const { store, key } = fixture();
    await store.update(key, () => record("0"));
    await Promise.all(Array.from({ length: 20 }, () => store.update(key, (current) => {
      const next = Number(current?.tokens?.accessToken ?? "0") + 1;
      return record(String(next));
    })));
    expect(store.read(key)?.tokens?.accessToken).toBe("20");
  });

  it("is re-entrant inside one call chain and leaves no lock file behind", async () => {
    const { store, directory, key } = fixture();
    await store.withLock(key, async () => {
      await store.update(key, () => record("inner"));
      await store.withLock(key, () => undefined);
    });
    expect(store.read(key)?.tokens?.accessToken).toBe("inner");
    expect(readdirSync(directory).filter((name) => name.endsWith(".lock"))).toEqual([]);
  });

  it("times out with a fixed code while a live process holds the lock", async () => {
    const { store, directory, key } = fixture();
    await store.update(key, () => record());
    // The owner is this very (alive) process, so the lock is not abandoned.
    writeFileSync(path.join(directory, `${key}.lock`), JSON.stringify({ pid: process.pid, token: "someone-else" }), { mode: 0o600 });
    const impatient = new McpOAuthStore({ directory, lockTimeoutMs: 150 });
    await expect(impatient.update(key, () => record("blocked"))).rejects.toMatchObject({ code: "mcp_oauth_store_locked" });
    // And the foreign lock was not stolen or removed by the failed attempt.
    expect(existsSync(path.join(directory, `${key}.lock`))).toBe(true);
  });

  it("breaks a lock whose owner process is gone", async () => {
    const { store, directory, key } = fixture();
    await store.update(key, () => record());
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    writeFileSync(path.join(directory, `${key}.lock`), JSON.stringify({ pid: Number(dead.stdout), token: "ghost" }), { mode: 0o600 });
    await store.update(key, () => record("after-crash"));
    expect(store.read(key)?.tokens?.accessToken).toBe("after-crash");
  });

  it("serialises updates across real processes (no lost update)", async () => {
    const { directory, key } = fixture();
    const worker = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../fixtures/mcp-oauth-store-worker.mjs");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const perProcess = 15;
    const exits = await Promise.all([0, 1, 2].map(() => new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [worker, directory, key, String(perProcess)], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      child.on("close", (code) => resolve({ code, stderr }));
    })));
    expect(exits.map((exit) => exit.code), exits.map((exit) => exit.stderr).join("\n")).toEqual([0, 0, 0]);
    const store = new McpOAuthStore({ directory });
    expect(store.read(key)?.tokens?.accessToken).toBe(String(3 * perProcess));
    expect(readdirSync(directory).filter((name) => name.endsWith(".lock") || name.endsWith(".tmp"))).toEqual([]);
  }, 60_000);
});
