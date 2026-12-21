import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { commands, findCommand, prepareCommand, type CliCommand } from "../../src/cli/command-table.js";
import { HELP_TEXT, formatCommandEntry, renderHelp } from "../../src/cli/help.js";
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
      commands: "none",
      auth: "none",
      update: "stateful",
    });
  });

  it("lists update and its --check mode, and includes them in --help", () => {
    const update = commandNamed("update");
    expect(update.help.entries.map((entry) => entry.label)).toEqual(["update", "update --check"]);
    expect(update.help.usage).toEqual(["update [--check] [--state-dir <path>]"]);
    expect(update.help.entries.find((entry) => entry.label === "update --check")!.text).toContain("Only report");
    expect(HELP_TEXT).toContain("nexora update [--check] [--state-dir <path>]");
    expect(HELP_TEXT).toContain("  update --check  Only report");
    expect(HELP_TEXT).toContain("Check npm for a newer version and install it globally");
  });

  it("defaults the state directory for update without consuming --check", () => {
    const output = capture();
    const environment = { NEXORA_STATE_DIR: path.join(tempDirectory(), "state") };
    const prepared = prepareCommand(commandNamed("update"), ["--check"], output.io, isolated(environment));
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.args).toEqual(["--check", "--state-dir", environment.NEXORA_STATE_DIR]);
    expect(prepared.options.resolvedConfig?.config.stateDir).toBe(environment.NEXORA_STATE_DIR);
  });

  it("lists mcp status, add, login and logout, and lets the mcp command own --config", () => {
    const mcp = commandNamed("mcp");
    expect(mcp.help.entries.map((entry) => entry.label)).toEqual(["mcp status --config <path>", "mcp add", "mcp login", "mcp logout"]);
    const login = mcp.help.entries.find((entry) => entry.label === "mcp login")!.text;
    for (const flag of ["<server>", "--allow-mcp-network", "--config <path>", "--no-open", "--callback-port <n>"]) expect(login).toContain(flag);
    expect(mcp.help.entries.find((entry) => entry.label === "mcp add")!.text).toContain("<name>");
    expect(mcp.help.entries.find((entry) => entry.label === "mcp logout")!.text).toContain("local only");
    expect(mcp.ownFlags).toEqual(["--config"]);
    expect(HELP_TEXT).toContain("mcp add");
    expect(HELP_TEXT).toContain("mcp login");
    expect(HELP_TEXT).toContain("mcp logout");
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

describe("generated help", () => {
  it("describes every command, using labels that start with its name", () => {
    for (const command of commands) {
      expect(command.help.entries.length, command.name).toBeGreaterThan(0);
      for (const entry of command.help.entries) {
        expect(entry.label.split(" ")[0], `${command.name}: ${entry.label}`).toBe(command.name);
        expect(entry.text.trim(), entry.label).not.toBe("");
      }
      for (const form of command.help.usage) expect(form.split(" ")[0], form).toBe(command.name);
    }
    const labels = commands.flatMap((command) => command.help.entries.map((entry) => entry.label));
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("puts every entry and usage form of every command into --help", () => {
    const lines = new Set(HELP_TEXT.split("\n"));
    for (const command of commands) {
      for (const entry of command.help.entries) expect(lines.has(formatCommandEntry(entry)), entry.label).toBe(true);
      for (const form of command.help.usage) expect(lines.has(`  nexora ${form}`), form).toBe(true);
    }
  });

  it("pads labels to one column and separates longer labels with two spaces", () => {
    expect(formatCommandEntry({ label: "gc", text: "Run" })).toBe("  gc              Run");
    expect(formatCommandEntry({ label: "exec --jsonl", text: "Stream" })).toBe("  exec --jsonl    Stream");
    expect(formatCommandEntry({ label: "thread resume", text: "Reopen" })).toBe("  thread resume   Reopen");
    // exactly the column width, and past it
    expect(formatCommandEntry({ label: "a".repeat(14), text: "x" })).toBe(`  ${"a".repeat(14)}  x`);
    expect(formatCommandEntry({ label: "protocol schema [jsonl|all]", text: "Print" })).toBe("  protocol schema [jsonl|all]  Print");
  });

  it("renders commands in table order and shows a command that is added", () => {
    const extra: CliCommand = {
      name: "zeta",
      config: { phase: "none" },
      help: { usage: ["zeta <thing>"], entries: [{ label: "zeta", text: "Does zeta things" }] },
      run: async () => 0,
    };
    const text = renderHelp([...commands, extra]);
    expect(text).toContain("  nexora zeta <thing>\n");
    expect(text).toContain("  zeta            Does zeta things\n");
    expect(text.indexOf("  gc              ")).toBeLessThan(text.indexOf("  zeta            "));
    expect(renderHelp(commands)).toBe(HELP_TEXT);
  });

  it("keeps the sections that are not about one command", () => {
    expect(HELP_TEXT.startsWith("Nexora Code\n\nUsage:\n  nexora [options]\n")).toBe(true);
    for (const heading of ["\nOptions:\n", "\nConfig:\n", "\nCommands:\n", "\nExit codes (candidate until 1.0):\n"]) {
      expect(HELP_TEXT).toContain(heading);
    }
    expect(HELP_TEXT.indexOf("\nCommands:\n")).toBeLessThan(HELP_TEXT.indexOf("--allow-apply-patch with --scripted-tool-call"));
    expect(HELP_TEXT.endsWith("a second Ctrl+C requests resource shutdown.\n")).toBe(true);
  });

  it("describes the durability acceptance flag by the detected tier, not only process crashes", () => {
    expect(HELP_TEXT).toContain("--accept-process-crash-durability  Acknowledge the durability tier detected for the state directory");
    expect(HELP_TEXT).toContain("os-crash covering power loss");
    expect(HELP_TEXT).not.toContain("only process crashes are covered");
    expect(HELP_TEXT).not.toContain("not OS crashes or power loss");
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

  it("folds the bypass flag from the CLI into the options, ignoring a caller-supplied value", () => {
    const output = capture();
    const workspace = tempDirectory();
    const prepared = prepareCommand(
      commandNamed("exec"),
      ["--dangerously-bypass-approvals", "--workspace", workspace, "--fake", "hi"],
      output.io,
      { ...isolated(), dangerouslyBypassApprovals: false },
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.args).not.toContain("--dangerously-bypass-approvals");
    expect(prepared.options.dangerouslyBypassApprovals).toBe(true);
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
