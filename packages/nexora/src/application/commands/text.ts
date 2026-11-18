/**
 * Text hygiene shared by command metadata and the read-only views.
 *
 * Command files are author-controlled text that ends up in a terminal, so
 * anything that can hide or reorder what a reader sees is removed from short
 * metadata and made visible in full-text views.
 */

/**
 * Characters that are invisible or reorder text: C0/C1 controls, DEL, soft
 * hyphen, Arabic letter mark, zero-width and bidi controls, word joiners,
 * BOM and the interlinear annotation marks.
 */
// eslint-disable-next-line no-control-regex
const invisiblePattern = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/gu;

/** One display line: invisible characters removed, whitespace collapsed, bounded by code points. */
export function sanitizeDisplayText(text: string, maxChars: number): string {
  const collapsed = text
    .replace(/[\t\n\r\u2028\u2029]/gu, " ")
    .replace(invisiblePattern, "")
    .replace(/\s+/gu, " ")
    .trim();
  const characters = Array.from(collapsed);
  if (characters.length <= maxChars) return collapsed;
  return `${characters.slice(0, Math.max(0, maxChars - 1)).join("").trimEnd()}…`;
}

/**
 * Full text for a reviewer: every hidden character becomes a visible
 * `\u{XXXX}` escape so what is read is what the model receives. Newlines and
 * tabs stay because they are structure, not disguise.
 */
export function escapeInvisibleText(text: string): string {
  return text.replace(invisiblePattern, (character) => {
    if (character === "\n" || character === "\t") return character;
    return `\\u{${(character.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`;
  });
}
