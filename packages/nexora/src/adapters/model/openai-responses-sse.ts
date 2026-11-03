import { deepFreeze } from "../../domain/json-value.js";
import type { ModelRequestLimits } from "../../ports/model-provider.js";

/** Raw SSE caps; derived from the neutral-event limits, never configured directly. */
export interface OpenAiRawLimits {
  readonly maxFrameBytes: number;
  readonly maxTotalBytes: number;
  readonly maxEvents: number;
}

export interface SseFrame {
  /** `event:` field. Informational only; semantics come from the JSON `type`. */
  readonly type: string | null;
  /** `data:` lines joined with `\n`, without the trailing newline. */
  readonly data: string;
  readonly id: string | null;
}

export type SseReadResult =
  | { readonly kind: "event"; readonly frame: SseFrame }
  | { readonly kind: "done" }
  | { readonly kind: "frame_too_large" }
  | { readonly kind: "total_bytes_exceeded" }
  | { readonly kind: "event_limit_exceeded" }
  | { readonly kind: "invalid_utf8" }
  | { readonly kind: "invalid_line" };

const lineFeed = 0x0a;
const carriageReturn = 0x0d;
const nul = 0x00;
const doneSentinel = "[DONE]";
const minFrameBytes = 64 * 1024;
const maxFrameBytesCeiling = 32 * 1024 * 1024;
const envelopeOverheadBytes = 16 * 1024;
const framingOverheadBytes = 4 * 1024;

/**
 * Derives raw stream caps from the neutral-event limits.
 *
 * A single raw frame may legitimately be much larger than one neutral event:
 * `response.completed` carries the whole `response.output[]` array, including
 * every encrypted reasoning payload. The factor is therefore a memory bound,
 * not a semantic one; the collector remains the authority on what an event may
 * contain. A frame beyond the cap can never produce an acceptable neutral
 * event, so failing early is always safe.
 */
export function deriveOpenAiRawLimits(limits: ModelRequestLimits): OpenAiRawLimits {
  const frameBudget =
    envelopeOverheadBytes +
    limits.maxTextBytes +
    limits.maxReasoningSummaryBytes +
    limits.maxToolArgumentsBytes +
    limits.maxOpaqueStateItems * limits.maxOpaqueStateBytes +
    framingOverheadBytes;
  return deepFreeze({
    maxFrameBytes: clamp(frameBudget, minFrameBytes, maxFrameBytesCeiling),
    maxTotalBytes: Math.min(limits.maxResponseBytes * 4 + minFrameBytes, Number.MAX_SAFE_INTEGER),
    maxEvents: Math.min(limits.maxEvents * 8 + 64, Number.MAX_SAFE_INTEGER),
  });
}

/**
 * Parses a server-sent event stream with hard byte and event caps.
 *
 * Terminators are `\n`, `\r\n` and a bare `\r`; none of them can appear inside
 * a UTF-8 multi-byte sequence, so scanning happens on raw bytes and decoding
 * happens per complete line. A trailing frame without a blank line is discarded
 * per the SSE specification, which leaves the caller to report `unexpected_eof`.
 */
export async function* readSseEvents(
  stream: AsyncIterable<Uint8Array>,
  limits: OpenAiRawLimits,
): AsyncGenerator<SseReadResult> {
  let totalBytes = 0;
  let frameBytes = 0;
  let lineBytes = 0;
  let lineChunks: Buffer[] = [];
  let dataLines: string[] = [];
  let eventType: string | null = null;
  let eventId: string | null = null;
  let pendingCarriageReturn = false;
  let eventCount = 0;

  const takeLine = (): Buffer => {
    const line = lineChunks.length === 1 ? lineChunks[0]! : Buffer.concat(lineChunks, lineBytes);
    lineChunks = [];
    lineBytes = 0;
    return line;
  };

  for await (const rawChunk of stream) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    totalBytes += chunk.length;
    if (totalBytes > limits.maxTotalBytes) {
      yield { kind: "total_bytes_exceeded" };
      return;
    }

    let cursor = 0;
    if (pendingCarriageReturn) {
      pendingCarriageReturn = false;
      if (chunk.length > 0 && chunk[0] === lineFeed) cursor = 1;
    }

    while (cursor < chunk.length) {
      let terminator = -1;
      for (let index = cursor; index < chunk.length; index += 1) {
        const byte = chunk[index];
        if (byte === lineFeed || byte === carriageReturn) {
          terminator = index;
          break;
        }
      }

      if (terminator === -1) {
        if (!appendLineSlice(chunk, cursor, chunk.length)) {
          yield { kind: "frame_too_large" };
          return;
        }
        frameBytes += chunk.length - cursor;
        cursor = chunk.length;
        break;
      }

      if (!appendLineSlice(chunk, cursor, terminator)) {
        yield { kind: "frame_too_large" };
        return;
      }
      frameBytes += terminator - cursor + 1;

      const isCarriageReturn = chunk[terminator] === carriageReturn;
      const nextCharIsLineFeed = isCarriageReturn && terminator + 1 < chunk.length && chunk[terminator + 1] === lineFeed;
      if (isCarriageReturn && terminator + 1 === chunk.length) pendingCarriageReturn = true;
      cursor = terminator + (nextCharIsLineFeed ? 2 : 1);
      if (nextCharIsLineFeed) frameBytes += 1;

      if (lineBytes === 0) {
        const completed = finishFrame({ dataLines, eventType, eventId });
        dataLines = [];
        eventType = null;
        eventId = null;
        frameBytes = 0;
        if (completed !== null) {
          eventCount += 1;
          if (eventCount > limits.maxEvents) {
            yield { kind: "event_limit_exceeded" };
            return;
          }
          if (completed.data === doneSentinel) {
            yield { kind: "done" };
            return;
          }
          yield { kind: "event", frame: completed };
        }
        continue;
      }

      const line = takeLine();
      if (line.includes(nul)) {
        yield { kind: "invalid_line" };
        return;
      }
      const text = decodeLine(line);
      if (text === null) {
        yield { kind: "invalid_utf8" };
        return;
      }
      const field = parseField(text);
      if (field === null) {
        yield { kind: "invalid_line" };
        return;
      }
      switch (field.name) {
        case "data":
          dataLines.push(field.value);
          break;
        case "event":
          eventType = field.value.length > 0 ? field.value : null;
          break;
        case "id":
          eventId = field.value.length > 0 ? field.value : null;
          break;
        default:
          break;
      }
    }
  }

  function appendLineSlice(source: Buffer, start: number, end: number): boolean {
    const length = end - start;
    if (length === 0) return true;
    if (lineBytes + length > limits.maxFrameBytes || frameBytes + length > limits.maxFrameBytes) {
      return false;
    }
    lineChunks.push(source.subarray(start, end));
    lineBytes += length;
    return true;
  }
}

function finishFrame(state: {
  readonly dataLines: readonly string[];
  readonly eventType: string | null;
  readonly eventId: string | null;
}): SseFrame | null {
  if (state.dataLines.length === 0) return null;
  return {
    type: state.eventType,
    data: state.dataLines.join("\n"),
    id: state.eventId,
  };
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function decodeLine(line: Buffer): string | null {
  try {
    // A complete line always ends on a UTF-8 boundary because terminators are
    // ASCII, so a stateless decode is enough and invalid bytes never degrade
    // into replacement characters inside tool arguments or opaque state.
    return utf8Decoder.decode(line);
  } catch {
    return null;
  }
}

function parseField(text: string): { readonly name: string; readonly value: string } | null {
  const separator = text.indexOf(":");
  // A field without a colon is a valid empty-valued field; only unknown names
  // reach the caller, which ignores them.
  if (separator === -1) return { name: text, value: "" };
  const name = text.slice(0, separator);
  let value = text.slice(separator + 1);
  if (value.startsWith(" ")) value = value.slice(1);
  return { name, value };
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}
