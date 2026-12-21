import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  applyMentionChoice,
  defaultMentionMaxFiles,
  filterMentionFiles,
  formatMentionFooter,
  formatMentionRows,
  isSupportedImagePath,
  mentionTrigger,
  mentionViewport,
  moveMentionIndex,
  scanMentionFiles,
  type MentionFile,
} from "../../src/tui/mention.js";
import { fromText } from "../../src/tui/composer.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-mention-"));
  roots.push(root);
  return root;
}

function writeFile(root: string, relativePath: string, content = "x"): void {
  const target = path.join(root, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function file(relativePath: string): MentionFile {
  return { path: relativePath, absolutePath: path.resolve("/repo", relativePath), isImage: isSupportedImagePath(relativePath) };
}

describe("mentionTrigger", () => {
  it("triggers on a bare @ at line start or after whitespace", () => {
    expect(mentionTrigger("@", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(mentionTrigger("@src/app", 8)).toEqual({ start: 0, end: 8, query: "src/app" });
    expect(mentionTrigger("  @img", 6)).toEqual({ start: 2, end: 6, query: "img" });
    expect(mentionTrigger("look at @photo", 14)).toEqual({ start: 8, end: 14, query: "photo" });
    expect(mentionTrigger("line\n@cat", 9)).toEqual({ start: 5, end: 9, query: "cat" });
    expect(mentionTrigger("tab\t@x", 6)).toEqual({ start: 4, end: 6, query: "x" });
  });

  it("does not trigger inside emails, decorations or after a non-space character", () => {
    expect(mentionTrigger("user@example.com", 16)).toBeNull();
    expect(mentionTrigger("(@handle", 8)).toBeNull();
    expect(mentionTrigger("a,@b", 4)).toBeNull();
    expect(mentionTrigger("path/@file", 10)).toBeNull();
    expect(mentionTrigger("plain text", 10)).toBeNull();
    expect(mentionTrigger("@done ", 6)).toBeNull();
    expect(mentionTrigger("", 0)).toBeNull();
  });

  it("yields to slash commands when the draft starts with /", () => {
    expect(mentionTrigger("/model", 6)).toBeNull();
    expect(mentionTrigger("/model @foo", 11)).toBeNull();
    expect(mentionTrigger("  /help @foo", 12)).toBeNull();
  });

  it("filters by the query up to the cursor and replaces the whole token", () => {
    expect(mentionTrigger("@src/app", 4)).toEqual({ start: 0, end: 8, query: "src" });
    expect(mentionTrigger("hi @foo bar", 7)).toEqual({ start: 3, end: 7, query: "foo" });
  });
});

describe("mention candidates", () => {
  const files: readonly MentionFile[] = [
    file("assets/cat.png"),
    file("docs/readme.md"),
    file("src/app.ts"),
    file("src/components/App.tsx"),
  ];

  it("recognises supported image extensions case-insensitively", () => {
    expect(isSupportedImagePath("a.png")).toBe(true);
    expect(isSupportedImagePath("a.JPG")).toBe(true);
    expect(isSupportedImagePath("a.jpeg")).toBe(true);
    expect(isSupportedImagePath("dir/a.WebP")).toBe(true);
    expect(isSupportedImagePath("a.gif")).toBe(false);
    expect(isSupportedImagePath("a.png.txt")).toBe(false);
    expect(isSupportedImagePath("a.svg")).toBe(false);
  });

  it("filters by query case-insensitively and keeps order", () => {
    expect(filterMentionFiles(files, "").map((item) => item.path)).toEqual(files.map((item) => item.path));
    expect(filterMentionFiles(files, "SRC").map((item) => item.path)).toEqual(["src/app.ts", "src/components/App.tsx"]);
    expect(filterMentionFiles(files, "app").map((item) => item.path)).toEqual(["src/app.ts", "src/components/App.tsx"]);
    expect(filterMentionFiles(files, "cat.png").map((item) => item.path)).toEqual(["assets/cat.png"]);
    expect(filterMentionFiles(files, "missing")).toEqual([]);
  });

  it("wraps selection movement and windows rows", () => {
    expect(moveMentionIndex(0, -1, 3)).toBe(2);
    expect(moveMentionIndex(2, 1, 3)).toBe(0);
    expect(moveMentionIndex(0, 1, 0)).toBe(0);
    expect(mentionViewport(3, 1)).toEqual({ start: 0, end: 3 });
    const many = Array.from({ length: 12 }, (_, index) => file(`f${String(index).padStart(2, "0")}.txt`));
    expect(mentionViewport(many.length, 0)).toEqual({ start: 0, end: 8 });
    expect(mentionViewport(many.length, 11)).toEqual({ start: 4, end: 12 });
  });

  it("formats rows with a selection marker, image tag and width bound", () => {
    const rows = formatMentionRows(files, 1, 80);
    expect(rows[0]).toMatch(/^  @assets\/cat\.png\s+image$/u);
    expect(rows[1]).toMatch(/^> @docs\/readme\.md\s+file$/u);
    const narrow = formatMentionRows(files, 0, 12);
    expect(narrow.every((row) => [...row].length <= 12)).toBe(true);
    expect(formatMentionFooter(2, 0, 80)).toContain("Esc cancel");
    expect(formatMentionFooter(12, 0, 80)).toContain("1-8 of 12");
  });

  it("removes image tokens and inserts @path for other files", () => {
    expect(applyMentionChoice(fromText("@cat"), { start: 0, end: 4, query: "cat" }, file("assets/cat.png"))).toEqual({
      text: "",
      cursor: 0,
    });
    expect(applyMentionChoice(fromText("see @app"), { start: 4, end: 8, query: "app" }, file("src/app.ts"))).toEqual({
      text: "see @src/app.ts ",
      cursor: 16,
    });
  });
});

describe("scanMentionFiles", () => {
  it("walks project files, skips ignored/hidden directories and is bounded", () => {
    const root = tempRoot();
    writeFile(root, "package.json");
    writeFile(root, ".git/config");
    writeFile(root, "node_modules/pkg/index.js");
    writeFile(root, "dist/bundle.js");
    writeFile(root, ".cache/data.json");
    writeFile(root, "src/app.ts");
    writeFile(root, "assets/Cat.PNG");
    writeFile(root, "a/b/c/d/deep.txt");
    writeFile(root, "a/b/c/d/e/too-deep.txt");

    const scanned = scanMentionFiles(root, { maxDepth: 4 });
    const paths = scanned.map((item) => item.path);
    expect(paths).toContain("package.json");
    expect(paths).toContain("src/app.ts");
    expect(paths).toContain("assets/Cat.PNG");
    expect(paths).toContain("a/b/c/d/deep.txt");
    expect(paths).not.toContain("a/b/c/d/e/too-deep.txt");
    expect(paths.some((entry) => entry.startsWith(".git/"))).toBe(false);
    expect(paths.some((entry) => entry.startsWith("node_modules/"))).toBe(false);
    expect(paths.some((entry) => entry.startsWith("dist/"))).toBe(false);
    expect(paths.some((entry) => entry.startsWith(".cache/"))).toBe(false);
    expect(paths).toEqual([...paths].sort());
    const cat = scanned.find((item) => item.path === "assets/Cat.PNG");
    expect(cat?.isImage).toBe(true);
    expect(cat?.absolutePath).toBe(path.join(root, "assets", "Cat.PNG"));

    const limited = scanMentionFiles(root, { maxFiles: 2 });
    expect(limited).toHaveLength(2);
    expect(scanMentionFiles(root, { maxFiles: 0 })).toEqual([]);
    expect(scanMentionFiles(path.join(root, "missing"))).toEqual([]);
    expect(defaultMentionMaxFiles).toBeGreaterThan(0);
  });

  it("never opens file contents while scanning", () => {
    const root = tempRoot();
    // A FIFO-like unreadable file would hang a reader; the scanner only uses
    // directory entries, so a huge sparse size or special content is irrelevant.
    writeFile(root, "notes.txt", "secret-content-must-not-be-read");
    const scanned = scanMentionFiles(root);
    expect(scanned.map((item) => item.path)).toEqual(["notes.txt"]);
    expect(Object.keys(scanned[0]!).sort()).toEqual(["absolutePath", "isImage", "path"]);
  });
});
