import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";

/**
 * Bounded, revalidated file reads shared by configuration and custom commands.
 *
 * The caller decides which paths are acceptable and what a "good" file looks
 * like (`accept`); this module guarantees that what was inspected is what was
 * read: the descriptor is opened without following links, the file is compared
 * before opening, after opening and after reading, and the byte count must
 * match the size that was inspected. Anything that changed in between throws.
 */

export function sameIdentity(left: Stats, right: Stats): boolean {
  // On Windows a path-based `lstat` reports `dev: 0` while a handle-based
  // `fstat` reports the real NTFS volume serial number, so the device number is
  // not a reliable identity signal there (Node 22 in particular). The 64-bit
  // file index (`ino`) is consistent across both and still detects a replaced
  // file, which is the whole point of the comparison.
  if (process.platform !== "win32" && left.dev !== right.dev) return false;
  return left.ino === right.ino;
}

export function sameFile(left: Stats, right: Stats): boolean {
  return sameIdentity(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs && left.mode === right.mode && left.uid === right.uid && left.nlink === right.nlink;
}

/** `lstat` that reports a missing entry as null instead of throwing. */
export function optionalStat(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export class BoundedReadError extends Error {
  constructor() {
    super("bounded_read_failed");
    this.name = "BoundedReadError";
  }
}

/**
 * Reads `filePath` (which must not be a link: the caller resolves links first)
 * given the `lstat` result it already inspected.
 *
 * `accept` is called with the stat from before opening, from the open
 * descriptor and from after the read; it throws to reject the file. It is also
 * where the size limit lives, so the read buffer is never sized from an
 * unchecked value.
 */
export function readCheckedFile(filePath: string, before: Stats, accept: (stat: Stats) => void): Buffer {
  let fd: number | undefined;
  try {
    accept(before);
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    accept(opened);
    if (!sameFile(before, opened)) throw new BoundedReadError();
    // One spare byte detects a file that grew after it was inspected.
    const buffer = Buffer.alloc(opened.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const read = readSync(fd, buffer, count, buffer.length - count, count);
      if (read === 0) break;
      count += read;
    }
    const after = fstatSync(fd);
    accept(after);
    if (count !== opened.size || !sameFile(opened, after) || !sameFile(after, lstatSync(filePath))) {
      throw new BoundedReadError();
    }
    return buffer.subarray(0, count);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Strict UTF-8: invalid sequences throw instead of being replaced. A BOM is kept. */
export function decodeStrictUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}
