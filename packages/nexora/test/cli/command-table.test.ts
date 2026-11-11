import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { commands, findCommand, prepareCommand } from "../../src/cli/command-table.js";
import { HELP_TEXT } from "../../src/cli/help.js";
import type { CliIo, CliRunOptions } from "../../src/cli/types.js";
import { runCli } from "../fixtures/isolated-cli.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function tempDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "nexora-command-table-"));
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

/** Never lets a test discover the developer's real user config or trust. */
function isolated(environment: Record<string, string> = {}): CliRunOptions {
  return { configuration: { homeDirectory: tempDirectory(), environment } };
}

function commandNamed(name: string) {
  const command = findCommand(name);
  if (command === undefined) throw new Error(`missing command ${name}`);
  return command;
}

describe("command table", () => {
  it("lists exactly the commands the help text documents", () => {
    const section = HELP_TEXT.slice(HELP_TEXT.indexOf("\nCommands:\n"), HELP_TEXT.indexOf("\nExit codes"));
    expect(section.length).toBeGreaterThan(0);
    const documented = new Set(
      [...section.matchAll(/^ {2}([a-z][a-z-]*)\b/gm)].map((match) => match[1]!),
    );
    const registered = new Set(commands.map((command) => command.name));
    expect([...registered].sort()).toEqual([...documented].sort());
  });

  it("registers each name once", () => {
    const names = commands.map((command) => command.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("declares which commands need a runnable surface, storage defaults, or neither", () => {
    expect(Object.fromEntries(commands.map((command) => [command.name, command.config.phase]))).toEqual({
      exec: "surface",
      tui: "surface",
      "app-server": "surface",
      thread: "stateful",
      gc: "stateful",
      doctor: "none",
      config: "none",
      protocol: "none",
      mcp: "none",
      auth: "none",
    });
  });

  it("does not resolve inherited object members as commands", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", ""]) {
      expect(findCommand(name)).toBeUndefined();
    }
    expect(findCommand(undefined)).toBeUndefined();
  });

  it("reports an unknown command with the stable message and exit code 2", async () => {
    for (const name of ["bogus", "constructor", "__proto__", "--provider"]) {
      const output = capture();
      expect(await runCli([name], output.io, "0.0.0")).toBe(2);
      expect(output.stderr()).toBe("Unknown argument. Run 'nexora --help' for usage.\n");
      expect(output.stdout()).toBe("");
    }
  });

  it("keeps --help and --version ahead of dispatch", async () => {
    const help = capture();
    expect(await runCli(["tui", "--help"], help.io, "9.9.9")).toBe(0);
    expect(help.stdout()).toBe(HELP_TEXT);
    const version = capture();
    expect(await runCli(["gc", "--version"], version.io, "9.9.9")).toBe(0);
    expect(version.stdout()).toBe("9.9.9\n");
  });
});

describe("prepareCommand", () => {
  it("hands a `none` command its arguments and options untouched", () => {
    const output = capture();
    const options = isolated();
    const args = ["status", "--json"];
    const prepared = prepareCommand(commandNamed("auth"), args, output.io, options);
    expect(prepared).toEqual({ ok: true, args, options });
    expect(prepared.ok && prepared.args).toBe(args);
    expect(prepared.ok && prepared.options).toBe(options);
  });

  it("adds the configured state directory for a stateful command only when none was given", () => {
    const output = capture();
    const environment = { NEXORA_STATE_DIR: path.join(tempDirectory(), "state") };
    const options = isolated(environment);

    const defaulted = prepareCommand(commandNamed("thread"), ["list"], output.io, options);
    expect(defaulted.ok && defaulted.args).toEqual(["list", "--state-dir", environment.NEXORA_STATE_DIR]);
    expect(defaulted.ok && defaulted.options.resolvedConfig).toBeDefined();

    const explicit = ["list", "--state-dir", "/somewhere/else"];
    const kept = prepareCommand(commandNamed("gc"), explicit, output.io, options);
    expect(kept.ok && kept.args).toBe(explicit);
  });

  it("leaves configuration flags in a stateful command's arguments instead of consuming them", () => {
    // thread and gc parse their own flags; a config flag must still reach them
    // (and be rejected there) rather than silently disappear.
    const output = capture();
    const prepared = prepareCommand(commandNamed("thread"), ["list", "--temperature", "0.2"], output.io, isolated());
    expect(prepared.ok && prepared.args.slice(0, 3)).toEqual(["list", "--temperature", "0.2"]);
  });

  it("strips configuration flags for a surface and folds the consents into the options", () => {
    const output = capture();
    const workspace = tempDirectory();
    const prepared = prepareCommand(
      commandNamed("tui"),
      ["--temperature", "0.2", "--allow-model-network", "--workspace", workspace],
      output.io,
      isolated(),
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.args).toEqual(["--workspace", workspace]);
    expect(prepared.options.allowModelNetwork).toBe(true);
    expect(prepared.options.allowMcpNetwork).toBe(false);
    expect(prepared.options.durabilityAcceptance).toBe(false);
    expect(prepared.options.resolvedConfig?.config.modelParameters).toMatchObject({ temperature: 0.2 });
  });

  it("lets a caller-supplied network override win over the configuration", () => {
    const output = capture();
    const prepared = prepareCommand(commandNamed("exec"), ["--fake", "hi"], output.io, { ...isolated(), allowModelNetwork: true });
    expect(prepared.ok && prepared.options.allowModelNetwork).toBe(true);
  });

  it("exits 2 with the configuration error code when preparation fails", () => {
    for (const name of ["exec", "tui", "app-server", "thread", "gc"]) {
      const output = capture();
      const prepared = prepareCommand(commandNamed(name), ["--temperature", "abc"], output.io, isolated());
      expect(prepared).toEqual({ ok: false, exitCode: 2 });
      expect(output.stderr()).toBe("CONFIG_INVALID\n");
    }
  });
});
