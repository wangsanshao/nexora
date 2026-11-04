import { imageInputLimits, parseImageMetadata, type ImageMetadata } from "../../domain/image-input.js";
import { ModelProviderError } from "../../ports/model-provider.js";

type ImageErrorCode = "invalid_image_input" | "image_bytes_exceeded" | "image_count_exceeded"
  | "unsupported_image_format" | "image_dimensions_exceeded" | "image_structure_exceeded";

function fail(code: ImageErrorCode = "invalid_image_input"): never {
  throw new ModelProviderError("Image input validation failed", { kind: "output_validation", code, requestId: null });
}

function validBytes(content: Uint8Array): void {
  if (!(content instanceof Uint8Array) || content.buffer instanceof SharedArrayBuffer) fail();
  if (content.byteLength > imageInputLimits.maxImageBytes) fail("image_bytes_exceeded");
  if (content.byteLength === 0) fail();
}

function metadata(mediaType: ImageMetadata["mediaType"], width: number, height: number): ImageMetadata {
  try { return parseImageMetadata({ mediaType, width, height, detail: "low" }); }
  catch { return fail("image_dimensions_exceeded"); }
}

function u16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}
function u32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! * 0x1000000 + (bytes[offset + 1]! << 16)
    + (bytes[offset + 2]! << 8) + bytes[offset + 3]!) >>> 0;
}
function le32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! + (bytes[offset + 1]! << 8) + (bytes[offset + 2]! << 16)
    + bytes[offset + 3]! * 0x1000000) >>> 0;
}
function tag(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}
function boundedEntry(count: number): void {
  if (count > imageInputLimits.maxStructureEntries) fail("image_structure_exceeded");
}

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});
function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) crc = crcTable[(crc ^ bytes[index]!) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function inspectPng(bytes: Uint8Array): ImageMetadata {
  let offset = 8;
  let entries = 0;
  let result: ImageMetadata | undefined;
  let colorType = -1;
  let palette = false;
  let idat = false;
  let idatClosed = false;
  let idatBytes = 0;
  while (offset < bytes.length) {
    boundedEntry(++entries);
    if (offset + 12 > bytes.length) fail();
    const size = u32(bytes, offset);
    const kind = tag(bytes, offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end + 4 > bytes.length || !/^[A-Za-z]{4}$/.test(kind) || (bytes[offset + 6]! & 32) !== 0) fail();
    if (crc32(bytes, offset + 4, end) !== u32(bytes, end)) fail();
    if (kind === "acTL" || kind === "fcTL" || kind === "fdAT") fail("unsupported_image_format");
    if (entries === 1 && kind !== "IHDR") fail();
    if (kind === "IHDR") {
      if (entries !== 1 || size !== 13) fail();
      result = metadata("image/png", u32(bytes, start), u32(bytes, start + 4));
      const depth = bytes[start + 8]!;
      colorType = bytes[start + 9]!;
      const depths: Readonly<Record<number, readonly number[]>> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!depths[colorType]?.includes(depth) || bytes[start + 10] !== 0 || bytes[start + 11] !== 0
        || (bytes[start + 12] !== 0 && bytes[start + 12] !== 1)) fail();
    } else if (kind === "PLTE") {
      if (palette || idat || size === 0 || size > 768 || size % 3 !== 0 || colorType === 0 || colorType === 4) fail();
      palette = true;
    } else if (kind === "IDAT") {
      if (idatClosed || (colorType === 3 && !palette)) fail();
      idat = true;
      idatBytes += size;
    } else if (kind === "IEND") {
      if (size !== 0 || !idat || idatBytes === 0 || end + 4 !== bytes.length || !result) fail();
      return result;
    } else if ((bytes[offset + 4]! & 32) === 0) {
      fail("unsupported_image_format");
    }
    if (idat && kind !== "IDAT") idatClosed = true;
    offset = end + 4;
  }
  return fail();
}

function inspectJpeg(bytes: Uint8Array): ImageMetadata {
  let offset = 2;
  let entries = 0;
  let result: ImageMetadata | undefined;
  let components: number[] = [];
  let progressive = false;
  let scanned = false;
  let entropy = false;
  while (offset < bytes.length) {
    boundedEntry(++entries);
    if (bytes[offset++] !== 0xff) fail();
    while (bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) fail();
    const marker = bytes[offset++]!;
    if (marker === 0xd9) {
      if (!result || !scanned || !entropy || offset !== bytes.length) fail();
      return result;
    }
    if (marker === 0x00 || marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) fail();
    if (offset + 2 > bytes.length) fail();
    const size = u16(bytes, offset);
    const end = offset + size;
    if (size < 2 || end > bytes.length) fail();
    const start = offset + 2;
    if ((marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (marker !== 0xc0 && marker !== 0xc2) fail("unsupported_image_format");
      if (result || size < 11 || bytes[start] !== 8) fail();
      const count = bytes[start + 5]!;
      if (count < 1 || count > 4 || size !== 8 + count * 3) fail();
      result = metadata("image/jpeg", u16(bytes, start + 3), u16(bytes, start + 1));
      progressive = marker === 0xc2;
      components = [];
      for (let index = 0; index < count; index += 1) {
        const id = bytes[start + 6 + index * 3]!;
        const sampling = bytes[start + 7 + index * 3]!;
        if (components.includes(id) || (sampling >> 4) < 1 || (sampling >> 4) > 4
          || (sampling & 15) < 1 || (sampling & 15) > 4 || bytes[start + 8 + index * 3]! > 3) fail();
        components.push(id);
      }
    } else if (marker === 0xda) {
      if (!result || size < 8) fail();
      const count = bytes[start]!;
      if (count < 1 || count > components.length || size !== 6 + count * 2) fail();
      const scanIds = new Set<number>();
      for (let index = 0; index < count; index += 1) {
        const id = bytes[start + 1 + index * 2]!;
        const tables = bytes[start + 2 + index * 2]!;
        if (!components.includes(id) || scanIds.has(id) || (tables >> 4) > 3 || (tables & 15) > 3) fail();
        scanIds.add(id);
      }
      const spectralStart = bytes[end - 3]!;
      const spectralEnd = bytes[end - 2]!;
      const approximation = bytes[end - 1]!;
      if (spectralStart > spectralEnd || spectralEnd > 63 || (approximation >> 4) > 13 || (approximation & 15) > 13
        || (!progressive && (spectralStart !== 0 || spectralEnd !== 63 || approximation !== 0))
        || (progressive && ((spectralStart === 0 && spectralEnd !== 0) || (spectralStart > 0 && count !== 1)))) fail();
      scanned = true;
      offset = end;
      let scanBytes = 0;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) { offset += 1; scanBytes += 1; continue; }
        const markerStart = offset;
        offset += 1;
        while (bytes[offset] === 0xff) offset += 1;
        if (offset >= bytes.length) fail();
        const next = bytes[offset]!;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          boundedEntry(++entries);
          if (next === 0x00 && offset !== markerStart + 1) fail();
          offset += 1;
          scanBytes += 1;
          continue;
        }
        offset = markerStart;
        break;
      }
      if (scanBytes === 0) fail();
      entropy = true;
      continue;
    } else if (!(marker === 0xc4 || marker === 0xdb || marker === 0xdd || marker === 0xfe
      || (marker >= 0xe0 && marker <= 0xef))) {
      fail("unsupported_image_format");
    }
    offset = end;
  }
  return fail();
}

function inspectWebp(bytes: Uint8Array): ImageMetadata {
  if (bytes.length < 20 || le32(bytes, 4) + 8 !== bytes.length) fail();
  let offset = 12;
  let entries = 0;
  let extended: ImageMetadata | undefined;
  let flags = 0;
  let result: ImageMetadata | undefined;
  let alpha = false;
  let iccp = false;
  let exif = false;
  let xmp = false;
  while (offset < bytes.length) {
    boundedEntry(++entries);
    if (offset + 8 > bytes.length) fail();
    const kind = tag(bytes, offset);
    const size = le32(bytes, offset + 4);
    const start = offset + 8;
    const end = start + size;
    const padded = end + (size & 1);
    if (padded > bytes.length || ((size & 1) !== 0 && bytes[end] !== 0)) fail();
    if (kind === "ANIM" || kind === "ANMF") fail("unsupported_image_format");
    if (kind === "VP8X") {
      if (entries !== 1 || size !== 10) fail();
      flags = bytes[start]!;
      if ((flags & 2) !== 0) fail("unsupported_image_format");
      if ((flags & 0xc1) !== 0 || bytes[start + 1] !== 0 || bytes[start + 2] !== 0 || bytes[start + 3] !== 0) fail();
      const width = bytes[start + 4]! + (bytes[start + 5]! << 8) + (bytes[start + 6]! << 16) + 1;
      const height = bytes[start + 7]! + (bytes[start + 8]! << 8) + (bytes[start + 9]! << 16) + 1;
      extended = metadata("image/webp", width, height);
    } else if (kind === "VP8 ") {
      if (result || size <= 10 || (bytes[start]! & 1) !== 0 || (bytes[start]! & 14) > 6 || (bytes[start]! & 16) === 0
        || bytes[start + 3] !== 0x9d || bytes[start + 4] !== 1 || bytes[start + 5] !== 0x2a) fail();
      const partitionSize = (bytes[start]! + (bytes[start + 1]! << 8) + (bytes[start + 2]! << 16)) >>> 5;
      if (partitionSize === 0 || partitionSize > size - 10) fail();
      result = metadata("image/webp", (bytes[start + 6]! + (bytes[start + 7]! << 8)) & 0x3fff,
        (bytes[start + 8]! + (bytes[start + 9]! << 8)) & 0x3fff);
    } else if (kind === "VP8L") {
      if (result || alpha || size <= 5 || bytes[start] !== 0x2f) fail();
      const bits = le32(bytes, start + 1);
      if ((bits >>> 29) !== 0) fail();
      alpha = ((bits >>> 28) & 1) !== 0;
      result = metadata("image/webp", (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    } else if (kind === "ALPH") {
      if (!extended || result || alpha || size < 2 || (bytes[start]! & 0xc0) !== 0
        || (bytes[start]! & 3) > 1 || ((bytes[start]! >> 4) & 3) > 1) fail();
      alpha = true;
    } else if (kind === "ICCP") {
      if (!extended || result || iccp || size === 0) fail();
      iccp = true;
    } else if (kind === "EXIF") {
      if (!extended || !result || exif || size === 0) fail();
      exif = true;
    } else if (kind === "XMP ") {
      if (!extended || !result || xmp || size === 0) fail();
      xmp = true;
    }
    offset = padded;
  }
  if (!result) fail();
  if (extended && (extended.width !== result.width || extended.height !== result.height
    || Boolean(flags & 16) !== alpha || Boolean(flags & 32) !== iccp
    || Boolean(flags & 8) !== exif || Boolean(flags & 4) !== xmp)) fail();
  if (!extended && (alpha || iccp || exif || xmp)) {
    // Simple lossless WebP can describe its alpha channel in the VP8L header.
    if (iccp || exif || xmp) fail();
  }
  return result;
}

/** Identifies bounded image structure; it does not decompress or validate pixel data. */
export function inspectImage(content: Uint8Array): ImageMetadata {
  validBytes(content);
  if (content.length >= 8 && content[0] === 137 && content[1] === 80 && content[2] === 78
    && content[3] === 71 && content[4] === 13 && content[5] === 10 && content[6] === 26 && content[7] === 10) {
    return inspectPng(content);
  }
  if (content[0] === 0xff && content[1] === 0xd8) return inspectJpeg(content);
  if (content.length >= 12 && tag(content, 0) === "RIFF" && tag(content, 8) === "WEBP") return inspectWebp(content);
  return fail("unsupported_image_format");
}

export function copyImageInputs(images: readonly { readonly content: Uint8Array }[]): readonly {
  readonly content: Uint8Array;
  readonly metadata: ImageMetadata;
}[] {
  if (!Array.isArray(images) || Object.getPrototypeOf(images) !== Array.prototype) fail();
  if (images.length > imageInputLimits.maxImages) fail("image_count_exceeded");
  if (Reflect.ownKeys(images).length !== images.length + 1) fail();
  let totalBytes = 0;
  const contents: Uint8Array[] = [];
  for (let index = 0; index < images.length; index += 1) {
    const slot = Object.getOwnPropertyDescriptor(images, String(index));
    if (!slot || !("value" in slot) || !slot.value || typeof slot.value !== "object") fail();
    const raw: object = slot.value;
    if ((Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null)
      || Reflect.ownKeys(raw).length !== 1) fail();
    const content = Object.getOwnPropertyDescriptor(raw, "content");
    if (!content || !("value" in content) || !content.enumerable) fail();
    const bytes: unknown = content.value;
    if (!(bytes instanceof Uint8Array)) fail();
    validBytes(bytes);
    totalBytes += bytes.byteLength;
    if (totalBytes > imageInputLimits.maxTotalImageBytes) fail("image_bytes_exceeded");
    contents.push(bytes);
  }
  const owned = contents.map((content) => {
    const copy = new Uint8Array(content.byteLength);
    copy.set(content);
    return copy;
  });
  return Object.freeze(owned.map((content) => Object.freeze({ content, metadata: inspectImage(content) })));
}
