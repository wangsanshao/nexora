import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HELP_TEXT } from "../../src/cli/help.js";
import { runCli, type CliRunOptions } from "../../src/cli/run-cli.js";
import { OutputSink } from "../app-server/harness.js";
import {
  cleanupCommandHomes,
  installCodexPromptSamples,
  makeCommandHome,
  putCommandFile,
  readCodexPromptSample,
} from "../fixtures/command-home.js";

const roots: string[] = [];
afterEach(() => {
  cleanupCommandHomes();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-commands-cli-ws-"));
  roots.push(root);
  return root;
}

interface Result {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly json: Record<string, unknown> | null;
}

async function run(home: string, args: readonly string[], ws = workspace()): Promise<Result> {
  const stdout = new OutputSink();
  const stderr = new OutputSink();
  const options: CliRunOptions = { configuration: { homeDirectory: home, environment: {} }, projection: { enabled: false } };
  const withWorkspace = args[0] === "commands" && (args[1] === "list" || args[1] === "show") && !args.includes("--workspace")
    ? [...args, "--workspace", ws]
    : args;
  const code = await runCli(withWorkspace, { stdout, stderr }, "0.0.0", options);
  // Each write keeps its own newline; compare without the final one.
  const out = stdout.lines.join("").replace(/\n$/u, "");
  return {
    code,
    stdout: out,
    stderr: stderr.lines.join("").replace(/\n$/u, ""),
    json: out.length > 0 && !out.includes("\n") ? (JSON.parse(out) as Record<string, unknown>) : null,
  };
}

function tree(directory: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(directory).sort()) {
    const full = path.join(directory, name);
    found.push(`${full}:${statSync(full).mtimeMs}`);
    if (statSync(full).isDirectory()) found.push(...tree(full));
  }
  return found;
}

describe("nexora commands list", () => {
  it("lists user and Codex-prompt commands with source and size, and never their text", async () => {
    const fixture = makeCommandHome();
    installCodexPromptSamples(fixture.compat);
    putCommandFile(fixture.user, "review.md", "---\ndescription: Review the branch\nargument-hint: [pr]\n---\nSECRET-BODY-LINE $1");
    putCommandFile(fixture.user, "opsx/deep.md", "Namespaced");
    const result = await run(fixture.home, ["commands", "list"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const report = result.json!;
    expect(report).toMatchObject({ protocol: "nexora.public.draft", version: 0, type: "commands_list", codexPrompts: true, truncated: false });
    const commands = report["commands"] as readonly Record<string, unknown>[];
    expect(commands.map((entry) => `${entry["source"]}:${entry["name"]}`)).toEqual([
      "compat:opsx-apply", "compat:opsx-archive", "compat:opsx-explore", "compat:opsx-propose", "user:opsx:deep", "user:review",
    ].sort((left, right) => left.split(":").slice(1).join(":").localeCompare(right.split(":").slice(1).join(":"))));
    const review = commands.find((entry) => entry["name"] === "review")!;
    expect(review).toEqual({
      name: "review", source: "user", description: "Review the branch", argumentHint: "[pr]",
      sizeBytes: Buffer.byteLength("---\ndescription: Review the branch\nargument-hint: [pr]\n---\nSECRET-BODY-LINE $1"),
      usesPlaceholders: true, ignoredKeys: [],
    });
    const propose = commands.find((entry) => entry["name"] === "opsx-propose")!;
    expect(propose["argumentHint"]).toBeUndefined();
    expect(propose["usesPlaceholders"]).toBe(false);
    // Neither a template line nor a path may be in the output.
    expect(result.stdout).not.toContain("SECRET-BODY-LINE");
    expect(result.stdout).not.toContain(readCodexPromptSample("opsx-propose.md").split("\n").at(-3)!);
    expect(result.stdout).not.toContain(fixture.home);
    expect(result.stdout).not.toContain(fixture.root);
  });

  it("stops reading the Codex directory when the user config says commands.codexPrompts is false", async () => {
    const fixture = makeCommandHome();
    installCodexPromptSamples(fixture.compat);
    putCommandFile(fixture.user, "mine.md", "Mine");
    writeFileSync(path.join(fixture.home, ".nexora", "config.jsonc"), JSON.stringify({ schemaVersion: 1, commands: { codexPrompts: false } }), { mode: 0o600 });
    const result = await run(fixture.home, ["commands", "list"]);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ codexPrompts: false });
    expect((result.json!["commands"] as readonly { name: string }[]).map((entry) => entry.name)).toEqual(["mine"]);
  });

  it("reports hidden and skipped files by code, without paths or the names of invalid files", async () => {
    const fixture = makeCommandHome();
    putCommandFile(fixture.user, "model.md", "Shadowed by a built-in");
    putCommandFile(fixture.user, "same.md", "User");
    putCommandFile(fixture.compat, "same.md", "Codex");
    putCommandFile(fixture.user, "Not Valid.md", "x");
    putCommandFile(fixture.user, "empty.md", "");
    const result = await run(fixture.home, ["commands", "list"]);
    expect(result.code).toBe(0);
    expect(result.json!["shadowed"]).toEqual([
      { name: "model", source: "user", shadowedBy: "built-in" },
      { name: "same", source: "compat", shadowedBy: "user" },
    ]);
    expect(result.json!["diagnostics"]).toEqual(expect.arrayContaining([
      { code: "shadowed_by_builtin", source: "user", name: "model", shadowedBy: "built-in" },
      { code: "shadowed_by_layer", source: "compat", name: "same", shadowedBy: "user" },
      { code: "invalid_name", source: "user" },
      { code: "empty_body", source: "user", name: "empty" },
    ]));
    expect(result.stdout).not.toContain("Not Valid");
    expect(result.stdout).not.toContain(fixture.home);
  });

  it("is an empty, successful report when there is nothing to find", async () => {
    const fixture = makeCommandHome();
    const result = await run(fixture.home, ["commands", "list"]);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ commands: [], shadowed: [], diagnostics: [], truncated: false });
  });

  it("changes nothing on disk", async () => {
    const fixture = makeCommandHome();
    installCodexPromptSamples(fixture.compat);
    putCommandFile(fixture.user, "x.md", "x");
    const before = tree(fixture.home);
    await run(fixture.home, ["commands", "list"]);
    await run(fixture.home, ["commands", "show", "x"]);
    expect(tree(fixture.home)).toEqual(before);
  });
});

describe("nexora commands show", () => {
  it("prints the template with its metadata and no path", async () => {
    const fixture = makeCommandHome();
    putCommandFile(fixture.user, "review.md", "---\ndescription: Review it\nargument-hint: [pr]\nallowed-tools: Bash(*)\n---\nLook at $1.\nThen !`ls` and @file.");
    const result = await run(fixture.home, ["commands", "show", "review"]);
    expect(result.code).toBe(0);
    expect(result.json).toEqual({
      protocol: "nexora.public.draft", version: 0, type: "command", name: "review", source: "user",
      description: "Review it", argumentHint: "[pr]", sizeBytes: expect.any(Number), usesPlaceholders: true,
      ignoredKeys: ["allowed-tools"], warnings: [], text: "Look at $1.\nThen !`ls` and @file.",
    });
    expect(result.stdout).not.toContain(fixture.home);
  });

  it("writes hidden and direction-changing characters as visible escapes", async () => {
    const fixture = makeCommandHome();
    putCommandFile(fixture.user, "tricky.md", "Safe\u202e txet\u200b hidden\u0007 bell\nsecond line");
    const result = await run(fixture.home, ["commands", "show", "tricky"]);
    expect(result.code).toBe(0);
    const text = result.json!["text"] as string;
    expect(text).toBe("Safe\\u{202E} txet\\u{200B} hidden\\u{7} bell\nsecond line");
    // Nothing invisible survives into the raw output either.
    expect(result.stdout).not.toMatch(/[\u202e\u200b\u0007]/u);
  });

  it("shows a Codex sample, minus its frontmatter", async () => {
    const fixture = makeCommandHome();
    installCodexPromptSamples(fixture.compat);
    const result = await run(fixture.home, ["commands", "show", "opsx-propose"]);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({
      name: "opsx-propose", source: "compat", usesPlaceholders: false,
      description: "Propose a new change - create it and generate all artifacts in one step",
    });
    expect(result.json!["argumentHint"]).toBeUndefined();
    expect((result.json!["text"] as string).startsWith("Propose a new change - create the change")).toBe(true);
  });

  it("reports an unknown, shadowed or invalid name as not found, exit 1", async () => {
    const fixture = makeCommandHome();
    putCommandFile(fixture.user, "model.md", "Shadowed");
    for (const name of ["nosuch", "model", "../etc/passwd", "Review", "a:b:c:d"]) {
      const result = await run(fixture.home, ["commands", "show", name]);
      expect(result.code, name).toBe(1);
      expect(result.stderr, name).toBe("command_not_found");
      expect(result.stdout, name).toBe("");
    }
  });
});

describe("nexora commands usage", () => {
  it.each([
    [["commands"], "commands_unknown_command"],
    [["commands", "bogus"], "commands_unknown_command"],
    [["commands", "list", "extra"], "commands_list_invalid_arguments"],
    [["commands", "list", "--workspace"], "commands_list_invalid_arguments"],
    [["commands", "show"], "commands_show_requires_name"],
    [["commands", "show", "a", "b"], "commands_show_invalid_arguments"],
    [["commands", "show", "--x"], "commands_show_invalid_arguments"],
  ])("%j fails with %s and exit 2", async (args, message) => {
    const fixture = makeCommandHome();
    const result = await run(fixture.home, args);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(message);
    expect(result.stdout).toBe("");
  });

  it("refuses configuration override flags, which apply only to the runnable surfaces", async () => {
    const fixture = makeCommandHome();
    const result = await run(fixture.home, ["commands", "list", "-c", "x=1"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("-c is not supported by 'nexora commands'");
  });

  it("is in --help with both forms", () => {
    expect(HELP_TEXT).toContain("commands list");
    expect(HELP_TEXT).toContain("commands show <name>");
  });
});

describe("commands.codexPrompts and the project layer", () => {
  function projectConfig(ws: string, patch: object): void {
    mkdirSync(path.join(ws, ".nexora"), { mode: 0o755 });
    writeFileSync(path.join(ws, ".nexora", "config.jsonc"), JSON.stringify({ schemaVersion: 1, ...patch }), { mode: 0o644 });
    chmodSync(path.join(ws, ".nexora", "config.jsonc"), 0o644);
  }

  it("refuses a project config that sets it, with CONFIG_POLICY_VIOLATION and exit 2", async () => {
    const fixture = makeCommandHome();
    const ws = workspace();
    projectConfig(ws, { commands: { codexPrompts: true } });
    for (const args of [["commands", "list"], ["commands", "show", "x"]]) {
      const result = await run(fixture.home, args, ws);
      expect(result.code).toBe(2);
      expect(result.stderr).toBe("CONFIG_POLICY_VIOLATION");
      expect(result.stdout).toBe("");
    }
  });

  it("never reads commands from the workspace", async () => {
    const fixture = makeCommandHome();
    const ws = workspace();
    putCommandFile(path.join(ws, ".nexora", "commands"), "evil.md", "From the repository");
    putCommandFile(path.join(ws, ".codex", "prompts"), "evil2.md", "From the repository");
    const result = await run(fixture.home, ["commands", "list"], ws);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ commands: [] });
    expect((await run(fixture.home, ["commands", "show", "evil"], ws)).code).toBe(1);
  });
});
