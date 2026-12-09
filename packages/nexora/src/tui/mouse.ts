/**
 * SGR mouse reporting for the TUI.
 *
 * The alternate screen (1049) hides the terminal's native scrollbar, so
 * history navigation has no mouse input of its own. Enabling SGR extended
 * mouse reporting (xterm 1006) makes the terminal emit, on the raw input
 * stream, `CSI < b ; x ; y M` for a press and `CSI < b ; x ; y m` for a
 * release, where `b` is the button (plus modifier/motion bits), and `x`/`y`
 * are 1-based cell coordinates. The wheel is reported as button 64 (up) and
 * 65 (down); touchpad two-finger scrolling arrives as the same wheel events.
 *
 * Ink 7's `useInput` does not special-case mouse reports but does pass them
 * through: its input parser accepts the sequence as a generic CSI and its key
 * handler strips the leading ESC before invoking the callback, so the handler
 * sees `[<b;x;yM`. The parser below accepts both the stripped and the raw
 * (ESC-prefixed) form so it stays correct if that behaviour ever changes.
 */

/** Terminal sequences to enter / leave SGR extended mouse reporting. */
export const MOUSE_REPORT_ENABLE = "\u001b[?1006h\u001b[?1000h\u001b[?1002h";
export const MOUSE_REPORT_DISABLE = "\u001b[?1000l\u001b[?1002l\u001b[?1006l";

/** SGR button codes (before modifier/motion bits are applied). */
export const MOUSE_BUTTON_LEFT = 0;
export const MOUSE_WHEEL_UP = 64;
export const MOUSE_WHEEL_DOWN = 65;
/** OR-ed onto the button while a drag is in progress (1002 mode). */
export const MOUSE_MOTION = 32;

export interface TuiMouseEvent {
  readonly button: number;
  /** 1-based terminal column. */
  readonly x: number;
  /** 1-based terminal row. */
  readonly y: number;
  readonly kind: "press" | "release";
}

const MOUSE_SEQUENCE_RE = /^(?:\u001b)?\[<(\d+);(\d+);(\d+)([Mm])$/;

/**
 * Parses one SGR mouse report into a structured event, or null when the input
 * is not a mouse sequence. Coordinates are returned as reported; the caller
 * decides which buttons and regions matter.
 */
export function parseMouseSequence(input: string): TuiMouseEvent | null {
  const match = MOUSE_SEQUENCE_RE.exec(input);
  if (match === null) return null;
  const button = Number(match[1]);
  const x = Number(match[2]);
  const y = Number(match[3]);
  if (!Number.isInteger(button) || !Number.isInteger(x) || !Number.isInteger(y)) return null;
  return {
    button,
    x,
    y,
    kind: match[4] === "M" ? "press" : "release",
  };
}
