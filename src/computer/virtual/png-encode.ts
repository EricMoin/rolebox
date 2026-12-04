/**
 * Minimal pure-TypeScript RGBA-to-PNG encoder using Node's built-in zlib.
 * Produces valid 8-bit RGBA PNG files with accurate CRC32 checksums and zero
 * external dependencies for virtual framebuffer captures.
 */

import { promisify } from "node:util";
import { deflate, deflateSync } from "node:zlib";
import { PNG_SIGNATURE } from "../png.ts";

const deflateAsync = promisify(deflate);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(type: Buffer, data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < type.length; i++) crc = CRC_TABLE[(crc ^ type[i]!) & 0xff]! ^ (crc >>> 8);
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(typeName: string, data: Buffer): Buffer {
  const type = Buffer.from(typeName, "ascii");
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  type.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(type, data), 8 + data.length);
  return chunk;
}

function prepareScanlines(width: number, height: number, rgba: Uint8Array): { ihdr: Buffer; raw: Buffer } {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error("PNG dimensions must be positive integers");
  }
  const stride = width * 4;
  if (rgba.byteLength < stride * height) {
    throw new Error("RGBA framebuffer is smaller than the requested PNG dimensions");
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression deflate
  ihdr[11] = 0; // filter adaptive
  ihdr[12] = 0; // interlace none

  const raw = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const destOffset = y * (stride + 1);
    raw[destOffset] = 0; // filter None
    const srcOffset = y * stride;
    raw.set(rgba.subarray(srcOffset, srcOffset + stride), destOffset + 1);
  }
  return { ihdr, raw };
}

function assemblePng(ihdr: Buffer, compressed: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([...PNG_SIGNATURE]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Synchronously encode a tightly packed RGBA buffer into a PNG. */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const { ihdr, raw } = prepareScanlines(width, height, rgba);
  return assemblePng(ihdr, deflateSync(raw, { level: 6 }));
}

/** Asynchronously encode a tightly packed RGBA buffer into a PNG off the event loop. */
export async function encodeRgbaPngAsync(width: number, height: number, rgba: Uint8Array): Promise<Buffer> {
  const { ihdr, raw } = prepareScanlines(width, height, rgba);
  const compressed = await deflateAsync(raw, { level: 6 });
  return assemblePng(ihdr, compressed);
}
