import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { RegistryFetch, RegistryFetchInit, RegistryFetchResponse } from "../../src/adapters/update/npm-registry-client.js";
import type { UpdateInstallOutcome, UpdateInstallRequest } from "../../src/adapters/update/npm-install-runner.js";
import type { UpdateCheckOptions, RunUpdateOptions } from "../../src/application/update/update-service.js";
import { runUpdateCommand } from "../../src/cli/commands/update.js";
import type { CliIo, CliRunOptions } from "../../src/cli/types.js";
import { runCli } from "../fixtures/isolated-cli.js";

const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "nexora-update-cli-"));
  roots.push(directory);
  return directory;
}

function capture(): { io: CliIo; stdout(): string; stderr(): string } {
  let out = "";
  let err = "";
  return {
    io: { stdout: { write: (text: string) => { out += text; } }, stderr: { write: (text: string) => { err += text; } } },
    stdout: () => out,
    stderr: () => err,
  };
}

function registryResponse(body: unknown): RegistryFetchResponse {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  };
}

function registryDocument(latest: string, beta = latest): unknown {
  return {
    "dist-tags": { latest, beta },
    versions: { [latest]: {}, [beta]: {} },
  };
}

describe("nexora update --check", () => {
  it("reports an available update with current version, latest version, tag and install command", async () => {
    const output = capture();
    const calls: UpdateCheckOptions[] = [];
    const stateDir = tempDir();
    const env = { NEXORA_DISABLE_UPDATE_CHECK: "0" };
    const code = await runUpdateCommand(["--check", "--state-dir", stateDir], output.io, {
      configuration: { environment: env },
      update: {
        checkForUpdate: async (options) => {
          calls.push(options);
          return {
            status: "available",
            currentVersion: options.currentVersion,
            latestVersion: "1.1.0",
            tag: "latest",
            installCommand: "npm install -g @nexora-codeworks/nexora-code@latest",
          };
        },
      },
    }, "1.0.0");

    expect(code).toBe(0);
    expect(output.stderr()).toBe("");
    expect(output.stdout()).toContain("1.0.0");
    expect(output.stdout()).toContain("1.1.0");
    expect(output.stdout()).toContain("latest");
    expect(output.stdout()).toContain("npm install -g @nexora-codeworks/nexora-code@latest");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      currentVersion: "1.0.0",
      stateDir: path.resolve(stateDir),
      force: true,
      env,
    });
  });

  it("reports up-to-date as success", async () => {
    const output = capture();
    const code = await runUpdateCommand(["--check"], output.io, {
      update: {
        checkForUpdate: async () => ({ status: "up-to-date", currentVersion: "1.0.0", latestVersion: "1.0.0" }),
      },
    }, "1.0.0");

    expect(code).toBe(0);
    expect(output.stdout()).toContain("up to date");
    expect(output.stdout()).toContain("1.0.0");
    expect(output.stderr()).toBe("");
  });

  it("reports disabled with a readable message and exit 0 without throwing", async () => {
    const output = capture();
    const code = await runUpdateCommand(["--check"], output.io, {
      update: { checkForUpdate: async () => ({ status: "disabled" }) },
    }, "1.0.0");

    expect(code).toBe(0);
    expect(output.stdout()).toContain("disabled");
    expect(output.stderr()).toBe("");
  });

  it("respects the disable environment flags through the core check without network", async () => {
    const output = capture();
    let fetched = false;
    const fetchImpl: RegistryFetch = async () => {
      fetched = true;
      throw new Error("network must not be used");
    };
    const code = await runUpdateCommand(["--check"], output.io, {
      update: { env: { NEXORA_DISABLE_UPDATE_CHECK: "1" }, fetchImpl },
    }, "1.0.0");

    expect(code).toBe(0);
    expect(output.stdout()).toContain("disabled");
    expect(output.stderr()).toBe("");
    expect(fetched).toBe(false);
  });

  it("reports an error readably on stderr with exit 1 and no stack", async () => {
    const output = capture();
    const code = await runUpdateCommand(["--check"], output.io, {
      update: { checkForUpdate: async () => ({ status: "error", currentVersion: "1.0.0", reason: "network_error" }) },
    }, "1.0.0");

    expect(code).toBe(1);
    expect(output.stdout()).toBe("");
    expect(output.stderr()).toContain("Update check failed");
    expect(output.stderr()).toContain("network_error");
    expect(output.stderr()).not.toContain(" at ");
  });

  it("turns an unexpected thrown error into a readable failure with exit 1", async () => {
    const output = capture();
    const code = await runUpdateCommand(["--check"], output.io, {
      update: { checkForUpdate: async () => { throw new Error("boom"); } },
    }, "1.0.0");

    expect(code).toBe(1);
    expect(output.stdout()).toBe("");
    expect(output.stderr()).toContain("unexpected_error");
    expect(output.stderr()).not.toContain("boom");
  });

  it("wires the core fetch seam and writes the cache under the resolved state dir", async () => {
    const output = capture();
    const stateDir = tempDir();
    const urls: string[] = [];
    const fetchImpl: RegistryFetch = async (url: string, _init: RegistryFetchInit) => {
      urls.push(url);
      return registryResponse(registryDocument("1.1.0"));
    };
    const code = await runUpdateCommand(["--check", "--state-dir", stateDir], output.io, {
      update: { fetchImpl, now: () => NOW, env: {} },
    }, "1.0.0");

    expect(code).toBe(0);
    expect(urls).toHaveLength(1);
    expect(output.stdout()).toContain("1.0.0 -> 1.1.0");
    expect(output.stdout()).toContain("npm install -g @nexora-codeworks/nexora-code@latest");
    expect(output.stderr()).toBe("");
    expect(existsSync(path.join(stateDir, "update-check.json"))).toBe(true);
  });
});

describe("nexora update", () => {
  it("installs through the core run seam and prompts for a restart", async () => {
    const output = capture();
    const calls: RunUpdateOptions[] = [];
    const stateDir = tempDir();
    const code = await runUpdateCommand(["--state-dir", stateDir], output.io, {
      update: {
        runUpdate: async (options) => {
          calls.push(options);
          return {
            status: "updated",
            currentVersion: options.currentVersion,
            latestVersion: "1.1.0",
            tag: "latest",
            installCommand: "npm install -g @nexora-codeworks/nexora-code@latest",
            exitCode: 0,
            output: "",
          };
        },
      },
    }, "1.0.0");

    expect(code).toBe(0);
    expect(output.stderr()).toBe("");
    expect(output.stdout()).toContain("Updated Nexora");
    expect(output.stdout()).toContain("1.0.0 -> 1.1.0");
    expect(output.stdout()).toContain("latest");
    expect(output.stdout()).toContain("Restart nexora");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      currentVersion: "1.0.0",
      stateDir: path.resolve(stateDir),
      force: true,
    });
  });

  it("reports up-to-date without installing", async () => {
    const output = capture();
    const code = await runUpdateCommand([], output.io, {
      update: {
        runUpdate: async () => ({ status: "up-to-date", currentVersion: "1.0.0", latestVersion: "1.0.0" }),
      },
    }, "1.0.0");

    expect(code).toBe(0);
    expect(output.stdout()).toContain("up to date");
    expect(output.stderr()).toBe("");
  });

  it("reports an error readably on stderr with exit 1", async () => {
    const output = capture();
    const code = await runUpdateCommand([], output.io, {
      update: {
        runUpdate: async () => ({
          status: "error",
          currentVersion: "1.0.0",
          reason: "install_failed",
          exitCode: 1,
          output: "EACCES: permission denied",
        }),
      },
    }, "1.0.0");

    expect(code).toBe(1);
    expect(output.stdout()).toBe("");
    expect(output.stderr()).toContain("Update failed");
    expect(output.stderr()).toContain("install_failed");
    expect(output.stderr()).toContain("exit code 1");
    expect(output.stderr()).toContain("EACCES: permission denied");
  });

  it("reports disabled as a readable failure with exit 1", async () => {
    const output = capture();
    const code = await runUpdateCommand([], output.io, {
      update: {
        runUpdate: async () => ({ status: "error", currentVersion: "1.0.0", reason: "disabled" }),
      },
    }, "1.0.0");

    expect(code).toBe(1);
    expect(output.stdout()).toBe("");
    expect(output.stderr()).toContain("disabled");
  });

  it("runs core check plus the injected install runner without real npm", async () => {
    const output = capture();
    const stateDir = tempDir();
    const requests: UpdateInstallRequest[] = [];
    const fetchImpl: RegistryFetch = async () => registryResponse(registryDocument("1.1.0"));
    const installRunner = async (request: UpdateInstallRequest): Promise<UpdateInstallOutcome> => {
      requests.push(request);
      return { exitCode: 0, stdout: "added 1 package", stderr: "", timedOut: false };
    };
    const code = await runUpdateCommand(["--state-dir", stateDir], output.io, {
      update: { fetchImpl, installRunner, env: {} },
    }, "1.0.0");

    expect(code).toBe(0);
    expect(output.stdout()).toContain("Updated Nexora: 1.0.0 -> 1.1.0 (tag: latest)");
    expect(output.stdout()).toContain("Restart nexora");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      command: "npm",
      args: ["install", "-g", "@nexora-codeworks/nexora-code@latest"],
    });
  });
});

describe("nexora update argument validation", () => {
  it("rejects unknown options and positional arguments with exit 2", async () => {
    for (const args of [["--unknown"], ["extra"], ["--check", "extra"]]) {
      const output = capture();
      let called = false;
      const code = await runUpdateCommand(args, output.io, {
        update: { checkForUpdate: async () => { called = true; return { status: "disabled" }; } },
      }, "1.0.0");
      expect(code).toBe(2);
      expect(output.stdout()).toBe("");
      expect(output.stderr()).toBe("Unknown update option\n");
      expect(called).toBe(false);
    }
  });

  it("rejects a missing or invalid --state-dir value with exit 2", async () => {
    for (const args of [["--state-dir"], ["--state-dir", ""], ["--check", "--state-dir"]]) {
      const output = capture();
      const code = await runUpdateCommand(args, output.io, {}, "1.0.0");
      expect(code).toBe(2);
      expect(output.stdout()).toBe("");
      expect(output.stderr()).toBe("--state-dir requires a valid path\n");
    }
  });

  it("passes validation failures through runCli with exit 2", async () => {
    const output = capture();
    expect(await runCli(["update", "--unknown"], output.io, "1.0.0")).toBe(2);
    expect(output.stderr()).toContain("Unknown update option");
  });

  it("rejects configuration override flags that only apply to surface commands", async () => {
    const output = capture();
    expect(await runCli(["update", "--check", "-c", "model=a"], output.io, "1.0.0")).toBe(2);
    expect(output.stderr()).toContain("is not supported by 'nexora update'");
  });
});

describe("nexora update through runCli", () => {
  it("uses the version from runCli and the state dir from the layered configuration", async () => {
    const output = capture();
    const homeDirectory = tempDir();
    const stateDir = path.join(tempDir(), "state");
    const calls: UpdateCheckOptions[] = [];
    const options: CliRunOptions = {
      configuration: { homeDirectory, environment: { NEXORA_STATE_DIR: stateDir } },
      update: {
        checkForUpdate: async (checkOptions) => {
          calls.push(checkOptions);
          return {
            status: "available",
            currentVersion: checkOptions.currentVersion,
            latestVersion: "2.0.0",
            tag: "latest",
            installCommand: "npm install -g @nexora-codeworks/nexora-code@latest",
          };
        },
      },
    };
    expect(await runCli(["update", "--check"], output.io, "1.2.3", options)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      currentVersion: "1.2.3",
      stateDir: path.resolve(stateDir),
      force: true,
    });
    expect(output.stdout()).toContain("1.2.3 -> 2.0.0");
    expect(output.stderr()).toBe("");
  });

  it("lets an explicit --state-dir override the configured state directory", async () => {
    const output = capture();
    const homeDirectory = tempDir();
    const configuredState = path.join(tempDir(), "configured");
    const explicitState = path.join(tempDir(), "explicit");
    const calls: UpdateCheckOptions[] = [];
    const options: CliRunOptions = {
      configuration: { homeDirectory, environment: { NEXORA_STATE_DIR: configuredState } },
      update: {
        checkForUpdate: async (checkOptions) => {
          calls.push(checkOptions);
          return { status: "up-to-date", currentVersion: checkOptions.currentVersion };
        },
      },
    };
    expect(await runCli(["update", "--check", "--state-dir", explicitState], output.io, "1.0.0", options)).toBe(0);
    expect(calls[0]?.stateDir).toBe(path.resolve(explicitState));
  });

  it("advertises update and --check in --help", async () => {
    const output = capture();
    expect(await runCli(["--help"], output.io, "1.0.0")).toBe(0);
    expect(output.stdout()).toContain("nexora update [--check] [--state-dir <path>]");
    expect(output.stdout()).toContain("update --check");
  });
});
