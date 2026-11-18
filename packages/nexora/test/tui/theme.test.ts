import { describe, expect, it } from "vitest";

import { createTheme, diffTone, isColorEnabled, runningFrame } from "../../src/tui/theme.js";
import {
  defaultStatusLine,
  formatStatusItems,
  formatUsageBar,
  usageBarTone,
  type TuiStatusInput,
  type TuiUsageView,
} from "../../src/tui/status.js";

function usage(overrides: Partial<TuiUsageView> = {}): TuiUsageView {
  return {
    modelName: "deepseek-flash",
    estimatedTokens: 20_000,
    availableTokens: 100_000,
    compactAtRatio: 0.8,
    compaction: null,
    exact: null,
    ...overrides,
  };
}

describe("TUI theme capabilities", () => {
  it("lets NO_COLOR win, then FORCE_COLOR, then the TTY check", () => {
    expect(isColorEnabled({ NO_COLOR: "1", FORCE_COLOR: "1" }, true)).toBe(false);
    expect(isColorEnabled({ FORCE_COLOR: "1" }, false)).toBe(true);
    expect(isColorEnabled({ FORCE_COLOR: "0" }, true)).toBe(true);
    expect(isColorEnabled({ TERM: "dumb", FORCE_COLOR: "1" }, true)).toBe(true);
    expect(isColorEnabled({ TERM: "dumb" }, true)).toBe(false);
    expect(isColorEnabled({}, false)).toBe(false);
    expect(isColorEnabled({}, true)).toBe(true);
    // An empty NO_COLOR is not a request to disable colour (per no-color.org).
    expect(isColorEnabled({ NO_COLOR: "" }, true)).toBe(true);
  });

  it("builds a theme whose tones stay separate from the bold decision", () => {
    const theme = createTheme({ env: {}, isTTY: false });
    expect(theme.color).toBe(false);
    expect(theme.tone).toMatchObject({
      user: "accent",
      agent: "plain",
      reasoning: "muted",
      tool_call: "warning",
      notice: "danger",
      approval: "warning",
    });
    expect(theme.bold.tool_call).toBe(true);
    expect(Object.isFrozen(theme)).toBe(true);
  });

  it("classifies diff lines by their own sign", () => {
    expect(diffTone("+added")).toBe("success");
    expect(diffTone("-removed")).toBe("danger");
    expect(diffTone("@@ -1 +1 @@")).toBe("accent");
    expect(diffTone("+++ b/file")).toBe("muted");
    expect(diffTone("--- a/file")).toBe("muted");
    expect(diffTone(" context")).toBe("muted");
    expect(diffTone("src/a.ts (+2 -2)")).toBe("accent");
    expect(diffTone("⋮")).toBe("muted");
  });

  it("advances the spinner frame without a timer", () => {
    expect(runningFrame(0)).not.toBe(runningFrame(1));
    expect(runningFrame(8)).toBe(runningFrame(0));
    expect(runningFrame(-1)).toBe(runningFrame(1));
  });
});

describe("context pressure bar", () => {
  it("fills proportionally and always prints the percentage", () => {
    expect(formatUsageBar(usage())).toBe("▰▰▱▱▱▱▱▱▱▱ 20%");
    expect(formatUsageBar(usage({ estimatedTokens: 100_000 }))).toBe("▰▰▰▰▰▰▰▰▰▰ 100%");
    expect(formatUsageBar(usage({ estimatedTokens: 0 }))).toBe("▱▱▱▱▱▱▱▱▱▱ 0%");
    // Over-reported usage clamps instead of overflowing the row.
    expect(formatUsageBar(usage({ estimatedTokens: 500_000 }))).toBe("▰▰▰▰▰▰▰▰▰▰ 100%");
  });

  it("returns nothing when the window is unknown", () => {
    expect(formatUsageBar(usage({ estimatedTokens: null }))).toBeNull();
    expect(formatUsageBar(usage({ availableTokens: null }))).toBeNull();
    expect(formatUsageBar(usage({ availableTokens: 0 }))).toBeNull();
  });

  it("warns before the compaction threshold and turns danger at it", () => {
    expect(usageBarTone(usage({ estimatedTokens: 20_000 }))).toBe("accent");
    expect(usageBarTone(usage({ estimatedTokens: 65_000 }))).toBe("warning");
    expect(usageBarTone(usage({ estimatedTokens: 80_000 }))).toBe("danger");
    expect(usageBarTone(usage({ compactAtRatio: null, estimatedTokens: 90_000 }))).toBe("danger");
  });

});

describe("composable status line", () => {
  function input(overrides: Partial<TuiStatusInput> = {}): TuiStatusInput {
    return {
      running: false,
      frame: 0,
      model: { provider: "deepseek", id: "deepseek-flash" },
      status: "completed",
      durabilityTier: "process-crash",
      projection: true,
      threadId: "thread-1",
      usage: usage({ exact: { inputTokens: 1_200, outputTokens: 300, totalTokens: 1_500, cachedInputTokens: null, reasoningOutputTokens: null, serviceTier: null } }),
      ...overrides,
    };
  }

  it("keeps the historical two-item default", () => {
    expect(defaultStatusLine).toEqual(["run-state", "model"]);
    expect(formatStatusItems(defaultStatusLine, input())).toEqual(["ready", "deepseek-flash"]);
  });

  it("renders every item it is asked for", () => {
    expect(formatStatusItems([
      "run-state", "model", "provider", "context-used", "context-window-size",
      "used-tokens", "input-tokens", "output-tokens", "status", "durability", "projection", "thread-id",
    ], input())).toEqual([
      "ready", "deepseek-flash", "deepseek", "20%", "100.0k",
      "1.5k", "in 1.2k", "out 300", "completed", "durability:process-crash", "projection:on", "thread-1",
    ]);
  });

  it("drops an item whose value is not known yet", () => {
    const cold = input({ usage: usage({ estimatedTokens: null, availableTokens: null, exact: null }) });
    expect(formatStatusItems(["model", "context-used", "used-tokens", "context-window-size"], cold))
      .toEqual(["deepseek-flash"]);
  });

  it("marks the running state with a spinner frame", () => {
    expect(formatStatusItems(["run-state"], input({ running: true, frame: 3 }))).toEqual(["⢿ running"]);
  });
});
