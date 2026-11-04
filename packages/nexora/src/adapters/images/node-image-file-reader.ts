import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";

import { imageInputLimits } from "../../domain/image-input.js";

export type ImageFileErrorCode =
  | "image_file_invalid_path"
  | "image_file_unreadable"
  | "image_file_not_regular"
  | "image_file_empty"
  | "image_file_too_large"
  | "image_file_total_bytes_exceeded"
  | "image_file_count_exceeded"
  | "image_file_changed";

/**
 * Fixed-code rejection for explicitly named image paths. The message never
 * carries the path, bytes or the original filesystem error.
 */
export class ImageFileError extends Error {
  readonly code: ImageFileErrorCode;

  constructor(code: ImageFileErrorCode) {
    super(`Image file rejected: ${code}`);
    this.name = "ImageFileError";
    this.code = code;
  }
}

export interface ReadImageFilesOptions {
  readonly cwd: string;
}

export interface ReadImageFile {
  readonly content: Uint8Array;
}

const maximumPathBytes = 4_096;

function reject(code: ImageFileErrorCode): never {
  throw new ImageFileError(code);
}

function resolvePath(raw: unknown, cwd: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0")
    || Buffer.byteLength(raw, "utf8") > maximumPathBytes) {
    return reject("image_file_invalid_path");
  }
  try {
    return path.resolve(cwd, raw);
  } catch {
    return reject("image_file_invalid_path");
  }
}

function openBounded(filePath: string): { readonly fd: number; readonly size: number } {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return reject("image_file_unreadable");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) reject("image_file_not_regular");
    if (stat.size === 0) reject("image_file_empty");
    if (stat.size > imageInputLimits.maxImageBytes) reject("image_file_too_large");
    return { fd, size: stat.size };
  } catch (error) {
    try { closeSync(fd); } catch { /* the rejection is the actionable failure */ }
    throw error instanceof ImageFileError ? error : new ImageFileError("image_file_unreadable");
  }
}

function readExact(fd: number, size: number): Uint8Array {
  const buffer = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const read = readSync(fd, buffer, offset, size - offset, offset);
    if (read <= 0) reject("image_file_changed");
    offset += read;
  }
  // A file that grew past the size the descriptor reported is rejected instead
  // of sending a prefix that no longer matches what the user named.
  const probe = Buffer.allocUnsafe(1);
  if (readSync(fd, probe, 0, 1, size) > 0) reject("image_file_changed");
  const content = new Uint8Array(size);
  content.set(buffer);
  return content;
}

/**
 * Reads caller-named images under the same hard limits the model request
 * enforces: at most `maxImages` files, each within `maxImageBytes`, and the
 * total within `maxTotalImageBytes`. Structural validation stays in
 * `inspectImage`; this adapter only owns bounded file access.
 */
export function readImageFiles(
  paths: readonly string[],
  options: ReadImageFilesOptions,
): readonly ReadImageFile[] {
  if (!Array.isArray(paths) || Object.getPrototypeOf(paths) !== Array.prototype) {
    return reject("image_file_invalid_path");
  }
  if (paths.length > imageInputLimits.maxImages) return reject("image_file_count_exceeded");
  const images: ReadImageFile[] = [];
  let totalBytes = 0;
  for (let index = 0; index < paths.length; index += 1) {
    const slot = Object.getOwnPropertyDescriptor(paths, String(index));
    if (!slot || !("value" in slot) || !slot.enumerable) return reject("image_file_invalid_path");
    const filePath = resolvePath(slot.value, options.cwd);
    const { fd, size } = openBounded(filePath);
    try {
      totalBytes += size;
      if (totalBytes > imageInputLimits.maxTotalImageBytes) reject("image_file_total_bytes_exceeded");
      images.push(Object.freeze({ content: readExact(fd, size) }));
    } finally {
      closeSync(fd);
    }
  }
  return Object.freeze(images);
}
