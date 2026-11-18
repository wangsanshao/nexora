import { describe, expect, it } from "vitest";

import { buildCommandCatalog, emptyCommandCatalog, findCommand, type CommandCandidate, type CommandLayer } from "../../../src/application/commands/catalog.js";
import { invokeCommand, parseCommandInvocation } from "../../../src/application/commands/invoke.js";
import { commandLimits } from "../../../src/application/commands/limits.js";
import { parseCommandFile, type ParsedCommandFile } from "../../../src/application/commands/parse.js";

function candidate(layer: CommandLayer, name: string, body = `body of ${name}`): CommandCandidate {
  const result = parseCommandFile(body);
  if (!result.ok) throw new Error(result.code);
  return { ...result.value, layer, name, sourceBytes: body.length };
}

const builtin = ["model", "attach", "detach", "help", "provider"];

describe("buildCommandCatalog", () => {
  it("lists commands sorted by name regardless of discovery order", () => {
    const catalog = buildCommandCatalog({ builtinNames: builtin, candidates: [candidate("user", "zeta"), candidate("compat", "alpha"), candidate("user", "mid")] });
    expect(catalog.commands.map((entry) => entry.name)).toEqual(["alpha", "mid", "zeta"]);
    expect(catalog.shadowed).toEqual([]);
    expect(catalog.diagnostics).toEqual([]);
    expect(catalog.truncated).toBe(false);
  });

  it("lets built-ins win and keeps the loser as a diagnostic", () => {
    const catalog = buildCommandCatalog({ builtinNames: builtin, candidates: [candidate("user", "model"), candidate("compat", "help"), candidate("user", "ok")] });
    expect(catalog.commands.map((entry) => entry.name)).toEqual(["ok"]);
    expect(catalog.shadowed.map((entry) => [entry.name, entry.layer, entry.shadowedBy])).toEqual([
      ["model", "user", "built-in"],
      ["help", "compat", "built-in"],
    ]);
    expect(catalog.diagnostics).toEqual([
      { code: "shadowed_by_builtin", layer: "user", name: "model", shadowedBy: "built-in" },
      { code: "shadowed_by_builtin", layer: "compat", name: "help", shadowedBy: "built-in" },
    ]);
  });

  it("prefers user over compat over project for the same name", () => {
    const orders: CommandCandidate[][] = [
      [candidate("project", "x"), candidate("compat", "x"), candidate("user", "x")],
      [candidate("user", "x"), candidate("compat", "x"), candidate("project", "x")],
      [candidate("compat", "x"), candidate("project", "x"), candidate("user", "x")],
    ];
    for (const candidates of orders) {
      const catalog = buildCommandCatalog({ builtinNames: builtin, candidates });
      expect(catalog.commands.map((entry) => entry.layer)).toEqual(["user"]);
      expect(catalog.shadowed.map((entry) => [entry.layer, entry.shadowedBy]).sort()).toEqual([["compat", "user"], ["project", "user"]]);
    }
    const catalog = buildCommandCatalog({ builtinNames: builtin, candidates: [candidate("project", "y"), candidate("compat", "y")] });
    expect(catalog.commands[0]?.layer).toBe("compat");
    expect(catalog.shadowed[0]).toMatchObject({ layer: "project", shadowedBy: "compat" });
  });

  it("passes discovery diagnostics through and marks scan limits as truncation", () => {
    const catalog = buildCommandCatalog({
      builtinNames: builtin,
      candidates: [],
      discoveryDiagnostics: [{ code: "scan_limit_reached", layer: "user" }, { code: "invalid_name", layer: "compat" }],
    });
    expect(catalog.truncated).toBe(true);
    expect(catalog.diagnostics.map((entry) => entry.code)).toEqual(["scan_limit_reached", "invalid_name"]);
  });

  it("stops at the total command limit", () => {
    const many = Array.from({ length: commandLimits.maxCommandsTotal + 5 }, (_value, index) => candidate("user", `c${String(index).padStart(4, "0")}`));
    const catalog = buildCommandCatalog({ builtinNames: builtin, candidates: many });
    expect(catalog.commands).toHaveLength(commandLimits.maxCommandsTotal);
    expect(catalog.truncated).toBe(true);
    expect(catalog.diagnostics.map((entry) => entry.code)).toContain("total_limit_reached");
  });

  it("bounds the diagnostics it returns", () => {
    const noisy = Array.from({ length: 200 }, () => ({ code: "invalid_name" as const, layer: "user" as const }));
    const catalog = buildCommandCatalog({ builtinNames: builtin, candidates: [], discoveryDiagnostics: noisy });
    expect(catalog.diagnostics).toHaveLength(commandLimits.maxDiagnostics);
    expect(catalog.diagnostics.at(-1)?.code).toBe("diagnostics_truncated");
  });

  it("returns frozen data", () => {
    const catalog = buildCommandCatalog({ builtinNames: builtin, candidates: [candidate("user", "a")] });
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog.commands)).toBe(true);
    expect(Object.isFrozen(emptyCommandCatalog)).toBe(true);
  });

  it("finds a command by exact name only", () => {
    const catalog = buildCommandCatalog({ builtinNames: builtin, candidates: [candidate("user", "review"), candidate("user", "review-pr")] });
    expect(findCommand(catalog, "review")?.name).toBe("review");
    expect(findCommand(catalog, "rev")).toBeUndefined();
    expect(findCommand(catalog, "Review")).toBeUndefined();
  });
});

describe("parseCommandInvocation", () => {
  it.each([
    ["/review", { name: "review", argumentText: "" }],
    ["/review   ", { name: "review", argumentText: "" }],
    ["  /review pr 12  ", { name: "review", argumentText: "pr 12" }],
    ["/opsx:propose add dark mode", { name: "opsx:propose", argumentText: "add dark mode" }],
    ["/a\tb", { name: "a", argumentText: "b" }],
    ["/", { name: "", argumentText: "" }],
    ["/x \"q r\"", { name: "x", argumentText: "\"q r\"" }],
  ])("%j", (text, expected) => {
    expect(parseCommandInvocation(text)).toEqual(expected);
  });

  it.each(["", "review", " review /x", "hello /x"])("%j is not an invocation", (text) => {
    expect(parseCommandInvocation(text)).toBeNull();
  });
});

describe("invokeCommand", () => {
  const catalog = buildCommandCatalog({
    builtinNames: builtin,
    candidates: [candidate("user", "greet", "Hi $1"), candidate("compat", "plain", "Do it")],
  });
  const loadFrom = (bodies: Record<string, string>) => ({ name }: { readonly name: string }): ParsedCommandFile | null => {
    const body = bodies[name];
    if (body === undefined) return null;
    const result = parseCommandFile(body);
    return result.ok ? result.value : null;
  };

  it("expands the freshly loaded body, not the scanned one", () => {
    const result = invokeCommand(catalog, "/greet Ada", loadFrom({ greet: "Hello $1, welcome" }));
    expect(result).toMatchObject({ ok: true, name: "greet", layer: "user" });
    if (result.ok) expect(result.expanded.text).toBe("Hello Ada, welcome");
  });

  it("appends arguments for a template without placeholders", () => {
    const result = invokeCommand(catalog, "/plain make it so", loadFrom({ plain: "Do it" }));
    expect(result.ok && result.expanded.text).toBe("Do it\n\nARGUMENTS: make it so");
    expect(result.ok && result.expanded.appendedArguments).toBe(true);
  });

  it("fails with stable codes", () => {
    const load = loadFrom({ greet: "Hi $1", plain: "x" });
    expect(invokeCommand(catalog, "/nope", load)).toEqual({ ok: false, code: "command_not_found" });
    expect(invokeCommand(catalog, "/Greet", load)).toEqual({ ok: false, code: "command_not_found" });
    expect(invokeCommand(catalog, "/model", load)).toEqual({ ok: false, code: "command_not_found" });
    expect(invokeCommand(catalog, "not a command", load)).toEqual({ ok: false, code: "command_not_found" });
    expect(invokeCommand(catalog, "/greet", loadFrom({}))).toEqual({ ok: false, code: "command_unavailable" });
    expect(invokeCommand(catalog, "/greet \"x", load)).toEqual({ ok: false, code: "command_args_unterminated_quote" });
    expect(invokeCommand(catalog, `/greet ${"a".repeat(9000)}`, load)).toEqual({ ok: false, code: "command_args_too_large" });
    expect(invokeCommand(catalog, "/greet x", loadFrom({ greet: "y".repeat(70_000) }))).toEqual({ ok: false, code: "command_expansion_too_large" });
  });

  it("does not look up names that are not valid command names", () => {
    const calls: string[] = [];
    const load = ({ name }: { readonly name: string }): ParsedCommandFile | null => { calls.push(name); return null; };
    invokeCommand(catalog, "/../../etc/passwd", load);
    invokeCommand(catalog, "/a\u202eb", load);
    expect(calls).toEqual([]);
  });

  it("returns only text and provenance: no policy, config or execution surface", () => {
    const result = invokeCommand(catalog, "/plain x", loadFrom({ plain: "---\nallowed-tools: Bash(*)\nmodel: x\n---\nDo it" }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result).sort()).toEqual(["expanded", "layer", "name", "ok"]);
    expect(Object.keys(result.expanded).sort()).toEqual(
      ["appendedArguments", "emptyPlaceholders", "expandedBytes", "text", "unusedArguments"],
    );
    expect(result.expanded.text).not.toContain("allowed-tools");
  });
});
