/**
 * Startup banner content. Pure strings only: the Ink layer decides colour and
 * borders, so this stays testable without a terminal and every row can be
 * measured by display width before it reaches a frame.
 */
import { displayWidth, truncateToColumns } from "./status.js";

const bigLogo: readonly string[] = Object.freeze([
  "███╗   ██╗███████╗██╗  ██╗ ██████╗ ██████╗  █████╗ ",
  "████╗  ██║██╔════╝╚██╗██╔╝██╔═══██╗██╔══██╗██╔══██╗",
  "██╔██╗ ██║█████╗   ╚███╔╝ ██║   ██║██████╔╝███████║",
  "██║╚██╗██║██╔══╝   ██╔██╗ ██║   ██║██╔══██╗██╔══██║",
  "██║ ╚████║███████╗██╔╝ ██╗╚██████╔╝██║  ██║██║  ██║",
  "╚═╝  ╚═══╝╚══════╝╚═╝  ╚═╝ ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═╝",
]);

/** Five rows of plain full blocks: legible at a glance, 35 columns wide. */
const midLogo: readonly string[] = Object.freeze([
  "█   █ █████ █   █  ███  ████   ███ ",
  "██  █ █     █   █ █   █ █   █ █   █",
  "█ █ █ ████   ███  █   █ ████  █████",
  "█  ██ █     █   █ █   █ █  █  █   █",
  "█   █ █████ █   █  ███  █   █ █   █",
]);

const textLogo: readonly string[] = Object.freeze([">_ nexora"]);

/** Widths below which the next smaller logo is used (inner card width). */
export const bigLogoMinColumns = 52;
export const midLogoMinColumns = 35;

/** Rows a terminal needs before the tall logo is worth its height. */
export const bigLogoMinRows = 24;

/**
 * Picks the largest logo that fits `columns` (the width available inside the
 * card). A short terminal drops to the mid tier so the composer stays
 * visible below the card.
 */
export function renderLogo(columns: number, rows?: number): readonly string[] {
  const tall = rows === undefined || rows >= bigLogoMinRows;
  if (tall && columns >= bigLogoMinColumns) return bigLogo;
  if (columns >= midLogoMinColumns) return midLogo;
  return textLogo;
}

export interface WelcomeInput {
  readonly version: string;
  readonly model: string;
  readonly provider: string;
  readonly directory: string;
  readonly thread: string;
  /** True when prompts and workspace content leave the machine for a model. */
  readonly networkModel: boolean;
  /** Inner width of the card, in terminal columns. */
  readonly columns: number;
  readonly rows?: number;
}

export interface WelcomeLines {
  readonly logo: readonly string[];
  readonly info: readonly string[];
  readonly tips: readonly string[];
}

/** `/Users/me/work/app` becomes `~/work/app` when it sits under the home directory. */
export function shortenHome(directory: string, home: string | undefined): string {
  if (home === undefined || home.length === 0) return directory;
  if (directory === home) return "~";
  const prefix = home.endsWith("/") ? home : `${home}/`;
  return directory.startsWith(prefix) ? `~/${directory.slice(prefix.length)}` : directory;
}

/** Keeps the head and the tail of a long path; the leaf is the useful part. */
export function truncatePathMiddle(text: string, columns: number): string {
  if (displayWidth(text) <= columns) return text;
  if (columns <= 3) return truncateToColumns(text, columns);
  const tailBudget = Math.floor((columns - 1) * 0.65);
  const headBudget = columns - 1 - tailBudget;
  const characters = [...text];
  let head = "";
  let headWidth = 0;
  for (const character of characters) {
    const next = headWidth + displayWidth(character);
    if (next > headBudget) break;
    head += character;
    headWidth = next;
  }
  let tail = "";
  let tailWidth = 0;
  for (const character of characters.toReversed()) {
    const next = tailWidth + displayWidth(character);
    if (next > tailBudget) break;
    tail = character + tail;
    tailWidth = next;
  }
  return `${head}…${tail}`;
}

export function buildWelcomeLines(input: WelcomeInput): WelcomeLines {
  const width = Math.max(1, Math.floor(input.columns));
  // Paths and ids keep their tail when shortened; prose just ends with an ellipsis.
  const labelled = (label: string, value: string, middle = false): string => {
    const prefix = `${label.padEnd(11)}`;
    const room = Math.max(1, width - prefix.length);
    return `${prefix}${middle ? truncatePathMiddle(value, room) : truncateToColumns(value, room)}`;
  };
  const info = [
    truncateToColumns(`nexora v${input.version}`, width),
    truncateToColumns(labelled("model:", `${input.model} (${input.provider})`), width),
    truncateToColumns(labelled("directory:", input.directory, true), width),
    truncateToColumns(labelled("thread:", input.thread, true), width),
    truncateToColumns(labelled("sandbox:", "none - policy and approval, not an OS sandbox"), width),
    ...(input.networkModel
      ? [truncateToColumns(labelled("network:", `prompts and read files go to ${input.provider} (billed)`), width)]
      : []),
  ];
  const tips = [
    truncateToColumns("/model            switch model", width),
    truncateToColumns("/attach <path>    add an image", width),
    truncateToColumns("Ctrl+V            paste clipboard image (/paste-image)", width),
    truncateToColumns("Ctrl+R            resume a thread", width),
    truncateToColumns("Ctrl+C            interrupt / quit", width),
  ];
  return { logo: renderLogo(width, input.rows), info, tips };
}
