import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { discoverSkills, maximumScannedSkillEntries } from "../../../src/adapters/context/skill-directory.js";
import { maximumSkillFileBytes, maximumSkills } from "../../../src/application/context/skill.js";
import { cleanupCommandHomes, makeCommandHome, putCommandFile, type CommandHome } from "../../fixtures/command-home.js";

// The scan-limit test needs a skills root with more entries than the 2048-entry
// scan budget. Creating that many real files makes the test slow (20-45 s) under
// whole-repo parallel runs. The test only cares that the scan *reports* the
// limit, so the directory listing is stubbed: when enabled, `opendirSync` hands
// back a virtual directory of dotfiles (skipped without stat-ing). The real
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

function skillsRoot(fixture: CommandHome): string {
  return path.join(fixture.home, ".nexora", "skills");
}

function putSkill(fixture: CommandHome, name: string, content: string | Buffer): string {
  return putCommandFile(skillsRoot(fixture), `${name}/SKILL.md`, content);
}

const validSkill = (name: string, description: string) => [
  "---",
  `name: ${name}`,
  `description: ${description}`,
  "---",
  `body of ${name}`,
].join("\n");

describe("skill directory discovery (ADR-0052)", () => {
  it("returns no skills when the skills directory does not exist", () => {
    const fixture = makeCommandHome();
    expect(discoverSkills(fixture.home)).toEqual({ skills: [], skipped: [] });
  });

  it("returns no skills for an empty skills directory", () => {
    const fixture = makeCommandHome();
    mkdirSync(skillsRoot(fixture), { recursive: true, mode: 0o700 });
    expect(discoverSkills(fixture.home)).toEqual({ skills: [], skipped: [] });
  });

  it("returns no skills when the home cannot be resolved", () => {
    expect(discoverSkills("/does/not/exist/nexora-skill-home")).toEqual({ skills: [], skipped: [] });
  });

  it("discovers skills sorted by directory name", () => {
    const fixture = makeCommandHome();
    putSkill(fixture, "zeta", validSkill("zeta", "the last"));
    putSkill(fixture, "alpha", validSkill("alpha", "the first"));
    putSkill(fixture, "mid", "---\ndescription: no explicit name\n---\nbody");
    const { skills, skipped } = discoverSkills(fixture.home);
    expect(skipped).toEqual([]);
    expect(skills.map((skill) => skill.name)).toEqual(["alpha", "mid", "zeta"]);
    expect(skills[0]).toEqual({ name: "alpha", description: "the first", body: "body of alpha", enabled: true });
  });

  it("ignores a stray file directly in the skills root", () => {
    const fixture = makeCommandHome();
    putCommandFile(skillsRoot(fixture), "notes.txt", "not a skill");
    putSkill(fixture, "real", validSkill("real", "a real skill"));
    expect(discoverSkills(fixture.home).skills.map((skill) => skill.name)).toEqual(["real"]);
  });

  it("skips a skill directory without SKILL.md silently", () => {
    const fixture = makeCommandHome();
    mkdirSync(path.join(skillsRoot(fixture), "empty"), { recursive: true, mode: 0o700 });
    putSkill(fixture, "real", validSkill("real", "a real skill"));
    const { skills, skipped } = discoverSkills(fixture.home);
    expect(skills.map((skill) => skill.name)).toEqual(["real"]);
    expect(skipped).toEqual([]);
  });

  it("skips a skill over the file limit with too_large", () => {
    const fixture = makeCommandHome();
    putSkill(fixture, "big", `---\ndescription: d\n---\n${"x".repeat(maximumSkillFileBytes)}`);
    expect(discoverSkills(fixture.home).skipped).toEqual(["too_large"]);
  });

  it("skips a non-UTF-8 SKILL.md with not_utf8", () => {
    const fixture = makeCommandHome();
    putSkill(fixture, "bin", Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a]));
    expect(discoverSkills(fixture.home).skipped).toEqual(["not_utf8"]);
  });

  it("skips a skill with missing description", () => {
    const fixture = makeCommandHome();
    putSkill(fixture, "nodesc", "---\nname: nodesc\n---\nbody");
    expect(discoverSkills(fixture.home).skipped).toEqual(["missing_description"]);
  });

  it("discovers a disabled skill with enabled: false (not skipped)", () => {
    const fixture = makeCommandHome();
    putSkill(fixture, "off", "---\nname: off\ndescription: disabled skill\nenabled: false\n---\nbody");
    const { skills, skipped } = discoverSkills(fixture.home);
    expect(skipped).toEqual([]);
    expect(skills).toEqual([{ name: "off", description: "disabled skill", body: "body", enabled: false }]);
  });

  it("skips a skill whose enabled value is invalid with invalid_frontmatter", () => {
    const fixture = makeCommandHome();
    putSkill(fixture, "bad", "---\nname: bad\ndescription: d\nenabled: maybe\n---\nbody");
    expect(discoverSkills(fixture.home).skipped).toEqual(["invalid_frontmatter"]);
  });

  posixIt("skips a symlinked skill directory", () => {
    const fixture = makeCommandHome();
    mkdirSync(skillsRoot(fixture), { recursive: true, mode: 0o700 });
    const target = path.join(fixture.root, "target");
    mkdirSync(target, { recursive: true, mode: 0o700 });
    putCommandFile(target, "SKILL.md", validSkill("linked", "linked skill"));
    symlinkSync(target, path.join(skillsRoot(fixture), "linked"));
    const { skills, skipped } = discoverSkills(fixture.home);
    expect(skills).toEqual([]);
    expect(skipped).toEqual(["symlink_directory"]);
  });

  it("reports skill_limit_reached when there are more skills than the limit", () => {
    const fixture = makeCommandHome();
    const root = skillsRoot(fixture);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (let index = 0; index < maximumSkills + 1; index += 1) {
      const dir = path.join(root, `s${index}`);
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(path.join(dir, "SKILL.md"), validSkill(`s${index}`, `skill ${index}`));
    }
    const { skills, skipped } = discoverSkills(fixture.home);
    expect(skills.length).toBe(maximumSkills);
    expect(skipped).toContain("skill_limit_reached");
  }, 60_000);

  it("reports scan_limit_reached when the root has more entries than the scan budget", () => {
    const fixture = makeCommandHome();
    const root = skillsRoot(fixture);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    scanLimitStub.entries = maximumScannedSkillEntries + 1;
    scanLimitStub.enabled = true;
    try {
      expect(discoverSkills(fixture.home).skipped).toContain("scan_limit_reached");
    } finally {
      scanLimitStub.enabled = false;
    }
  });
});
