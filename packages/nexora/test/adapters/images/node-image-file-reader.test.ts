import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ImageFileError, readImageFiles } from "../../../src/adapters/images/node-image-file-reader.js";
import { imageInputLimits } from "../../../src/domain/image-input.js";
import { JPEG_IMAGE, PNG_IMAGE, WEBP_IMAGE } from "../../fixtures/image-input-fixture.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-image-reader-"));
  roots.push(root);
  mkdirSync(path.join(root, "images"));
  return root;
}

function expectCode(call: () => unknown, code: string): void {
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(ImageFileError);
    expect((error as ImageFileError).code).toBe(code);
    expect((error as ImageFileError).message).not.toContain("images");
    return;
  }
  throw new Error(`expected ${code}`);
}

describe("node image file reader", () => {
  it("reads supported images in the order the caller named them", () => {
    const root = workspace();
    writeFileSync(path.join(root, "images", "one.png"), PNG_IMAGE);
    writeFileSync(path.join(root, "images", "two.jpg"), JPEG_IMAGE);
    writeFileSync(path.join(root, "images", "three.webp"), WEBP_IMAGE);

    const images = readImageFiles(["images/two.jpg", "images/one.png"], { cwd: root });

    expect(images).toHaveLength(2);
    expect(Buffer.from(images[0]!.content).equals(JPEG_IMAGE)).toBe(true);
    expect(Buffer.from(images[1]!.content).equals(PNG_IMAGE)).toBe(true);
  });

  it("accepts absolute paths and copies the bytes out of the read buffer", () => {
    const root = workspace();
    const file = path.join(root, "images", "one.png");
    writeFileSync(file, PNG_IMAGE);

    const images = readImageFiles([file], { cwd: tmpdir() });

    expect(images).toHaveLength(1);
    expect(images[0]!.content).toBeInstanceOf(Uint8Array);
    expect(images[0]!.content.byteLength).toBe(PNG_IMAGE.byteLength);
  });

  it("returns nothing for an empty list", () => {
    expect(readImageFiles([], { cwd: workspace() })).toEqual([]);
  });

  it("rejects missing and unreadable paths without leaking them", () => {
    const root = workspace();
    expectCode(() => readImageFiles(["images/missing.png"], { cwd: root }), "image_file_unreadable");
  });

  it("rejects directories and other non-regular entries", () => {
    const root = workspace();
    expectCode(() => readImageFiles(["images"], { cwd: root }), "image_file_not_regular");
  });

  it("rejects empty files", () => {
    const root = workspace();
    writeFileSync(path.join(root, "images", "empty.png"), "");
    expectCode(() => readImageFiles(["images/empty.png"], { cwd: root }), "image_file_empty");
  });

  it("rejects a single file above the per-image byte limit", () => {
    const root = workspace();
    writeFileSync(path.join(root, "images", "large.png"), Buffer.alloc(imageInputLimits.maxImageBytes + 1));
    expectCode(() => readImageFiles(["images/large.png"], { cwd: root }), "image_file_too_large");
  });

  it("rejects more images than the request accepts before opening any file", () => {
    const root = workspace();
    const paths = Array.from({ length: imageInputLimits.maxImages + 1 }, () => "images/missing.png");
    expectCode(() => readImageFiles(paths, { cwd: root }), "image_file_count_exceeded");
  });

  it("rejects a set whose combined bytes exceed the request budget", () => {
    const root = workspace();
    const one = "images/one.png";
    const full = Buffer.alloc(imageInputLimits.maxImageBytes);
    writeFileSync(path.join(root, one), full);
    const paths = [one, one, one];
    expectCode(() => readImageFiles(paths, { cwd: root }), "image_file_total_bytes_exceeded");
  });

  it("rejects invalid path shapes", () => {
    const root = workspace();
    expectCode(() => readImageFiles([""], { cwd: root }), "image_file_invalid_path");
    expectCode(() => readImageFiles(["images/\0one.png"], { cwd: root }), "image_file_invalid_path");
    expectCode(() => readImageFiles([`images/${"a".repeat(4_097)}.png`], { cwd: root }), "image_file_invalid_path");
    expectCode(() => readImageFiles([42 as unknown as string], { cwd: root }), "image_file_invalid_path");
    expectCode(() => readImageFiles("images/one.png" as unknown as readonly string[], { cwd: root }), "image_file_invalid_path");
  });
});
