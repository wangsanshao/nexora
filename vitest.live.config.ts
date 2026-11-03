import { defineConfig } from "vitest/config";

/**
 * Protected live checks. They are excluded from the default run because they
 * spend money, send repository content off the machine, and need a real key.
 *
 * Enable with:
 *   NEXORA_LIVE_OPENAI=1 NEXORA_LIVE_OPENAI_CONFIRM=outbound OPENAI_API_KEY=... pnpm test:live
 */
export default defineConfig({
  test: {
    include: ["packages/nexora/test/live/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
});
