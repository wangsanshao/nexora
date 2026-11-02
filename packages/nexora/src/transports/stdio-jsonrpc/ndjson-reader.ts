import { appServerLimits } from "../../protocol/app-server/experimental.js";

export type NdjsonLine =
  | { readonly kind: "line"; readonly text: string }
  /** The line exceeded the byte cap; the caller must close the connection. */
  | { readonly kind: "too_long" };

/**
 * Splits an NDJSON stream into lines with a hard byte cap.
 *
 * Decoding happens per buffered chunk, so a multi-byte character split across
 * chunks still decodes correctly, and `\r\n` is normalized.
 */
export async function* readNdjsonLines(
  stream: AsyncIterable<Buffer | string>,
  maxLineBytes: number = appServerLimits.maxLineBytes,
): AsyncGenerator<NdjsonLine> {
  const newline = 0x0a;
  let buffer = Buffer.alloc(0);
  for await (const chunk of stream) {
    buffer = buffer.length === 0 ? Buffer.from(chunk as Buffer | string) : Buffer.concat([buffer, Buffer.from(chunk as Buffer | string)]);
    let index = buffer.indexOf(newline);
    while (index >= 0) {
      const line = buffer.subarray(0, index);
      buffer = buffer.subarray(index + 1);
      if (line.length > maxLineBytes) {
        yield { kind: "too_long" };
        return;
      }
      const text = line.toString("utf8").replace(/\r$/, "");
      if (text.length > 0) yield { kind: "line", text };
      index = buffer.indexOf(newline);
    }
    if (buffer.length > maxLineBytes) {
      yield { kind: "too_long" };
      return;
    }
  }
  if (buffer.length > 0) {
    if (buffer.length > maxLineBytes) {
      yield { kind: "too_long" };
      return;
    }
    const text = buffer.toString("utf8").replace(/\r$/, "");
    if (text.length > 0) yield { kind: "line", text };
  }
}
