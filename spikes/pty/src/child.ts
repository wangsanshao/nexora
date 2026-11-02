/**
 * Minimal terminal client for the PTY spike.
 *
 * It does not use Ink: the spike only verifies that a real pseudo-terminal can
 * set the window size, deliver SIGWINCH, hand raw key bytes to the child, and
 * see the child's exit code and cursor sequences.
 */
const hideCursor = "\u001b[?25l";
const showCursor = "\u001b[?25h";

function write(text: string): void {
  process.stdout.write(text);
}

function reportFrame(): void {
  const columns = process.stdout.columns ?? 0;
  const rows = process.stdout.rows ?? 0;
  write(
    `FRAME ${JSON.stringify({
      isTTY: process.stdout.isTTY === true,
      columns,
      rows,
      raw: process.stdin.isRaw === true,
    })}\n`,
  );
  write(`${"-".repeat(Math.max(0, columns - 1))}\n`);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  write(`STDIO_NOT_TTY stdin=${process.stdin.isTTY === true} stdout=${process.stdout.isTTY === true}\n`);
}

write(hideCursor);
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.resume();
reportFrame();

process.stdout.on("resize", () => {
  reportFrame();
});

process.stdin.on("data", (chunk: Buffer) => {
  for (const byte of chunk) {
    if (byte === 0x03) {
      write(showCursor);
      process.exit(130);
    }
    write(`KEY:${byte.toString(16).padStart(2, "0")}\n`);
  }
});

process.on("exit", () => {
  write(showCursor);
});
