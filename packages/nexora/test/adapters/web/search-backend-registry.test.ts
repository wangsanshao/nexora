import { describe, expect, it } from "vitest";

import { SafeCredentialProvider } from "../../../src/adapters/credentials/safe-credential-provider.js";
import { KimiWebSearchBackend } from "../../../src/adapters/web/kimi-web-search.js";
import { StepfunWebSearchBackend } from "../../../src/adapters/web/stepfun-web-search.js";
import { createWebSearchBackend, webSearchBackendFactories } from "../../../src/adapters/web/search-backend-registry.js";

const credentialProvider = new SafeCredentialProvider({
  env: { MOONSHOT_API_KEY: "sk-test-key" },
  envNames: { moonshot: "MOONSHOT_API_KEY" },
});

describe("webSearchBackendFactories", () => {
  it("registers the kimi factory with the provider credential ref and optional baseUrl", () => {
    const backend = createWebSearchBackend("kimi", {
      credentialProvider,
      credentialRef: "moonshot",
      credentialEnv: "MOONSHOT_API_KEY",
      baseUrl: "https://search.moonshot.example",
    });
    expect(backend).toBeInstanceOf(KimiWebSearchBackend);
    expect(backend?.capabilities).toEqual({ search: true, fetch: true });
    expect(backend?.available).toBe(true);
  });

  it("uses the provider credential ref rather than a hardcoded one", () => {
    const customProvider = new SafeCredentialProvider({
      env: { CUSTOM_KEY: "sk-custom" },
      envNames: { "local-kimi": "CUSTOM_KEY" },
    });
    const backend = createWebSearchBackend("kimi", {
      credentialProvider: customProvider,
      credentialRef: "local-kimi",
      credentialEnv: "CUSTOM_KEY",
    });
    expect(backend).toBeInstanceOf(KimiWebSearchBackend);
    expect(backend?.available).toBe(true);
  });

  it("registers the stepfun factory with the provider credential ref, optional baseUrl, and category", () => {
    const stepfunProvider = new SafeCredentialProvider({
      env: { STEP_API_KEY: "sk-step-test-key" },
      envNames: { stepfun: "STEP_API_KEY" },
    });
    const backend = createWebSearchBackend("stepfun", {
      credentialProvider: stepfunProvider,
      credentialRef: "stepfun",
      credentialEnv: "STEP_API_KEY",
      baseUrl: "https://api.stepfun.com/v1",
      category: "research",
    });
    expect(backend).toBeInstanceOf(StepfunWebSearchBackend);
    expect(backend?.capabilities).toEqual({ search: true, fetch: false });
    expect("fetch" in backend!).toBe(false);
    expect(backend?.available).toBe(true);
  });

  it("keeps unregistered backends failing closed", () => {
    for (const id of ["wsa"] as const) {
      expect(webSearchBackendFactories[id]).toBeUndefined();
      expect(createWebSearchBackend(id, {
        credentialProvider,
        credentialRef: "moonshot",
        credentialEnv: "MOONSHOT_API_KEY",
      })).toBeUndefined();
    }
  });
});
