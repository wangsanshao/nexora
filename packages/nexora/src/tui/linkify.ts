/**
 * Link extraction for the TUI (ADR-0059 decision 4).
 *
 * Pure string functions with zero npm dependencies (ADR-0026). Results are
 * display-oriented segments so the surface can style links (accent +
 * underline) and wrap them in OSC 8 without re-parsing markdown. Only
 * http/https targets are reported as links, and any target carrying terminal
 * control characters is rejected outright.
 */

export type LinkSource = "url" | "markdown";

export interface LinkTextSegment {
  readonly kind: "text";
  readonly text: string;
}

export interface LinkAnchorSegment {
  readonly kind: "link";
  /** Visible text: the markdown label, or the URL itself for a bare URL. */
  readonly text: string;
  /** Target URL, guaranteed http/https without control characters. */
  readonly url: string;
  readonly source: LinkSource;
}

export type LinkifySegment = LinkTextSegment | LinkAnchorSegment;

export interface LinkMatch {
  /** Start offset in the source text. */
  readonly start: number;
  /** End offset in the source text (exclusive). */
  readonly end: number;
  /** Visible text (markdown label or bare URL). */
  readonly text: string;
  /** Target URL (the markdown target or the bare URL itself). */
  readonly url: string;
  readonly source: LinkSource;
}

const HTTP_SCHEME = /^https?:\/\//i;
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;
const WHITESPACE = /\s/;
const HTTP_PREFIX_AT = /https?:\/\//iy;
/** A bare URL must not be glued onto a preceding scheme, word or path. */
const URL_PREFIX_BLOCKER = /[\w:/@-]/;
const BARE_URL_STOP = /[\s<>"'`|]/;
const TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?", "'", '"', "*", "~"]);

const ESC = "\u001B";
const ST = `${ESC}\\`;
const OSC8_CLOSE = `${ESC}]8;;${ST}`;

function hasControl(value: string): boolean {
  return CONTROL_CHARS.test(value);
}

/**
 * Whether a URL is a well-formed http/https target with no whitespace or
 * terminal control characters (BEL, ESC, C1 ST/CSI, ...).
 */
export function isAllowedUrl(url: string): boolean {
  if (!HTTP_SCHEME.test(url)) return false;
  if (hasControl(url) || WHITESPACE.test(url)) return false;
  const rest = url.slice(url.indexOf("//") + 2);
  if (rest.length === 0) return false;
  if (rest[0] === "/" || rest[0] === "?" || rest[0] === "#") return false;
  return true;
}

/**
 * Wraps a link in an OSC 8 hyperlink using the ST terminator. Unsafe URLs or
 * labels containing control characters fall back to plain visible text so no
 * escape sequence can be smuggled through a link.
 */
export function wrapOsc8(url: string, text: string): string {
  if (!isAllowedUrl(url) || hasControl(text)) return text;
  return `${ESC}]8;;${url}${ST}${text}${OSC8_CLOSE}`;
}

function isBareUrlChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  return !BARE_URL_STOP.test(ch);
}

function countChar(value: string, end: number, target: string): number {
  let count = 0;
  for (let i = 0; i < end; i += 1) {
    if (value[i] === target) count += 1;
  }
  return count;
}

function trimTrailingUrl(value: string): string {
  let end = value.length;
  while (end > 0) {
    const ch = value[end - 1]!;
    if (TRAILING_PUNCTUATION.has(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ")" && countChar(value, end, ")") > countChar(value, end, "(")) {
      end -= 1;
      continue;
    }
    if (ch === "]" && countChar(value, end, "]") > countChar(value, end, "[")) {
      end -= 1;
      continue;
    }
    if (ch === "}" && countChar(value, end, "}") > countChar(value, end, "{")) {
      end -= 1;
      continue;
    }
    break;
  }
  return value.slice(0, end);
}

interface MarkdownCandidate {
  readonly end: number;
  readonly text: string;
  readonly url: string;
  readonly valid: boolean;
}

function parseMarkdownAt(text: string, start: number): MarkdownCandidate | null {
  if (text[start] !== "[") return null;
  let i = start + 1;
  while (i < text.length && text[i] !== "]") {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") return null;
    i += 1;
  }
  if (i >= text.length || text[i] !== "]") return null;
  const label = text.slice(start + 1, i);
  if (label.length === 0) return null;
  if (text[i + 1] !== "(") return null;
  const targetStart = i + 2;
  i = targetStart;
  let depth = 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") return null;
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) break;
    }
    i += 1;
  }
  if (i >= text.length || text[i] !== ")") return null;
  const end = i + 1;
  let target = text.slice(targetStart, i).trim();
  if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1).trim();
  const labelSafe = !hasControl(label);
  return { end, text: label, url: target, valid: labelSafe && isAllowedUrl(target) };
}

function matchHttpAt(text: string, index: number): number {
  HTTP_PREFIX_AT.lastIndex = index;
  const match = HTTP_PREFIX_AT.exec(text);
  return match === null ? 0 : match[0].length;
}

function collectBareMatch(text: string, start: number): LinkMatch | null {
  if (start > 0 && URL_PREFIX_BLOCKER.test(text[start - 1]!)) return null;
  let end = start + matchHttpAt(text, start);
  while (end < text.length && isBareUrlChar(text[end]!)) end += 1;
  const url = trimTrailingUrl(text.slice(start, end));
  if (url.length === 0 || !isAllowedUrl(url)) return null;
  return { start, end: start + url.length, text: url, url, source: "url" };
}

/**
 * Finds every bare http(s) URL and markdown `[label](http(s)://...)` link in
 * source order, with offsets into the source text. A structurally valid
 * markdown link with a disallowed target (javascript:, file:, control chars)
 * is consumed as plain text instead of being partially re-scanned.
 */
export function findLinks(text: string): readonly LinkMatch[] {
  const matches: LinkMatch[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "[") {
      const candidate = parseMarkdownAt(text, i);
      if (candidate !== null) {
        if (candidate.valid) {
          matches.push({
            start: i,
            end: candidate.end,
            text: candidate.text,
            url: candidate.url,
            source: "markdown",
          });
        }
        i = candidate.end;
        continue;
      }
    }
    const schemeLength = matchHttpAt(text, i);
    if (schemeLength > 0) {
      const match = collectBareMatch(text, i);
      if (match !== null) {
        matches.push(match);
        i = match.end;
        continue;
      }
    }
    i += 1;
  }
  return matches;
}

/**
 * Splits text into plain and link segments covering the visible output. A
 * markdown link collapses to its label; bare URLs keep the URL as the label.
 * Empty input yields no segments.
 */
export function linkify(text: string): readonly LinkifySegment[] {
  const matches = findLinks(text);
  if (matches.length === 0) return text.length === 0 ? [] : [{ kind: "text", text }];
  const segments: LinkifySegment[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) {
      segments.push({ kind: "text", text: text.slice(cursor, match.start) });
    }
    segments.push({
      kind: "link",
      text: match.text,
      url: match.url,
      source: match.source,
    });
    cursor = match.end;
  }
  if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) });
  return segments;
}
