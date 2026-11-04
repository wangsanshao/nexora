import { ConfigError } from "../../application/config/schema.js";

const maxFileBytes = 131_072;
const maxStringLength = 65_536;
const maxDepth = 32;
const maxNodes = 4_096;

export function parseJsonc(text: string): unknown {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > maxFileBytes) invalid();
  let offset = 0;
  let nodes = 0;

  function countNode(): void {
    nodes += 1;
    if (nodes > maxNodes) invalid();
  }

  function skipTrivia(): void {
    while (offset < text.length) {
      const character = text[offset];
      if (character === " " || character === "\t" || character === "\n" || character === "\r") {
        offset += 1;
      } else if (character === "/" && text[offset + 1] === "/") {
        offset += 2;
        while (offset < text.length && text[offset] !== "\n" && text[offset] !== "\r") offset += 1;
      } else if (character === "/" && text[offset + 1] === "*") {
        offset += 2;
        while (offset < text.length && !(text[offset] === "*" && text[offset + 1] === "/")) offset += 1;
        if (offset >= text.length) invalid();
        offset += 2;
      } else {
        return;
      }
    }
  }

  function string(): string {
    if (text[offset] !== '"') invalid();
    offset += 1;
    let output = "";
    while (offset < text.length) {
      const character = text[offset]!;
      offset += 1;
      if (character === '"') return output;
      if (character.charCodeAt(0) < 0x20) invalid();
      if (character !== "\\") {
        output += character;
      } else {
        const escaped = text[offset];
        offset += 1;
        switch (escaped) {
          case '"': case "\\": case "/": output += escaped; break;
          case "b": output += "\b"; break;
          case "f": output += "\f"; break;
          case "n": output += "\n"; break;
          case "r": output += "\r"; break;
          case "t": output += "\t"; break;
          case "u": {
            let code = 0;
            for (let index = 0; index < 4; index += 1) {
              const digit = text[offset]?.charCodeAt(0);
              if (digit === undefined) invalid();
              let value: number;
              if (digit >= 48 && digit <= 57) value = digit - 48;
              else if (digit >= 65 && digit <= 70) value = digit - 65 + 10;
              else if (digit >= 97 && digit <= 102) value = digit - 97 + 10;
              else invalid();
              code = code * 16 + value;
              offset += 1;
            }
            output += String.fromCharCode(code);
            break;
          }
          default: invalid();
        }
      }
      if (output.length > maxStringLength) invalid();
    }
    return invalid();
  }

  function isDigit(character: string | undefined): boolean {
    return character !== undefined && character >= "0" && character <= "9";
  }

  function number(): number {
    const start = offset;
    if (text[offset] === "-") offset += 1;
    if (text[offset] === "0") {
      offset += 1;
    } else {
      if (!isDigit(text[offset]) || text[offset] === "0") invalid();
      while (isDigit(text[offset])) offset += 1;
    }
    if (text[offset] === ".") {
      offset += 1;
      if (!isDigit(text[offset])) invalid();
      while (isDigit(text[offset])) offset += 1;
    }
    if (text[offset] === "e" || text[offset] === "E") {
      offset += 1;
      if (text[offset] === "+" || text[offset] === "-") offset += 1;
      if (!isDigit(text[offset])) invalid();
      while (isDigit(text[offset])) offset += 1;
    }
    const output = Number(text.slice(start, offset));
    if (!Number.isFinite(output)) invalid();
    return output;
  }

  function value(depth: number): unknown {
    skipTrivia();
    countNode();
    const character = text[offset];
    if (character === "{" || character === "[") {
      if (depth >= maxDepth) invalid();
      offset += 1;
      return character === "{" ? object(depth + 1) : array(depth + 1);
    }
    if (character === '"') return string();
    if (character === "-" || isDigit(character)) return number();
    for (const [keyword, output] of [["true", true], ["false", false], ["null", null]] as const) {
      if (text.startsWith(keyword, offset)) {
        offset += keyword.length;
        return output;
      }
    }
    return invalid();
  }

  function object(depth: number): Record<string, unknown> {
    const output: Record<string, unknown> = {};
    const keys = new Set<string>();
    skipTrivia();
    if (text[offset] === "}") { offset += 1; return output; }
    while (true) {
      countNode();
      const key = string();
      if (keys.has(key) || key === "__proto__" || key === "constructor" || key === "prototype") invalid();
      keys.add(key);
      skipTrivia();
      if (text[offset] !== ":") invalid();
      offset += 1;
      output[key] = value(depth);
      skipTrivia();
      if (text[offset] === "}") { offset += 1; return output; }
      if (text[offset] !== ",") invalid();
      offset += 1;
      skipTrivia();
      if (text[offset] === "}") { offset += 1; return output; }
    }
  }

  function array(depth: number): unknown[] {
    const output: unknown[] = [];
    skipTrivia();
    if (text[offset] === "]") { offset += 1; return output; }
    while (true) {
      output.push(value(depth));
      skipTrivia();
      if (text[offset] === "]") { offset += 1; return output; }
      if (text[offset] !== ",") invalid();
      offset += 1;
      skipTrivia();
      if (text[offset] === "]") { offset += 1; return output; }
    }
  }

  const output = value(0);
  skipTrivia();
  if (offset !== text.length) invalid();
  return output;
}

function invalid(): never {
  throw new ConfigError("CONFIG_JSONC_INVALID");
}
