import { Gunzip as FflateGunzip, gunzipSync as fflateGunzipSync, gzipSync as fflateGzipSync, zlibSync } from "fflate";

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc;
});

/** CRC-32 of the bytes, continuing from `value` like node's zlib.crc32. */
export function crc32(data: Uint8Array, value = 0): number {
  let crc = ~value >>> 0;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

/** Compresses bytes into a zlib stream, the format node's zlib.deflateSync writes. */
export function deflateSync(data: Uint8Array): Uint8Array {
  return zlibSync(data);
}

/** Compresses bytes into a gzip stream, the format node's zlib.gzipSync writes. */
export function gzipSync(data: Uint8Array): Uint8Array {
  return fflateGzipSync(data);
}

/** A gzip stream expands far past its input, so inflate it in pieces and stop as soon as the output passes the cap. */
const GUNZIP_INPUT_PIECE_BYTES = 4096;

function bufferTooLarge(limit: number): RangeError {
  const error = new RangeError(`Cannot create a Buffer larger than ${limit} bytes`);
  (error as RangeError & { code?: string }).code = "ERR_BUFFER_TOO_LARGE";
  return error;
}

/**
 * Decompresses a gzip stream, the format node's zlib.gunzipSync reads. `maxOutputLength` refuses output past the cap
 * instead of buffering it, which also defuses a gzip bomb, and fails with node's ERR_BUFFER_TOO_LARGE.
 */
export function gunzipSync(data: Uint8Array, options: { maxOutputLength?: number } = {}): Uint8Array {
  const limit = options.maxOutputLength;
  if (limit === undefined) return fflateGunzipSync(data);

  const pieces: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  const gunzip = new FflateGunzip((chunk) => {
    if (exceeded) return;
    total += chunk.length;
    if (total > limit) exceeded = true;
    else pieces.push(chunk);
  });

  for (let offset = 0; offset < data.length; offset += GUNZIP_INPUT_PIECE_BYTES) {
    const end = Math.min(offset + GUNZIP_INPUT_PIECE_BYTES, data.length);
    gunzip.push(data.subarray(offset, end), end === data.length);
    if (exceeded) throw bufferTooLarge(limit);
  }
  if (data.length === 0) gunzip.push(data, true);

  const output = new Uint8Array(total);
  let written = 0;
  for (const piece of pieces) {
    output.set(piece, written);
    written += piece.length;
  }
  return output;
}

export function createGunzip(): never {
  throw new Error("zlib.createGunzip is not available in the browser playground");
}

export function createInflate(): never {
  throw new Error("zlib.createInflate is not available in the browser playground");
}

export function zstdDecompressSync(): never {
  throw new Error("zlib.zstdDecompressSync is not available in the browser playground");
}
