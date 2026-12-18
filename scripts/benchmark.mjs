#!/usr/bin/env node
/**
 * Nexora benchmark baseline.
 *
 * Measures the hot paths that are stable enough to compare across commits:
 *   - journal append throughput  (SegmentedThreadJournal.append)
 *   - journal read throughput    (SegmentedThreadJournal.readRecords)
 *   - SQLite projection          (SqliteProjectionCore.applyConfirmed)
 *   - context compaction         (createCompactionCheckpoint / canonical hash)
 *
 * The TUI render framerate is intentionally not measured here: rendering is
 * tied to a real terminal and a keypress loop, so a headless Node process has
 * nothing stable to sample. It is reported as `skipped` rather than faked.
 *
 * This script is pure Node (no new dependencies) and reads the compiled
 * output in `packages/nexora/dist`, so run `pnpm build` first. Every measured
 * path is the real production code path, not a reimplementation.
 *
 * Usage:
 *   pnpm benchmark                 # run all measurements, print a human report
 *   pnpm benchmark --json          # print only the JSON report to stdout
 *   pnpm benchmark --records 5000  # scale the workload
 *   pnpm benchmark --iterations 5  # more samples per measurement
 *
 * The script enforces caps on workload size and iteration count so a typo
 * cannot turn a CI run into a hang or an OOM. Reports are reproducible: the
 * environment, parameters, per-sample timings and the median are all recorded.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "..");
const distRoot = path.join(repositoryRoot, "packages", "nexora", "dist");

// Workload caps: keep the baseline quick and safe to run in CI. These are
// deliberately generous for a laptop but bounded so `--records 1000000` fails
// loudly instead of exhausting memory.
const MAX_RECORDS = 50_000;
const MAX_ITERATIONS = 10;
const DEFAULT_RECORDS = 2_000;
const DEFAULT_ITERATIONS = 3;
const COMPACTION_OPS_PER_SAMPLE = 500;
const COMPACTION_RETAINED_ITEMS = 100;
const COMPACTION_DROPPED_ITEMS = 100;

function parseArgs(argv) {
  const args = { records: DEFAULT_RECORDS, iterations: DEFAULT_ITERATIONS, json: false, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      args.json = true;
    } else if (arg === "--records") {
      args.records = parsePositiveInt(argv[++i], "--records", MAX_RECORDS);
    } else if (arg === "--iterations") {
      args.iterations = parsePositiveInt(argv[++i], "--iterations", MAX_ITERATIONS);
    } else if (arg === "--out") {
      args.out = argv[++i];
      if (!args.out) throw new Error("--out requires a file path");
    } else if (arg === "--help" || arg === "-h") {
      throw new HelpRequested();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

class HelpRequested extends Error {}

function parsePositiveInt(value, flag, max) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > max) {
    throw new Error(`${flag} must be an integer in [1, ${max}], received ${JSON.stringify(value)}`);
  }
  return parsed;
}

function printUsage() {
  process.stdout.write(`Nexora benchmark baseline

Usage:
  node scripts/benchmark.mjs [options]

Options:
  --records N       Workload size in durable records (default ${DEFAULT_RECORDS}, max ${MAX_RECORDS})
  --iterations N    Samples per measurement (default ${DEFAULT_ITERATIONS}, max ${MAX_ITERATIONS})
  --json            Print only the JSON report to stdout
  --out <path>      Also write the JSON report to <path>
  --help            Show this help

Run \`pnpm build\` first so the compiled output in packages/nexora/dist exists.
`);
}

/** Milliseconds elapsed for one execution of `fn`, via a monotonic clock. */
function timeMs(fn) {
  const start = process.hrtime.bigint();
  fn();
  const end = process.hrtime.bigint();
  return Number(end - start) / 1e6;
}

/** Median of an already-number array; empty input yields NaN. */
function median(values) {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Build a legal, minimal record stream that survives `replayThread` and the
 * projection reducer. The first record creates the Thread; every following
 * pair queues and then fails a Turn, which is the shortest valid lifecycle and
 * keeps the workload independent of sampling-step fixtures.
 */
function generateRecords(model, count) {
  const { recordId, commandId, commandRef, correlationId } = model;
  const threadId = model.threadId("thread-bench");
  const records = [];
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  const make = (sequence, payload) => ({
    storageSchemaVersion: 1,
    recordId: recordId(`record-${sequence}`),
    recordSequence: sequence,
    threadId,
    recordedAt: new Date(base + sequence).toISOString(),
    causationId: commandRef(commandId(`command-${sequence}`)),
    correlationId: correlationId("benchmark-correlation"),
    payload,
  });

  records.push(make(1, { type: "thread.created", configRevision: "benchmark" }));
  let turnIndex = 1;
  while (records.length < count) {
    const turnId = `turn-${turnIndex}`;
    records.push(make(records.length + 1, { type: "turn.queued", turnId }));
    if (records.length < count) {
      records.push(
        make(records.length + 1, {
          type: "turn.failed",
          turnId,
          failure: { code: "benchmark.turn_failed", message: "synthetic benchmark turn" },
        }),
      );
    }
    turnIndex += 1;
  }
  return records;
}

/** Average JSON byte size of a record stream, for a bytes/second figure. */
function averageRecordBytes(records) {
  const total = records.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record), "utf8"), 0);
  return total / records.length;
}

async function loadModules() {
  if (!existsSync(path.join(distRoot, "bin", "nexora.js"))) {
    throw new Error(
      "Compiled output is missing. Run `pnpm build` before benchmarking.",
    );
  }
  const model = await import(pathToFileURL(path.join(distRoot, "domain", "model.js")).href);
  const { SegmentedThreadJournal } = await import(
    pathToFileURL(path.join(distRoot, "adapters", "persistence", "segmented-thread-journal.js")).href
  );
  const { SqliteProjectionCore } = await import(
    pathToFileURL(path.join(distRoot, "adapters", "persistence", "sqlite-projection-core.js")).href
  );
  const { createCompactionCheckpoint } = await import(
    pathToFileURL(path.join(distRoot, "domain", "compaction.js")).href
  );
  const { hashText } = await import(
    pathToFileURL(path.join(distRoot, "domain", "canonical-hash.js")).href
  );
  return { model, SegmentedThreadJournal, SqliteProjectionCore, createCompactionCheckpoint, hashText };
}

function measureJournalAppend({ SegmentedThreadJournal, records, iterations }) {
  const avgBytes = averageRecordBytes(records);
  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const root = mkdtempSync(path.join(tmpdir(), "nexora-bench-append-"));
    try {
      const journal = new SegmentedThreadJournal(records[0].threadId, root);
      const elapsed = timeMs(() => {
        for (const record of records) journal.append(record);
        journal.barrier({ throughRecordSequence: records.length });
        journal.close();
      });
      samples.push(elapsed);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const medMs = median(samples);
  return {
    name: "journal_append_throughput",
    label: "Journal append",
    unit: "records/s",
    recordsPerSecond: records.length / (medMs / 1000),
    bytesPerSecond: (records.length * avgBytes) / (medMs / 1000),
    recordCount: records.length,
    averageRecordBytes: round(avgBytes, 1),
    samplesMs: samples.map((s) => round(s, 2)),
  };
}

function measureJournalRead({ SegmentedThreadJournal, records, iterations }) {
  const threadId = records[0].threadId;
  const root = mkdtempSync(path.join(tmpdir(), "nexora-bench-read-"));
  try {
    const journal = new SegmentedThreadJournal(threadId, root);
    for (const record of records) journal.append(record);
    journal.barrier({ throughRecordSequence: records.length });
    journal.close();

    const samples = [];
    for (let i = 0; i < iterations; i += 1) {
      samples.push(timeMs(() => SegmentedThreadJournal.readRecords(threadId, root)));
    }
    const medMs = median(samples);
    return {
      name: "journal_read_throughput",
      label: "Journal read",
      unit: "records/s",
      recordsPerSecond: records.length / (medMs / 1000),
      recordCount: records.length,
      samplesMs: samples.map((s) => round(s, 2)),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function measureSqliteProjection({ SqliteProjectionCore, records, iterations }) {
  const threadId = records[0].threadId;
  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const root = mkdtempSync(path.join(tmpdir(), "nexora-bench-projection-"));
    const databasePath = path.join(root, "projection.db");
    try {
      const core = await SqliteProjectionCore.open({ databasePath });
      const elapsed = timeMs(() => core.applyConfirmed(records, records.length));
      samples.push(elapsed);
      core.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const medMs = median(samples);
  return {
    name: "sqlite_projection_throughput",
    label: "SQLite projection",
    unit: "records/s",
    recordsPerSecond: records.length / (medMs / 1000),
    recordCount: records.length,
    samplesMs: samples.map((s) => round(s, 2)),
  };
}

function measureContextCompaction({ createCompactionCheckpoint, hashText, model, iterations }) {
  const threadId = model.threadId("thread-bench-compaction");
  const summaryText = "Synthetic compaction summary used only for baseline timing.";
  const summary = {
    text: summaryText,
    sha256: hashText(summaryText),
    estimatedTokens: 64,
    sourceItemIds: ["item-source-1"],
  };
  const retainedItemIds = Array.from({ length: COMPACTION_RETAINED_ITEMS }, (_, i) => `item-retained-${i}`);
  const droppedItemIds = Array.from({ length: COMPACTION_DROPPED_ITEMS }, (_, i) => `item-dropped-${i}`);
  const tokenAccounting = {
    estimatedTokensBefore: 10_000,
    estimatedTokensAfter: 6_000,
    targetTokens: 8_000,
  };

  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const elapsed = timeMs(() => {
      for (let op = 0; op < COMPACTION_OPS_PER_SAMPLE; op += 1) {
        createCompactionCheckpoint({
          threadId,
          previousCheckpointId: null,
          reason: "context_limit",
          phase: "pre_turn",
          sourceRecordSequence: 1 + op,
          retainedItemIds,
          droppedItemIds,
          strategy: "summarized",
          summary,
          tokenAccounting,
        });
      }
    });
    samples.push(elapsed);
  }
  const medMs = median(samples);
  return {
    name: "context_compaction_throughput",
    label: "Context compaction",
    unit: "checkpoints/s",
    checkpointsPerSecond: COMPACTION_OPS_PER_SAMPLE / (medMs / 1000),
    retainedItems: COMPACTION_RETAINED_ITEMS,
    droppedItems: COMPACTION_DROPPED_ITEMS,
    operationsPerSample: COMPACTION_OPS_PER_SAMPLE,
    samplesMs: samples.map((s) => round(s, 2)),
  };
}

function environment() {
  const info = { platform: process.platform, arch: process.arch, node: process.version };
  try {
    info.commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repositoryRoot, encoding: "utf8" }).trim();
  } catch {
    info.commit = null;
  }
  return info;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof HelpRequested) {
      printUsage();
      return;
    }
    process.stderr.write(`${error.message}\n\n`);
    printUsage();
    process.exitCode = 2;
    return;
  }

  const { model, SegmentedThreadJournal, SqliteProjectionCore, createCompactionCheckpoint, hashText } =
    await loadModules();

  const records = generateRecords(model, args.records);
  const results = [
    measureJournalAppend({ SegmentedThreadJournal, records, iterations: args.iterations }),
    measureJournalRead({ SegmentedThreadJournal, records, iterations: args.iterations }),
    await measureSqliteProjection({ SqliteProjectionCore, records, iterations: args.iterations }),
    measureContextCompaction({ createCompactionCheckpoint, hashText, model, iterations: args.iterations }),
  ];

  const skipped = [
    {
      name: "tui_render_framerate",
      reason: "Rendering requires a live terminal and keypress loop; no stable headless sample exists.",
    },
  ];

  const report = {
    schema: "nexora.benchmark.v1",
    generatedAt: new Date().toISOString(),
    environment: environment(),
    parameters: { records: args.records, iterations: args.iterations },
    results,
    skipped,
  };

  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) {
    await mkdir(path.dirname(path.resolve(args.out)), { recursive: true });
    await writeFile(args.out, json);
  }

  if (args.json) {
    process.stdout.write(json);
  } else {
    printHumanReport(report);
    if (args.out) process.stdout.write(`\nJSON report written to ${path.resolve(args.out)}\n`);
  }
}

function printHumanReport(report) {
  process.stdout.write(`Nexora benchmark baseline\n`);
  process.stdout.write(`  generated:  ${report.generatedAt}\n`);
  process.stdout.write(
    `  env:        ${report.environment.platform}/${report.environment.arch} node ${report.environment.node}${report.environment.commit ? ` @ ${report.environment.commit.slice(0, 8)}` : ""}\n`,
  );
  process.stdout.write(
    `  workload:   ${report.parameters.records} records, ${report.parameters.iterations} sample(s) per measurement\n\n`,
  );

  for (const result of report.results) {
    process.stdout.write(`${result.label}\n`);
    if (result.unit === "records/s") {
      process.stdout.write(
        `  ${formatNumber(result.recordsPerSecond)} records/s  (${result.recordCount} records, ${result.samplesMs.length} samples)\n`,
      );
      if (result.bytesPerSecond !== undefined) {
        process.stdout.write(`  ${formatBytes(result.bytesPerSecond)}  (avg ${result.averageRecordBytes} B/record)\n`);
      }
    } else {
      process.stdout.write(
        `  ${formatNumber(result.checkpointsPerSecond)} checkpoints/s  (${result.operationsPerSample} ops/sample, ${result.samplesMs.length} samples)\n`,
      );
    }
    process.stdout.write(`  samples: ${result.samplesMs.map((s) => `${s}ms`).join(", ")}\n\n`);
  }

  if (report.skipped.length > 0) {
    process.stdout.write(`Skipped\n`);
    for (const item of report.skipped) {
      process.stdout.write(`  ${item.name}: ${item.reason}\n`);
    }
    process.stdout.write("\n");
  }

  process.stdout.write(
    `Note: these are baseline numbers for comparison, not performance targets.\n`,
  );
}

function formatNumber(value) {
  return round(value, 1).toLocaleString("en-US");
}

function formatBytes(bytesPerSecond) {
  const units = ["B/s", "KiB/s", "MiB/s"];
  let value = bytesPerSecond;
  let unit = units[0];
  for (let i = 1; i < units.length && value >= 1024; i += 1) {
    value /= 1024;
    unit = units[i];
  }
  return `${round(value, 2)} ${unit}`;
}

main().catch((error) => {
  process.stderr.write(`benchmark failed: ${error.stack ?? error.message}\n`);
  process.exitCode = 1;
});
