import { describe, expect, it } from "vitest";
import { copyImageInputs, inspectImage } from "../../../src/application/agent/image-input.js";
import { imageInputLimits } from "../../../src/domain/image-input.js";
import { ModelProviderError } from "../../../src/ports/model-provider.js";
import { JPEG_IMAGE, PNG_IMAGE, WEBP_IMAGE } from "../../fixtures/image-input-fixture.js";

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(type, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, result.length - 4)), result.length - 4);
  return result;
}
function riff(chunks: readonly Buffer[]): Buffer {
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF");
  header.writeUInt32LE(body.length + 4, 4);
  header.write("WEBP", 8);
  return Buffer.concat([header, body]);
}
function webpChunk(type: string, data: Buffer): Buffer {
  const result = Buffer.alloc(8 + data.length + (data.length & 1));
  result.write(type);
  result.writeUInt32LE(data.length, 4);
  data.copy(result, 8);
  return result;
}
function errorCode(run: () => unknown, code = "invalid_image_input"): void {
  try { run(); throw new Error("Expected image rejection"); }
  catch (error) {
    expect(error).toBeInstanceOf(ModelProviderError);
    expect((error as ModelProviderError).failure).toEqual({ kind: "output_validation", code, requestId: null });
    expect((error as Error).message).toBe("Image input validation failed");
  }
}

describe("bounded structural image inspection", () => {
  it.each([["image/png", PNG_IMAGE], ["image/jpeg", JPEG_IMAGE], ["image/webp", WEBP_IMAGE]] as const)
    ("identifies genuine tiny %s fixtures", (mediaType, bytes) => {
      expect(inspectImage(bytes)).toEqual({ mediaType, width: 1, height: 1, detail: "low" });
    });

  it.each([PNG_IMAGE, JPEG_IMAGE, WEBP_IMAGE])("rejects every truncated fixture and trailing bytes", (bytes) => {
    for (let length = 0; length < bytes.length; length += 1) expect(() => inspectImage(bytes.subarray(0, length))).toThrow(ModelProviderError);
    errorCode(() => inspectImage(Buffer.concat([bytes, Buffer.from([0])])));
  });

  it.each(["<svg>secret</svg>", "GIF89a", "https://example.invalid/secret.png", "data:image/png;base64,secret"])
    ("rejects unsupported data without exposing it", (text) => {
      errorCode(() => inspectImage(Buffer.from(text)), "unsupported_image_format");
    });

  it("checks PNG CRC, IHDR fields, chunk order, bounds and APNG", () => {
    const badCrc = Buffer.from(PNG_IMAGE);
    badCrc[30] = badCrc[30]! ^ 1;
    errorCode(() => inspectImage(badCrc));
    const oversized = Buffer.from(PNG_IMAGE);
    oversized.writeUInt32BE(0xffffffff, 33);
    errorCode(() => inspectImage(oversized));
    const ihdr = Buffer.from(PNG_IMAGE.subarray(16, 29));
    const parts = [PNG_IMAGE.subarray(0, 8), chunk("IHDR", ihdr), PNG_IMAGE.subarray(33)];
    ihdr.writeUInt32BE(8193);
    errorCode(() => inspectImage(Buffer.concat([parts[0]!, chunk("IHDR", ihdr), parts[2]!])), "image_dimensions_exceeded");
    ihdr.writeUInt32BE(4001);
    ihdr.writeUInt32BE(4000, 4);
    errorCode(() => inspectImage(Buffer.concat([parts[0]!, chunk("IHDR", ihdr), parts[2]!])), "image_dimensions_exceeded");
    const animation = Buffer.concat([PNG_IMAGE.subarray(0, 33), chunk("acTL", Buffer.alloc(8)), PNG_IMAGE.subarray(33)]);
    errorCode(() => inspectImage(animation), "unsupported_image_format");
    const reordered = Buffer.concat([PNG_IMAGE.subarray(0, 8), PNG_IMAGE.subarray(33, 57), PNG_IMAGE.subarray(8, 33), PNG_IMAGE.subarray(57)]);
    errorCode(() => inspectImage(reordered));
    const many = Buffer.concat([PNG_IMAGE.subarray(0, 33), ...Array.from({ length: 4096 }, () => chunk("teXt", Buffer.alloc(0))), PNG_IMAGE.subarray(33)]);
    errorCode(() => inspectImage(many), "image_structure_exceeded");
  });

  it("walks JPEG baseline/progressive markers, entropy escapes, restarts and EOI", () => {
    const progressive = Buffer.from(JPEG_IMAGE);
    const sof = progressive.indexOf(Buffer.from([0xff, 0xc0]));
    progressive[sof + 1] = 0xc2;
    const sos = progressive.indexOf(Buffer.from([0xff, 0xda]));
    progressive[sos + 2 + progressive.readUInt16BE(sos + 2) - 2] = 0;
    expect(inspectImage(progressive).mediaType).toBe("image/jpeg");
    const escaped = Buffer.concat([JPEG_IMAGE.subarray(0, -2), Buffer.from([0xff, 0x00, 0xff, 0xd0]), JPEG_IMAGE.subarray(-2)]);
    expect(inspectImage(escaped).width).toBe(1);
    const unsupported = Buffer.from(JPEG_IMAGE);
    unsupported[sof + 1] = 0xc1;
    errorCode(() => inspectImage(unsupported), "unsupported_image_format");
    const huge = Buffer.from(JPEG_IMAGE);
    huge.writeUInt16BE(8193, sof + 7);
    errorCode(() => inspectImage(huge), "image_dimensions_exceeded");
    const broken = Buffer.from(JPEG_IMAGE);
    broken.writeUInt16BE(0xffff, 4);
    errorCode(() => inspectImage(broken));
    const many = Buffer.concat([JPEG_IMAGE.subarray(0, -2), Buffer.from(Array.from({ length: 4096 }, () => [0xff, 0x00]).flat()), JPEG_IMAGE.subarray(-2)]);
    errorCode(() => inspectImage(many), "image_structure_exceeded");
    errorCode(() => inspectImage(Buffer.from([0xff, 0xd8, 0xff, 0xd9])));
  });

  it("checks WebP RIFF bounds, padding, VP8/VP8L dimensions and VP8X consistency", () => {
    const vp8 = WEBP_IMAGE.subarray(12);
    const extended = Buffer.alloc(10);
    expect(inspectImage(riff([webpChunk("VP8X", extended), vp8])).width).toBe(1);
    extended[4] = 1;
    errorCode(() => inspectImage(riff([webpChunk("VP8X", extended), vp8])));
    extended[4] = 0;
    extended[0] = 2;
    errorCode(() => inspectImage(riff([webpChunk("VP8X", extended), vp8])), "unsupported_image_format");
    errorCode(() => inspectImage(riff([webpChunk("ANIM", Buffer.alloc(6)), vp8])), "unsupported_image_format");
    const badPadding = webpChunk("JUNK", Buffer.from([1]));
    badPadding[9] = 1;
    errorCode(() => inspectImage(riff([vp8, badPadding])));
    const lossless = webpChunk("VP8L", Buffer.from([0x2f, 0, 0, 0, 0, 1]));
    expect(inspectImage(riff([lossless]))).toEqual({ mediaType: "image/webp", width: 1, height: 1, detail: "low" });
    lossless[12] = 0xe0;
    errorCode(() => inspectImage(riff([lossless])));
    const huge = Buffer.from(WEBP_IMAGE);
    huge.writeUInt16LE(8193, 26);
    errorCode(() => inspectImage(huge), "image_dimensions_exceeded");
    errorCode(() => inspectImage(riff([vp8, vp8])));
    const many = riff([vp8, ...Array.from({ length: 4096 }, () => webpChunk("JUNK", Buffer.alloc(0)))]);
    errorCode(() => inspectImage(many), "image_structure_exceeded");
  });

  it("bounds individual size, count, aggregate size and shared buffers", () => {
    errorCode(() => inspectImage(new Uint8Array(524289)), "image_bytes_exceeded");
    errorCode(() => copyImageInputs(Array.from({ length: 5 }, () => ({ content: PNG_IMAGE }))), "image_count_exceeded");
    errorCode(() => inspectImage(new Uint8Array(new SharedArrayBuffer(69))));
    const bytes = new Uint8Array(imageInputLimits.maxImageBytes);
    errorCode(() => copyImageInputs([{ content: bytes }, { content: bytes }, { content: PNG_IMAGE }]), "image_bytes_exceeded");
    let calls = 0;
    errorCode(() => copyImageInputs([{ get content() { calls += 1; return PNG_IMAGE; } }]));
    expect(calls).toBe(0);
    errorCode(() => copyImageInputs(new Array(1)));
    errorCode(() => copyImageInputs([{ content: PNG_IMAGE, url: "secret" } as { content: Uint8Array }]));
    const fields = [{ content: PNG_IMAGE }];
    Object.defineProperty(fields, "hidden", { value: true });
    errorCode(() => copyImageInputs(fields));
  });

  it("copies all input buffers, offsets included, synchronously before returning", () => {
    const backing = Buffer.concat([Buffer.from([1]), PNG_IMAGE, Buffer.from([2])]);
    const view = backing.subarray(1, -1);
    const copied = copyImageInputs([{ content: view }, { content: JPEG_IMAGE }]);
    backing.fill(0);
    expect(copied[0]!.content).toEqual(new Uint8Array(PNG_IMAGE));
    expect(copied[0]!.content.buffer).not.toBe(view.buffer);
    expect(copied[1]!.content.buffer).not.toBe(JPEG_IMAGE.buffer);
    expect(copied[0]!.metadata).toEqual({ mediaType: "image/png", width: 1, height: 1, detail: "low" });
    expect(copyImageInputs([])).toEqual([]);
  });
});
