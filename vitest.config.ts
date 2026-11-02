import { defineConfig } from "vitest/config";

/**
 * Windows tests pay for the directory-durability helper: each flush spawns the
 * compiled C# executable, and the state directory is ACL-hardened through
 * `icacls`/PowerShell. Five seconds is not a meaningful budget there, so the
 * Windows matrix gets the same 30s budget most persistence fixtures declare
 * explicitly. Other platforms keep the tight default so hangs surface early.
 */
export default defineConfig({
  test: {
    testTimeout: process.platform === "win32" ? 30_000 : 5_000,
    hookTimeout: process.platform === "win32" ? 30_000 : 10_000,
  },
});
