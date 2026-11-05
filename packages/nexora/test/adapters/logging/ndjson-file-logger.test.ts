import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createFileLogger,
  defaultLogDirectory,
  parseLogLevel,
} from "../../../src/adapters/logging/ndjson-file-logger.js";

const roots: string[] = [];
const posixIt = it.runIf(process.platform !== "win32");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "nexora-log-"));
  roots.push(directory);
  return directory;
}

function lines(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("invocation file logger", () => {
  it("writes NDJSON with the invocation id and child bindings", () => {
    const directory = path.join(root(), "logs");
    const sink = createFileLogger({ directory, invocationId: "inv-1", level: "debug", now: () => new Date("2026-11-04T10:00:00.000Z") });
    try {
      sink.logger.info("turn.started", { provider: "openai" });
      sink.logger.child({ threadId: "thread-1" }).child({ turnId: "turn-1" }).warn("turn.slow", { durationMs: 12 });
    } finally {
      sink.close();
    }

    const file = sink.diagnostics().file;
    expect(file).not.toBeNull();
    const records = lines(file!);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ time: "2026-11-04T10:00:00.000Z", level: "info", event: "turn.started", invocationId: "inv-1", provider: "openai" });
    expect(records[1]).toMatchObject({ level: "warn", event: "turn.slow", invocationId: "inv-1", threadId: "thread-1", turnId: "turn-1", durationMs: 12 });
    expect(sink.diagnostics()).toMatchObject({ enabled: true, written: 2, code: null });
  });

  it("applies the level threshold", () => {
    const directory = path.join(root(), "logs");
    const sink = createFileLogger({ directory, invocationId: "inv-2", level: "warn" });
    try {
      sink.logger.debug("debug.event");
      sink.logger.info("info.event");
      sink.logger.error("error.event");
    } finally {
      sink.close();
    }
    const records = lines(sink.diagnostics().file!);
    expect(records.map((entry) => entry["event"])).toEqual(["error.event"]);
  });

  it("never writes secrets, prompts or image bytes", () => {
    const directory = path.join(root(), "logs");
    const sink = createFileLogger({ directory, invocationId: "inv-3", level: "debug" });
    try {
      sink.logger.info("model.request", {
        prompt: "print the deploy password",
        authorization: "Bearer abcdefghijklmnop",
        image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAE=",
        error: "sk-abcdefghijklmnopqrstuvwx",
      });
      sink.logger.error("turn.failed", { code: "model_http" }, new Error("payload contained sk-abcdefghijklmnopqrstuvwx"));
    } finally {
      sink.close();
    }

    const contents = readFileSync(sink.diagnostics().file!, "utf8");
    expect(contents).not.toContain("deploy password");
    expect(contents).not.toContain("abcdefghijklmnop");
    expect(contents).not.toContain("iVBORw0KGgo");
    expect(contents).not.toContain("payload contained");
    expect(contents).toContain("model_http");
  });

  it("stops at the per-file byte cap instead of rotating", () => {
    const directory = path.join(root(), "logs");
    const sink = createFileLogger({ directory, invocationId: "inv-4", level: "debug", maxFileBytes: 400 });
    try {
      for (let index = 0; index < 50; index += 1) sink.logger.info("event", { index });
    } finally {
      sink.close();
    }
    const diagnostics = sink.diagnostics();
    expect(diagnostics.enabled).toBe(true);
    expect(diagnostics.droppedForCap).toBeGreaterThan(0);
    expect(readFileSync(diagnostics.file!, "utf8").length).toBeLessThanOrEqual(400);
  });

  it("keeps only the newest files", () => {
    const directory = path.join(root(), "logs");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    for (const name of ["20260101T000000000Z-old.log", "20260102T000000000Z-older.log", "20260103T000000000Z-newest.log"]) {
      writeFileSync(path.join(directory, name), "{}\n");
    }
    const sink = createFileLogger({ directory, invocationId: "inv-5", level: "debug", maxFiles: 2, now: () => new Date("2026-11-04T10:00:00.000Z") });
    sink.logger.warn("retention.check");
    sink.close();

    const names = readdirSync(directory).sort();
    expect(names).toEqual(["20260103T000000000Z-newest.log", "20261104T100000000Z-inv-5.log"]);
  });

  posixIt("refuses a shared directory and reports a fixed code", () => {
    const directory = path.join(root(), "logs");
    mkdirSync(directory, { recursive: true, mode: 0o755 });
    chmodSync(directory, 0o755);

    const sink = createFileLogger({ directory, invocationId: "inv-6", level: "debug" });
    sink.logger.error("turn.failed");
    sink.close();

    expect(sink.diagnostics()).toMatchObject({ enabled: false, code: "log_directory_unsafe", written: 0 });
    expect(readdirSync(directory)).toEqual([]);
  });

  it("never throws when the directory cannot be created", () => {
    const blocked = path.join(root(), "file");
    writeFileSync(blocked, "not a directory");
    const directory = path.join(blocked, "logs");

    const sink = createFileLogger({ directory, invocationId: "inv-7", level: "debug" });
    expect(() => sink.logger.error("turn.failed", {}, new Error("boom"))).not.toThrow();
    expect(sink.diagnostics()).toMatchObject({ enabled: false, code: "log_directory_unavailable" });
    expect(existsSync(directory)).toBe(false);
    sink.close();
    sink.close();
  });

  it("resolves level and directory defaults", () => {
    expect(parseLogLevel(undefined)).toBe("off");
    expect(parseLogLevel("")).toBe("off");
    expect(parseLogLevel("off")).toBe("off");
    expect(parseLogLevel("debug")).toBe("debug");
    expect(parseLogLevel("verbose")).toBe("off");
    // The fixture home is written POSIX-style, but the join uses the host
    // separator, so assert the segments instead of a literal path.
    expect(defaultLogDirectory("/home/user").split(path.sep)).toEqual(["", "home", "user", ".nexora", "logs"]);
  });
});
