/**
 * Visual tokens for the TUI.
 *
 * Colour is a rendering detail, never the only carrier of meaning: every tone is
 * also expressed by a prefix or a symbol, and when the terminal cannot take
 * colour the theme falls back to plain text. The palette is deliberately small
 * and semantic so the surface stays readable rather than decoration.
 */
import type { TuiEntryKind } from "./transcript.js";

export type TuiTone = "accent" | "muted" | "success" | "warning" | "danger" | "plain";

export interface TuiTheme {
  /** False when the terminal cannot take colour (NO_COLOR, dumb term, pipe). */
  readonly color: boolean;
  readonly tone: Readonly<Record<TuiEntryKind, TuiTone>> & {
    readonly header: TuiTone;
    readonly chrome: TuiTone;
    readonly notice: TuiTone;
    readonly approval: TuiTone;
  };
  readonly bold: Readonly<Record<TuiEntryKind, boolean>>;
}

const tones: TuiTheme["tone"] = Object.freeze({
  user: "accent",
  agent: "plain",
  reasoning: "muted",
  tool_call: "warning",
  header: "accent",
  chrome: "muted",
  notice: "danger",
  approval: "warning",
});

const bold: TuiTheme["bold"] = Object.freeze({
  user: false,
  agent: false,
  reasoning: false,
  tool_call: true,
});

/**
 * `NO_COLOR` wins over everything, then `FORCE_COLOR`, then the TTY check.
 * A dumb terminal is treated like a pipe: escape sequences would be noise.
 */
export function isColorEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
  isTTY: boolean = process.stdout.isTTY === true,
): boolean {
  const noColor = env["NO_COLOR"];
  if (noColor !== undefined && noColor !== "") return false;
  const force = env["FORCE_COLOR"];
  if (force !== undefined && force !== "" && force !== "0") return true;
  if ((env["TERM"] ?? "") === "dumb") return false;
  return isTTY;
}

export function createTheme(
  options: { readonly env?: Readonly<Record<string, string | undefined>>; readonly isTTY?: boolean } = {},
): TuiTheme {
  return Object.freeze({
    color: isColorEnabled(options.env ?? process.env, options.isTTY ?? process.stdout.isTTY === true),
    tone: tones,
    bold,
  });
}

/** Diff lines carry their own sign, so colour only reinforces it. */
const fileHeaderPattern = / \(\+\d+ -\d+\)$/;

export function diffTone(line: string): TuiTone {
  if (line.startsWith("+") && !line.startsWith("+++")) return "success";
  if (line.startsWith("-") && !line.startsWith("---")) return "danger";
  if (line.startsWith("@@")) return "accent";
  if (fileHeaderPattern.test(line)) return "accent";
  return "muted";
}

/** Advances as frames arrive; no timer, so an idle surface does not repaint. */
export function runningFrame(tick: number): string {
  const frames = ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"];
  return frames[Math.abs(tick) % frames.length]!;
}
