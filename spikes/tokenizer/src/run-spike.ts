import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { encode as encodeO200k } from "gpt-tokenizer/encoding/o200k_base";
import { get_encoding } from "tiktoken";

interface CorpusResult {
  bytes: number;
  byteHeuristic: number;
  gptTokenizer: number;
  label: string;
  tiktoken: number;
}

function byteHeuristic(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

async function directorySize(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      total += await directorySize(target);
    } else if (entry.isFile()) {
      total += (await stat(target)).size;
    }
  }
  return total;
}

const corpus = [
  { label: "english", text: "Nexora validates model context before every sampling step." },
  { label: "cjk", text: "你好世界，阶段零需要验证上下文预算。" },
  { label: "code", text: "export function add(a: number, b: number): number { return a + b; }" },
  { label: "emoji", text: "Agent status: ready ✅ tools: 🔧📁" },
  { label: "whitespace", text: "line one\n\n    indented\tvalue\n" },
] as const;

const tiktoken = get_encoding("o200k_base");
const results: CorpusResult[] = [];
try {
  for (const fixture of corpus) {
    const gptTokenizer = encodeO200k(fixture.text).length;
    const tiktokenCount = tiktoken.encode(fixture.text).length;
    const estimate = byteHeuristic(fixture.text);
    assert.equal(gptTokenizer, tiktokenCount, `${fixture.label} tokenizer implementations disagree`);
    assert(estimate >= gptTokenizer, `${fixture.label} conservative estimate undercounted`);
    results.push({
      bytes: Buffer.byteLength(fixture.text, "utf8"),
      byteHeuristic: estimate,
      gptTokenizer,
      label: fixture.label,
      tiktoken: tiktokenCount,
    });
  }
} finally {
  tiktoken.free();
}

const require = createRequire(import.meta.url);
const gptTokenizerRoot = await realpath(path.resolve(path.dirname(require.resolve("gpt-tokenizer")), ".."));
const tiktokenRoot = await realpath(path.dirname(require.resolve("tiktoken")));
const packageBytes = {
  gptTokenizer: await directorySize(gptTokenizerRoot),
  tiktoken: await directorySize(tiktokenRoot),
};

assert(packageBytes.gptTokenizer > 0);
assert(packageBytes.tiktoken > 0);

console.log(JSON.stringify({
  node: process.version,
  platform: process.platform,
  encoding: "o200k_base",
  results,
  packageBytes,
  decisionBoundary: {
    beforeRequest: "known byte-level encoding estimate plus reserved output/tool budget",
    afterResponse: "provider exact usage",
    unknownModel: "byte heuristic with safety factor and hard input cap; not a proven token upper bound",
  },
}, null, 2));
