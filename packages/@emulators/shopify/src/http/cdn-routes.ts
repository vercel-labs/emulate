import { deflateSync } from "node:zlib";
import type { RouteContext } from "@emulators/core";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

function colorForName(name: string): [number, number, number] {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const palette: Array<[number, number, number]> = [
    [24, 24, 27],
    [39, 39, 42],
    [51, 65, 85],
    [30, 58, 138],
    [22, 78, 99],
    [20, 83, 45],
    [88, 28, 135],
    [120, 53, 15],
  ];
  return palette[Math.abs(hash) % palette.length]!;
}

/**
 * Generates a valid deterministic RGB PNG without external image libraries.
 * Using PNG instead of SVG ensures next/image accepts placeholder assets without dangerouslyAllowSVG.
 */
export function generatePlaceholderPng(name: string, width = 64, height = 64): Buffer {
  const w = Math.min(Math.max(1, Math.floor(width)), 512);
  const h = Math.min(Math.max(1, Math.floor(height)), 512);
  const [r, g, b] = colorForName(name);

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = 1 + w * 3;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    const shade = y < Math.floor(h / 2) ? 0 : 12;
    const rr = Math.min(255, r + shade);
    const gg = Math.min(255, g + shade);
    const bb = Math.min(255, b + shade);
    for (let x = 0; x < w; x++) {
      const px = rowStart + 1 + x * 3;
      raw[px] = rr;
      raw[px + 1] = gg;
      raw[px + 2] = bb;
    }
  }

  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function cdnRoutes({ app }: RouteContext): void {
  app.get("/cdn/shop/files/:name", (c) => {
    const name = c.req.param("name");
    const rawW = Number.parseInt(c.req.query("width") ?? "64", 10);
    const rawH = Number.parseInt(c.req.query("height") ?? "64", 10);
    const width = Number.isFinite(rawW) && rawW > 0 ? Math.min(rawW, 512) : 64;
    const height = Number.isFinite(rawH) && rawH > 0 ? Math.min(rawH, 512) : 64;
    const png = generatePlaceholderPng(name, width, height);
    return new Response(new Uint8Array(png), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=3600",
      },
    });
  });
}
