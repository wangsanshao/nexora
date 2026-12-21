import { describe, expect, it } from "vitest";

import {
  buildWelcomeLines,
  renderLogo,
  shortenHome,
  truncatePathMiddle,
} from "../../src/tui/banner.js";
import { displayWidth } from "../../src/tui/status.js";

const input = {
  version: "1.2.3",
  model: "deepseek-flash",
  provider: "deepseek",
  directory: "~/work/nexora",
  thread: "thread-tui-1",
  networkModel: true,
} as const;

describe("renderLogo", () => {
  it("picks the tier that fits the width", () => {
    expect(renderLogo(72)).toHaveLength(6);
    expect(renderLogo(40)).toHaveLength(5);
    expect(renderLogo(34)).toEqual([">_ nexora"]);
  });

  it("drops to the compact logo on a short terminal", () => {
    expect(renderLogo(72, 18)).toHaveLength(5);
    expect(renderLogo(72, 30)).toHaveLength(6);
  });

  it("never exceeds the width it was given", () => {
    for (const columns of [10, 34, 35, 51, 52, 60, 120]) {
      for (const line of renderLogo(columns)) {
        expect(displayWidth(line)).toBeLessThanOrEqual(Math.max(columns, 9));
      }
    }
  });
});

describe("shortenHome", () => {
  it("replaces the home prefix and leaves other paths alone", () => {
    expect(shortenHome("/Users/me/work/app", "/Users/me")).toBe("~/work/app");
    expect(shortenHome("/Users/me", "/Users/me")).toBe("~");
    expect(shortenHome("/Users/mebob/app", "/Users/me")).toBe("/Users/mebob/app");
    expect(shortenHome("/srv/app", undefined)).toBe("/srv/app");
  });
});

describe("truncatePathMiddle", () => {
  it("keeps the head and the leaf of a long path within the width", () => {
    const text = "/Users/someone/.paradev/worktrees/nexora/celestial-xylophone/packages/nexora";
    const out = truncatePathMiddle(text, 40);
    expect(displayWidth(out)).toBeLessThanOrEqual(40);
    expect(out).toContain("…");
    expect(out.endsWith("packages/nexora")).toBe(true);
    expect(truncatePathMiddle("short", 40)).toBe("short");
  });
});

describe("buildWelcomeLines", () => {
  it("describes the model, workspace, sandbox and network egress", () => {
    const lines = buildWelcomeLines({ ...input, columns: 72 });
    const text = [...lines.info, ...lines.tips].join("\n");
    expect(text).toContain("nexora v1.2.3");
    expect(text).toContain("deepseek-flash (deepseek)");
    expect(text).toContain("~/work/nexora");
    expect(text).toContain("thread-tui-1");
    expect(text).toContain("not an OS sandbox");
    expect(text).toContain("prompts and read files go to deepseek");
    expect(text).toContain("/model");
    expect(text).toContain("Ctrl+V");
    expect(text).toContain("/paste-image");
    expect(text).toContain("Ctrl+R");
  });

  it("omits the network row for an offline provider", () => {
    const lines = buildWelcomeLines({ ...input, networkModel: false, columns: 72 });
    expect(lines.info.join("\n")).not.toContain("network:");
  });

  it("keeps every row inside the card at any width", () => {
    for (const columns of [12, 30, 56, 72]) {
      const lines = buildWelcomeLines({ ...input, directory: `/${"很长的目录".repeat(12)}`, columns });
      for (const line of [...lines.info, ...lines.tips]) {
        expect(displayWidth(line)).toBeLessThanOrEqual(columns);
      }
    }
  });
});
