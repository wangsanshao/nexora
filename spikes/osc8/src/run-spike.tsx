import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { Text, render as renderInk } from "ink";

// The three packages under test are transitive dependencies of `ink`, not
// direct deps of the workspace root, so pnpm keeps them in `ink`'s private
// scope (they are not hoisted to the root node_modules). To avoid adding new
// workspace dependencies (which would break `--frozen-lockfile`), this spike
// imports their exact installed versions straight from the pnpm store. These
// are the precise packages the render kernel actually loads:
//   - @alcalzone/ansi-tokenize@0.3.0  (ink's log-update.js re-tokenizes with it)
//   - string-width@8.2.2               (ink's output.js measures widths with it)
//   - strip-ansi@7.2.0 / ansi-regex@6.3.0 (string-width strips ANSI with these)
import { tokenize, styledCharsFromTokens, styledCharsToString } from "../../../node_modules/.pnpm/@alcalzone+ansi-tokenize@0.3.0/node_modules/@alcalzone/ansi-tokenize/build/index.js";
import stringWidth from "../../../node_modules/.pnpm/string-width@8.2.2/node_modules/string-width/index.js";
import stripAnsiReal from "../../../node_modules/.pnpm/strip-ansi@7.2.0/node_modules/strip-ansi/index.js";

const ESC = "\u001B";
const BEL = "\u0007";
const ST = `${ESC}\\`;

/** OSC 8 hyperlink: ESC]8;;URL BEL text ESC]8;; BEL */
const link = (url: string, text: string): string =>
  `${ESC}]8;;${url}${BEL}${text}${ESC}]8;;${BEL}`;

// ---------------------------------------------------------------------------
// (a) @alcalzone/ansi-tokenize: does tokenize() preserve OSC 8, or break it
//     apart / drop it / treat it as visible characters?
// ---------------------------------------------------------------------------
const oscVariants: ReadonlyArray<{ name: string; url: string; text: string; input: string }> = [
  {
    name: "BEL terminator",
    url: "https://example.com",
    text: "example",
    input: `${ESC}]8;;https://example.com${BEL}example${ESC}]8;;${BEL}`,
  },
  {
    name: "ST terminator (ESC \\)",
    url: "https://example.com",
    text: "example",
    input: `${ESC}]8;;https://example.com${ST}example${ESC}]8;;${ST}`,
  },
  {
    name: "with params (id=…)",
    url: "https://example.com",
    text: "example",
    input: `${ESC}]8;id=abc123;https://example.com${BEL}example${ESC}]8;;${BEL}`,
  },
  {
    name: "two adjacent links",
    url: "https://a.example",
    text: "aaa bbb",
    input: `${ESC}]8;;https://a.example${BEL}aaa${ESC}]8;;${BEL} ${ESC}]8;;https://b.example${BEL}bbb${ESC}]8;;${BEL}`,
  },
];

const ansiTokenizeReport = oscVariants.map((variant) => {
  const tokens = tokenize(variant.input);
  const styled = styledCharsFromTokens(tokens);
  const roundTrip = styledCharsToString(styled);

  // OSC 8 must never surface as a visible char token (its bytes would then be
  // drawn as garbage) nor be silently dropped (the URL / link must survive).
  const charTokens = tokens.filter((t) => t.type === "char");
  const ansiTokens = tokens.filter((t) => t.type === "ansi");
  const controlTokens = tokens.filter((t) => t.type === "control");

  const visibleChars = charTokens.map((t) => (t.type === "char" ? t.value : "")).join("");
  const oscSequenceLeakedToVisible = charTokens.some((t) =>
    t.type === "char" && (t.value.includes(ESC) || t.value.includes(BEL) || t.value.includes("]8;")),
  );
  const linkCodes = ansiTokens.filter((t) => t.type === "ansi" && t.code.startsWith(`${ESC}]8;`));

  // Round-trip: the reconstructed string must still render the same visible
  // text (ANSI stripped) and still carry the same URL in an OSC 8 opener.
  const visibleTextPreserved = stripAnsiReal(roundTrip) === stripAnsiReal(variant.input);
  const urlPreserved = roundTrip.includes(variant.url);
  const byteExact = roundTrip === variant.input;

  return {
    name: variant.name,
    tokens: { char: charTokens.length, ansi: ansiTokens.length, control: controlTokens.length },
    linkCodes: linkCodes.length,
    visibleChars,
    oscSequenceLeakedToVisible,
    visibleTextPreserved,
    urlPreserved,
    byteExact,
    roundTripHex: Buffer.from(roundTrip, "utf8").toString("hex"),
  };
});

// Assertions for (a).
for (const r of ansiTokenizeReport) {
  assert.equal(r.oscSequenceLeakedToVisible, false, `${r.name}: OSC 8 bytes leaked into visible chars`);
  assert.ok(r.linkCodes >= 1, `${r.name}: OSC 8 opener was not tokenized as an ansi link code`);
  assert.equal(r.visibleTextPreserved, true, `${r.name}: visible text changed after round-trip`);
  assert.equal(r.urlPreserved, true, `${r.name}: URL lost after round-trip`);
}

// ---------------------------------------------------------------------------
// (b) string-width / strip-ansi: is the OSC 8 control sequence counted as
//     printable width (which would mis-align wrap)?
// ---------------------------------------------------------------------------
const widthSamples: ReadonlyArray<{ name: string; input: string; expectedWidth: number }> = [
  { name: "BEL link", input: link("https://example.com", "example"), expectedWidth: 7 },
  { name: "ST link", input: `${ESC}]8;;https://example.com${ST}example${ESC}]8;;${ST}`, expectedWidth: 7 },
  { name: "CJK inside link", input: link("https://example.com", "你好"), expectedWidth: 4 },
  { name: "plain text (control)", input: "hello world", expectedWidth: 11 },
];

const widthReport = widthSamples.map((s) => ({
  name: s.name,
  measured: stringWidth(s.input),
  expected: s.expectedWidth,
  stripped: stripAnsiReal(s.input),
  strippedLength: stripAnsiReal(s.input).length,
}));

for (const s of widthSamples) {
  assert.equal(
    stringWidth(s.input),
    s.expectedWidth,
    `${s.name}: string-width counted OSC 8 into width (got ${stringWidth(s.input)}, want ${s.expectedWidth})`,
  );
  assert.equal(
    stripAnsiReal(s.input),
    stripAnsiReal(s.input).replace(ESC, ""),
    `${s.name}: strip-ansi left ESC bytes behind`,
  );
}

// ---------------------------------------------------------------------------
// (c) Does OSC 8 pass through the render kernel to stdout, under BOTH the
//     cell-diff path (NEXORA_TUI_CELL_DIFF=1, default) and the line-diff path
//     (NEXORA_TUI_CELL_DIFF=0)?
//
//     A minimal fake TTY drives a real Ink render with incremental rendering.
//     The raw byte stream is then checked two ways:
//       1. raw bytes carry the OSC 8 opener + closer and the URL;
//       2. the visible screen (rebuilt with an OSC 8-aware terminal emulator)
//          shows the link text and hides the URL.
//     We also run the CSI-only renderScreen() ported from
//     packages/nexora/test/tui/render-harness.ts to demonstrate its OSC 8 gap.
// ---------------------------------------------------------------------------

const PROTOCOL = new Set([
  "\u001B[?2004h", "\u001B[?2004l",
  "\u001B[?1049h", "\u001B[?1049l",
  "\u001B[?1006h\u001B[?1000h\u001B[?1002h",
  "\u001B[?1000l\u001B[?1002l\u001B[?1006l",
]);

class FakeStdout extends EventEmitter {
  columns = 80;
  rows = 24;
  isTTY = true;
  readonly frames: string[] = [];
  write(frame: string): boolean {
    if (PROTOCOL.has(frame)) return true;
    this.frames.push(String(frame));
    return true;
  }
}

class FakeStdin extends EventEmitter {
  isTTY = true;
  isRaw = false;
  setRawMode(enabled: boolean): this {
    this.isRaw = enabled;
    return this;
  }
  setEncoding(): void {}
  resume(): void {}
  pause(): void {}
  ref(): void {}
  unref(): void {}
  read(): string | null {
    return null;
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

/**
 * Port of `renderScreen` from packages/nexora/test/tui/render-harness.ts.
 * Handles only CSI sequences (cursor/erase/SGR) — it does NOT understand OSC,
 * so an OSC 8 opener's payload (`]8;;https://…`) leaks into the visible grid.
 */
function renderScreenCsiOnly(bytes: string): string {
  const grid: string[][] = [];
  let row = 0;
  let col = 0;
  const ensureRow = (r: number): void => {
    while (grid.length <= r) grid.push([]);
  };
  const put = (ch: string): void => {
    ensureRow(row);
    grid[row]![col] = ch;
    col += 1;
  };

  for (let i = 0; i < bytes.length; i += 1) {
    const ch = bytes[i]!;
    if (ch === "\u001b") {
      if (bytes[i + 1] === "[") {
        let j = i + 2;
        let params = "";
        while (j < bytes.length && /[0-9;?]/.test(bytes[j]!)) {
          params += bytes[j];
          j += 1;
        }
        const final = bytes[j];
        i = j;
        const nums = params.split(";").map((n) => Number.parseInt(n, 10) || 0);
        const n = nums[0] || 1;
        if (final === "A") row = Math.max(0, row - n);
        else if (final === "B") row += n;
        else if (final === "C") col += n;
        else if (final === "D") col = Math.max(0, col - n);
        else if (final === "G") col = n - 1;
        else if (final === "H" || final === "f") { row = (nums[0] || 1) - 1; col = (nums[1] || 1) - 1; }
        else if (final === "E") { row += 1; col = 0; }
        else if (final === "F") { row = Math.max(0, row - 1); col = 0; }
        else if (final === "K") {
          ensureRow(row);
          const kind = nums[0] || 0;
          if (kind === 0 || kind === 2) for (let c = kind === 2 ? 0 : col; c < grid[row]!.length; c += 1) grid[row]![c] = " ";
          else if (kind === 1) for (let c = 0; c <= col; c += 1) grid[row]![c] = " ";
        } else if (final === "J") {
          if ((nums[0] || 0) === 2) { grid.length = 0; row = 0; col = 0; }
        }
        // final === "m" | "h" | "l": ignored
      }
      continue;
    }
    if (ch === "\r") col = 0;
    else if (ch === "\n") { row += 1; col = 0; }
    else put(ch);
  }

  return grid
    .map((r) => r.map((c) => (c === undefined ? " " : c)).join("").replace(/\s+$/, ""))
    .join("\n");
}

/**
 * Same screen reconstruction, but OSC-aware: `ESC ]` … terminator (BEL / ST /
 * ESC \) is skipped entirely, so hyperlinks don't leak into the visible grid.
 */
function renderScreenWithOsc8(bytes: string): string {
  const grid: string[][] = [];
  let row = 0;
  let col = 0;
  const ensureRow = (r: number): void => {
    while (grid.length <= r) grid.push([]);
  };
  const put = (ch: string): void => {
    ensureRow(row);
    grid[row]![col] = ch;
    col += 1;
  };

  for (let i = 0; i < bytes.length; i += 1) {
    const ch = bytes[i]!;
    if (ch === "\u001b") {
      const next = bytes[i + 1];
      if (next === "]") {
        // OSC: skip to BEL (0x07), C1 ST (0x9C), or ESC backslash.
        let j = i + 2;
        while (j < bytes.length) {
          const c = bytes[j]!;
          if (c === "\u0007" || c === "\u009C") { i = j; break; }
          if (c === "\u001b" && bytes[j + 1] === "\\") { i = j + 1; break; }
          j += 1;
        }
        continue;
      }
      if (next === "[") {
        let j = i + 2;
        let params = "";
        while (j < bytes.length && /[0-9;?]/.test(bytes[j]!)) {
          params += bytes[j];
          j += 1;
        }
        const final = bytes[j];
        i = j;
        const nums = params.split(";").map((n) => Number.parseInt(n, 10) || 0);
        const n = nums[0] || 1;
        if (final === "A") row = Math.max(0, row - n);
        else if (final === "B") row += n;
        else if (final === "C") col += n;
        else if (final === "D") col = Math.max(0, col - n);
        else if (final === "G") col = n - 1;
        else if (final === "H" || final === "f") { row = (nums[0] || 1) - 1; col = (nums[1] || 1) - 1; }
        else if (final === "E") { row += 1; col = 0; }
        else if (final === "F") { row = Math.max(0, row - 1); col = 0; }
        else if (final === "K") {
          ensureRow(row);
          const kind = nums[0] || 0;
          if (kind === 0 || kind === 2) for (let c = kind === 2 ? 0 : col; c < grid[row]!.length; c += 1) grid[row]![c] = " ";
          else if (kind === 1) for (let c = 0; c <= col; c += 1) grid[row]![c] = " ";
        } else if (final === "J") {
          if ((nums[0] || 0) === 2) { grid.length = 0; row = 0; col = 0; }
        }
      }
      continue;
    }
    if (ch === "\r") col = 0;
    else if (ch === "\n") { row += 1; col = 0; }
    else put(ch);
  }

  return grid
    .map((r) => r.map((c) => (c === undefined ? " " : c)).join("").replace(/\s+$/, ""))
    .join("\n");
}

const RENDER_TEXT = `see ${link("https://example.com", "example")} and ${link("https://a.example", "another")} now`;

async function renderFrame(cellDiffEnabled: boolean): Promise<string> {
  if (cellDiffEnabled) delete process.env.NEXORA_TUI_CELL_DIFF;
  else process.env.NEXORA_TUI_CELL_DIFF = "0";

  const stdout = new FakeStdout();
  const stdin = new FakeStdin();
  const stderr = new FakeStdout();

  const instance = renderInk(<Text>{RENDER_TEXT}</Text>, {
    exitOnCtrlC: false,
    interactive: true,
    patchConsole: false,
    incrementalRendering: true,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
  });
  await instance.waitUntilRenderFlush();
  await flush();

  const raw = stdout.frames.join("");

  instance.unmount();
  await instance.waitUntilExit();
  instance.cleanup();

  delete process.env.NEXORA_TUI_CELL_DIFF;
  return raw;
}

const cellDiffRaw = await renderFrame(true);
const lineDiffRaw = await renderFrame(false);

function renderReport(label: string, raw: string) {
  const visibleViaStripAnsi = stripAnsiReal(raw);
  const screenCsiOnly = renderScreenCsiOnly(raw);
  const screenOsc8 = renderScreenWithOsc8(raw);

  return {
    label,
    // Pass-through: URL survives in an OSC 8 opener and the closer is present.
    hasUrl: raw.includes("https://example.com") && raw.includes("https://a.example"),
    hasOsc8Closer: raw.includes(`${ESC}]8;;`),
    // Visible text after stripping ANSI still shows the link text, not the URL.
    strippedShowsText: visibleViaStripAnsi.includes("example") && visibleViaStripAnsi.includes("another"),
    strippedHidesUrl: !visibleViaStripAnsi.includes("https://"),
    // CSI-only renderScreen leaks OSC payload; OSC 8-aware one does not.
    csiOnlyScreenHasOscLeak: screenCsiOnly.includes("]8;") || screenCsiOnly.includes("https://"),
    osc8Screen: screenOsc8,
    osc8ScreenHasOscLeak: screenOsc8.includes("]8;") || screenOsc8.includes("https://"),
  };
}

const cellDiffReport = renderReport("cell-diff (NEXORA_TUI_CELL_DIFF=1)", cellDiffRaw);
const lineDiffReport = renderReport("line-diff (NEXORA_TUI_CELL_DIFF=0)", lineDiffRaw);

// Assertions for (c): both paths must pass OSC 8 through intact.
for (const r of [cellDiffReport, lineDiffReport]) {
  assert.equal(r.hasUrl, true, `${r.label}: URL missing from raw stdout`);
  assert.equal(r.hasOsc8Closer, true, `${r.label}: OSC 8 closer missing from raw stdout`);
  assert.equal(r.strippedShowsText, true, `${r.label}: link text missing after strip-ansi`);
  assert.equal(r.strippedHidesUrl, true, `${r.label}: URL leaked into visible text`);
  assert.equal(r.osc8ScreenHasOscLeak, false, `${r.label}: OSC 8-aware screen still shows control bytes`);
}

console.log(JSON.stringify({
  node: process.version,
  packages: {
    "@alcalzone/ansi-tokenize": "0.3.0",
    "string-width": "8.2.2",
    "strip-ansi": "7.2.0",
    "ansi-regex": "6.3.0",
  },
  ansiTokenizeReport,
  widthReport,
  render: {
    cellDiffReport,
    lineDiffReport,
  },
  conclusion: {
    ansiTokenizeSupportsOsc8: ansiTokenizeReport.every((r) => r.linkCodes >= 1 && !r.oscSequenceLeakedToVisible),
    stringWidthIgnoresOsc8: widthReport.every((w) => w.measured === w.expected),
    osc8PassesThroughBothPaths: [cellDiffReport, lineDiffReport].every(
      (r) => r.hasUrl && r.hasOsc8Closer && r.strippedShowsText && r.strippedHidesUrl && !r.osc8ScreenHasOscLeak,
    ),
    renderHarnessRenderScreenNeedsOsc8Support: cellDiffReport.csiOnlyScreenHasOscLeak,
  },
}, null, 2));
