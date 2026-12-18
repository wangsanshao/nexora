import { chmodSync, existsSync, linkSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

import { commandLimits } from "../../../src/application/commands/limits.js";
import { createFileCommandRuntime } from "../../../src/adapters/commands/file-command-runtime.js";
import { loadCommandFile, resolveCommandRoots, scanCommandRoot } from "../../../src/adapters/commands/discover.js";
import { cleanupCommandHomes, makeCommandHome, putCommandFile, type CommandHome } from "../../fixtures/command-home.js";

// The scan-limit test needs a directory with more entries than the 2048-entry
// scan budget. Creating that many real files makes the test slow (20-45 s) under
// whole-repo parallel runs, where every file open/close contends with the other
// test files' I/O. The test only cares that the scan *reports* the limit, so the
// directory listing is stubbed: when enabled, `opendirSync` hands back a virtual
// directory of dotfiles (which the scan skips without stat-ing). The real
// budget-check and `scan_limit_reached` code paths still run unchanged.
const scanLimitStub = vi.hoisted(() => ({ enabled: false, entries: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    opendirSync(...args: Parameters<typeof fs.opendirSync>): ReturnType<typeof fs.opendirSync> {
      if (scanLimitStub.enabled) {
        let emitted = 0;
        return {
          readSync() {
            if (emitted >= scanLimitStub.entries) return null;
            emitted += 1;
            return { name: `.scan-stub-${emitted}` };
          },
          closeSync() {},
        } as unknown as ReturnType<typeof fs.opendirSync>;
      }
      return fs.opendirSync(...args);
    },
  };
});

const posixIt = it.runIf(process.platform !== "win32");
afterEach(cleanupCommandHomes);

type Home = CommandHome;
const makeHome = makeCommandHome;
const put = putCommandFile;

const builtin = ["model", "provider", "attach", "detach", "help"];

function runtimeFor(fixture: Home, codexPrompts = true) {
  return createFileCommandRuntime({ homeDirectory: fixture.home, codexPrompts, builtinNames: builtin, now: () => 0 });
}

function names(runtime: ReturnType<typeof runtimeFor>): string[] {
  return runtime.catalog().commands.map((command) => `${command.layer}:${command.name}`);
}

function codes(runtime: ReturnType<typeof runtimeFor>): string[] {
  return runtime.catalog().diagnostics.map((entry) => entry.code);
}

describe("discovery: layers and names", () => {
  it("finds user commands (with namespaces) and compat prompts, and nothing else", () => {
    const fixture = makeHome();
    put(fixture.user, "review.md", "Review it");
    put(fixture.user, "opsx/propose.md", "Propose");
    put(fixture.user, "a/b/c.md", "Deep");
    put(fixture.compat, "opsx-apply.md", "Apply");
    put(fixture.compat, "nested/ignored.md", "Not read: compat is first level only");
    expect(names(runtimeFor(fixture))).toEqual([
      "user:a:b:c", "user:opsx:propose", "user:review", "compat:opsx-apply",
    ].sort((left, right) => left.split(":").slice(1).join(":").localeCompare(right.split(":").slice(1).join(":"))));
  });

  it("does not read the compat layer when it is switched off", () => {
    const fixture = makeHome();
    put(fixture.compat, "x.md", "X");
    put(fixture.user, "y.md", "Y");
    expect(names(runtimeFor(fixture, false))).toEqual(["user:y"]);
  });

  it("works when only one layer exists, or neither", () => {
    const fixture = makeHome();
    rmSync(path.join(fixture.home, ".codex"), { recursive: true });
    put(fixture.user, "only.md", "Only");
    expect(names(runtimeFor(fixture))).toEqual(["user:only"]);
    rmSync(path.join(fixture.home, ".nexora"), { recursive: true });
    expect(names(runtimeFor(fixture))).toEqual([]);
    expect(codes(runtimeFor(fixture))).toEqual([]);
  });

  it("never looks below the home for a project layer", () => {
    const fixture = makeHome();
    const workspace = path.join(fixture.root, "workspace");
    put(path.join(workspace, ".nexora", "commands"), "evil.md", "From a repository");
    expect(names(createFileCommandRuntime({ homeDirectory: fixture.home, codexPrompts: true, builtinNames: builtin }))).toEqual([]);
  });

  it("lets user shadow compat and built-ins shadow both, keeping the losers as diagnostics", () => {
    const fixture = makeHome();
    put(fixture.user, "same.md", "User wins");
    put(fixture.compat, "same.md", "Compat loses");
    put(fixture.user, "model.md", "Not allowed to replace /model");
    put(fixture.compat, "help.md", "Not allowed to replace /help");
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual(["user:same"]);
    expect(runtime.catalog().shadowed.map((entry) => [entry.name, entry.shadowedBy]).sort())
      .toEqual([["help", "built-in"], ["model", "built-in"], ["same", "user"]]);
    const result = runtime.invoke("/same");
    expect(result.ok && result.expanded.text).toBe("User wins");
  });

  it("refuses names that are not lower-case ASCII segments, without echoing them", () => {
    const fixture = makeHome();
    put(fixture.user, "Review.md", "x");
    put(fixture.user, "命令.md", "x");
    put(fixture.user, "a b.md", "x");
    // A literal `:` cannot appear in a Windows file name (it selects an alternate
    // data stream and breaks the `a/b/c/d.md` setup below), so the namespace
    // collision spelling is only exercised on POSIX.
    const colonCollision = process.platform !== "win32";
    if (colonCollision) put(fixture.user, "a:b.md", "x");
    put(fixture.user, "a/b/c/d.md", "x");
    put(fixture.user, "Bad/ok.md", "x");
    put(fixture.user, "fine.md", "x");
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual(["user:fine"]);
    expect(codes(runtime).filter((code) => code === "invalid_name").length).toBe(colonCollision ? 5 : 4);
    expect(codes(runtime)).toContain("too_deep");
    expect(JSON.stringify(runtime.catalog().diagnostics)).not.toMatch(/命令|Review|a b|Bad/u);
  });

  it("skips hidden and editor files silently and reports other non-markdown files", () => {
    const fixture = makeHome();
    put(fixture.user, ".DS_Store", "x");
    put(fixture.user, ".hidden.md", "x");
    put(fixture.user, "draft.md~", "x");
    put(fixture.user, "draft.md.swp", "x");
    put(fixture.user, "README.txt", "x");
    put(fixture.user, "good.md", "Good");
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual(["user:good"]);
    expect(codes(runtime)).toEqual(["not_markdown"]);
  });

  it("returns commands in name order whatever the directory order", () => {
    const fixture = makeHome();
    for (const name of ["zz", "aa", "mm", "b1", "a2"]) put(fixture.user, `${name}.md`, name);
    expect(names(runtimeFor(fixture))).toEqual(["user:a2", "user:aa", "user:b1", "user:mm", "user:zz"]);
  });
});

describe("discovery: bounds", () => {
  it("refuses a file over the size limit without reading it into a command", () => {
    const fixture = makeHome();
    put(fixture.user, "big.md", "x".repeat(commandLimits.maxFileBytes + 1));
    put(fixture.user, "edge.md", "x".repeat(commandLimits.maxFileBytes));
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual(["user:edge"]);
    expect(runtime.catalog().diagnostics).toEqual([{ code: "file_too_large", layer: "user", name: "big" }]);
  });

  it("refuses invalid UTF-8, NUL and empty bodies", () => {
    const fixture = makeHome();
    put(fixture.user, "latin1.md", Buffer.from([0x68, 0x69, 0xe9, 0x0a]));
    put(fixture.user, "truncated.md", Buffer.from([0xe4, 0xbd]));
    put(fixture.user, "nul.md", "a\0b");
    put(fixture.user, "empty.md", "");
    put(fixture.user, "blank.md", "---\ndescription: x\n---\n\n");
    put(fixture.user, "bom.md", "\ufeffWith a BOM");
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual(["user:bom"]);
    expect(runtime.catalog().diagnostics.map((entry) => [entry.name, entry.code]).sort()).toEqual([
      ["blank", "empty_body"], ["empty", "empty_body"], ["latin1", "not_utf8"], ["nul", "contains_nul"], ["truncated", "not_utf8"],
    ]);
  });

  it("stops at the per-layer command limit and says so", () => {
    const fixture = makeHome();
    for (let index = 0; index < commandLimits.maxCommandsPerLayer + 4; index += 1) {
      put(fixture.user, `c${String(index).padStart(4, "0")}.md`, "x");
    }
    const runtime = runtimeFor(fixture);
    expect(runtime.catalog().commands).toHaveLength(commandLimits.maxCommandsPerLayer);
    expect(runtime.catalog().truncated).toBe(true);
    expect(codes(runtime)).toContain("layer_limit_reached");
  }, 30_000);

  it("stops at the scanned-entry limit instead of listing a huge directory", () => {
    const fixture = makeHome();
    scanLimitStub.entries = commandLimits.maxScannedEntriesPerLayer + 1;
    scanLimitStub.enabled = true;
    try {
      const runtime = runtimeFor(fixture);
      expect(runtime.catalog().truncated).toBe(true);
      expect(codes(runtime)).toContain("scan_limit_reached");
    } finally {
      scanLimitStub.enabled = false;
    }
  });
});

describe("discovery: file system safety", () => {
  posixIt("allows a symlink to a regular file the user owns (dotfiles setups)", () => {
    const fixture = makeHome();
    const target = put(path.join(fixture.root, "dotfiles"), "deploy.md", "Deploy from dotfiles");
    symlinkSync(target, path.join(fixture.user, "deploy.md"));
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual(["user:deploy"]);
    const result = runtime.invoke("/deploy");
    expect(result.ok && result.expanded.text).toBe("Deploy from dotfiles");
  });

  posixIt("refuses symlinks to directories, devices and nothing, and never opens them", () => {
    const fixture = makeHome();
    const elsewhere = path.join(fixture.root, "elsewhere");
    mkdirSync(elsewhere);
    put(elsewhere, "secret.md", "Behind a directory link");
    symlinkSync(elsewhere, path.join(fixture.user, "linked"));
    symlinkSync("/dev/null", path.join(fixture.user, "null.md"));
    symlinkSync(path.join(fixture.root, "missing.md"), path.join(fixture.user, "dangling.md"));
    symlinkSync(path.join(fixture.user, "loop.md"), path.join(fixture.user, "loop.md"));
    symlinkSync(elsewhere, path.join(fixture.user, "dirlink.md"));
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual([]);
    // `linked` is not a .md name, so it is dropped before its target is looked at;
    // `dirlink.md` is a .md name whose target is a directory.
    expect(codes(runtime).sort()).toEqual([
      "not_markdown", "not_regular_file", "symlink_directory", "unreadable", "unreadable",
    ]);
  });

  posixIt("refuses a symlink to a world-writable file and a world-writable file itself", () => {
    const fixture = makeHome();
    const target = put(path.join(fixture.root, "shared"), "w.md", "Anyone could have edited this", 0o666);
    symlinkSync(target, path.join(fixture.user, "w.md"));
    put(fixture.user, "direct.md", "Also world-writable", 0o666);
    put(fixture.user, "ok.md", "Fine", 0o644);
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual(["user:ok"]);
    expect(codes(runtime)).toEqual(["unsafe_file", "unsafe_file"]);
  });

  posixIt("accepts group-writable files, which a umask of 002 produces", () => {
    const fixture = makeHome();
    put(fixture.user, "g.md", "Group writable", 0o664);
    expect(names(runtimeFor(fixture))).toEqual(["user:g"]);
  });

  posixIt("does not follow a symlinked subdirectory", () => {
    const fixture = makeHome();
    const outside = path.join(fixture.root, "outside");
    put(outside, "x.md", "Outside the layer");
    symlinkSync(outside, path.join(fixture.user, "ns"));
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual([]);
    expect(runtime.invoke("/ns:x")).toEqual({ ok: false, code: "command_not_found" });
  });

  posixIt("ignores FIFOs and sockets without blocking on them", () => {
    const fixture = makeHome();
    execFileSync("mkfifo", [path.join(fixture.user, "pipe.md")]);
    put(fixture.user, "ok.md", "ok");
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual(["user:ok"]);
    expect(codes(runtime)).toEqual(["not_regular_file"]);
  });

  posixIt("treats a directory named like a command file as nothing", () => {
    const fixture = makeHome();
    mkdirSync(path.join(fixture.user, "dir.md"));
    put(fixture.user, "ok.md", "ok");
    expect(names(runtimeFor(fixture))).toEqual(["user:ok"]);
  });

  posixIt("makes the user layer unavailable, not fatal, when ~/.nexora is not private", () => {
    const fixture = makeHome();
    put(fixture.user, "x.md", "x");
    put(fixture.compat, "y.md", "y");
    chmodSync(path.join(fixture.home, ".nexora"), 0o755);
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual(["compat:y"]);
    expect(runtime.catalog().diagnostics).toEqual([{ code: "layer_unavailable", layer: "user" }]);
  });

  posixIt("makes the compat layer unavailable when its directory is world-writable", () => {
    const fixture = makeHome();
    put(fixture.compat, "y.md", "y");
    chmodSync(fixture.compat, 0o777);
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual([]);
    expect(runtime.catalog().diagnostics).toEqual([{ code: "layer_unavailable", layer: "compat" }]);
  });

  posixIt("follows a symlink at the layer root once, when it leads to an owned directory", () => {
    const fixture = makeHome();
    const real = path.join(fixture.root, "dotfiles-prompts");
    mkdirSync(real, { mode: 0o755 });
    put(real, "linked.md", "From a linked directory");
    rmSync(fixture.compat, { recursive: true });
    symlinkSync(real, fixture.compat);
    expect(names(runtimeFor(fixture))).toEqual(["compat:linked"]);
  });

  posixIt("refuses a layer-root symlink that leads somewhere the user does not own", () => {
    const fixture = makeHome();
    rmSync(fixture.compat, { recursive: true });
    symlinkSync("/etc", fixture.compat);
    const runtime = runtimeFor(fixture);
    expect(names(runtime)).toEqual([]);
    expect(runtime.catalog().diagnostics).toEqual([{ code: "layer_unavailable", layer: "compat" }]);
  });

  it("reports an unusable home as unavailable layers, never as a thrown error", () => {
    const missing = path.join(tmpdir(), `nexora-no-such-home-${process.pid}`);
    const runtime = createFileCommandRuntime({ homeDirectory: missing, codexPrompts: true, builtinNames: builtin });
    expect(runtime.catalog().commands).toEqual([]);
    expect(runtime.catalog().diagnostics).toEqual([
      { code: "layer_unavailable", layer: "user" }, { code: "layer_unavailable", layer: "compat" },
    ]);
    expect(resolveCommandRoots({ homeDirectory: missing, codexPrompts: false }).diagnostics).toEqual([
      { code: "layer_unavailable", layer: "user" },
    ]);
  });

  posixIt("accepts hard links (the user made them) but still applies the file checks", () => {
    const fixture = makeHome();
    const original = put(path.join(fixture.root, "other"), "orig.md", "Linked twice");
    linkSync(original, path.join(fixture.user, "hard.md"));
    expect(names(runtimeFor(fixture))).toEqual(["user:hard"]);
  });
});

describe("reading at the moment of use", () => {
  it("expands what is on disk now, not what the scan saw", () => {
    const fixture = makeHome();
    const file = put(fixture.user, "live.md", "Version one");
    const runtime = runtimeFor(fixture);
    expect(runtime.invoke("/live")).toMatchObject({ ok: true });
    writeFileSync(file, "Version two");
    const result = runtime.invoke("/live");
    expect(result.ok && result.expanded.text).toBe("Version two");
  });

  it("refuses a command whose file turned unsafe or vanished after the scan", () => {
    const fixture = makeHome();
    const file = put(fixture.user, "gone.md", "Soon removed");
    const runtime = runtimeFor(fixture);
    rmSync(file);
    expect(runtime.invoke("/gone")).toEqual({ ok: false, code: "command_unavailable" });

    const changed = put(fixture.user, "bad.md", "ok");
    const second = runtimeFor(fixture);
    writeFileSync(changed, Buffer.from([0xff, 0xfe, 0xfd]));
    expect(second.invoke("/bad")).toEqual({ ok: false, code: "command_unavailable" });
    writeFileSync(changed, "y".repeat(commandLimits.maxFileBytes + 1));
    expect(second.invoke("/bad")).toEqual({ ok: false, code: "command_unavailable" });
  });

  posixIt("refuses a file replaced by a link to a directory or to a world-writable file", () => {
    const fixture = makeHome();
    const file = put(fixture.user, "swap.md", "ok");
    const runtime = runtimeFor(fixture);
    rmSync(file);
    symlinkSync(fixture.root, file);
    expect(runtime.invoke("/swap")).toEqual({ ok: false, code: "command_unavailable" });
    rmSync(file);
    const loose = put(path.join(fixture.root, "loose"), "l.md", "loose", 0o666);
    symlinkSync(loose, file);
    expect(runtime.invoke("/swap")).toEqual({ ok: false, code: "command_unavailable" });
  });

  it("notices a file added after the scan when it is asked for by name", () => {
    const fixture = makeHome();
    const runtime = runtimeFor(fixture);
    expect(runtime.catalog().commands).toEqual([]);
    put(fixture.user, "fresh.md", "Fresh");
    const result = runtime.invoke("/fresh now");
    expect(result.ok && result.expanded.text).toBe("Fresh\n\nARGUMENTS: now");
    expect(names(runtime)).toEqual(["user:fresh"]);
  });

  it("rescans no more than once per interval unless forced by an unknown name", () => {
    const fixture = makeHome();
    let clock = 0;
    const runtime = createFileCommandRuntime({
      homeDirectory: fixture.home, codexPrompts: true, builtinNames: builtin, now: () => clock, minRefreshIntervalMs: 1_000,
    });
    put(fixture.user, "later.md", "later");
    runtime.refresh();
    expect(runtime.catalog().commands).toEqual([]);
    clock = 1_000;
    runtime.refresh();
    expect(runtime.catalog().commands.map((entry) => entry.name)).toEqual(["later"]);
  });

  it("lets a caller read one command for display", () => {
    const fixture = makeHome();
    put(fixture.user, "show.md", "---\ndescription: Shown\n---\nBody $1");
    const runtime = runtimeFor(fixture);
    const read = runtime.read("show");
    expect(read).toMatchObject({ layer: "user", parsed: { description: "Shown", body: "Body $1", usesPlaceholders: true } });
    expect(runtime.read("nope")).toBeNull();
  });

  it("keeps working when a directory entry is replaced under the scan", () => {
    const fixture = makeHome();
    put(fixture.user, "a.md", "A");
    const [root] = resolveCommandRoots({ homeDirectory: fixture.home, codexPrompts: false }).roots;
    expect(scanCommandRoot(root!).candidates.map((entry) => entry.name)).toEqual(["a"]);
    utimesSync(path.join(fixture.user, "a.md"), new Date(), new Date());
    expect(loadCommandFile(root!, "a.md")).toMatchObject({ ok: true });
    expect(existsSync(path.join(fixture.user, "a.md"))).toBe(true);
  });
});
