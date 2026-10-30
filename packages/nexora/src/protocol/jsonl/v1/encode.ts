import type { JsonlV1Event } from "./events.js";

/**
 * Encodes one `jsonl/v1` event as a single line without the trailing newline.
 * Key order follows the event literal, so golden fixtures stay byte-stable.
 */
export function encodeJsonlV1Event(event: JsonlV1Event): string {
  return JSON.stringify(event);
}
