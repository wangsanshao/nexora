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
    // Frame assertions expect plain text. Git hooks (lint-staged) and some CI
    // runners export FORCE_COLOR, which would put ANSI codes into every frame.
    env: { FORCE_COLOR: "0" },
    testTimeout: process.platform === "win32" ? 30_000 : 5_000,
    hookTimeout: process.platform === "win32" ? 30_000 : 10_000,
    // Live checks need a real key and explicit outbound confirmation; they run
    // through `vitest.live.config.ts` only.
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/cypress/**",
      "**/.{idea,git,cache,output,temp}/**",
      "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*",
      "**/test/live/**",
    ],
  },
});
