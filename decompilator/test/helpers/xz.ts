import { crc32 } from '../../src/core/archive/crc32.js';

/**
 * A valid `.xz` file built by hand, holding `data` in LZMA2 "uncompressed" chunks with
 * a CRC32 check. It exercises the container (headers, index, footer, checks) without
 * an xz program, on every platform.
 */
export function xzStore(data: Uint8Array, opts: { corruptCheck?: boolean } = {}): Buffer {
  const u32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n >>> 0);
    return b;
  };
  const vli = (n: number): Buffer => {
    const out: number[] = [];
    while (n >= 0x80) {
      out.push((n & 0x7f) | 0x80);
      n = Math.floor(n / 128);
    }
    out.push(n);
    return Buffer.from(out);
  };
  const flags = Buffer.from([0x00, 0x01]); // CRC32 check
  const header = Buffer.concat([Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]), flags, u32(crc32(flags))]);

  // Block header: size, flags (one filter), LZMA2 with a 4 KiB dictionary, padding, CRC32.
  const bh = Buffer.from([0x02, 0x00, 0x21, 0x01, 0x00, 0x00, 0x00, 0x00]);
  const blockHeader = Buffer.concat([bh, u32(crc32(bh))]);

  const chunks: Buffer[] = [];
  for (let o = 0, first = true; o < data.length || first; o += 0x10000, first = false) {
    const part = data.subarray(o, Math.min(data.length, o + 0x10000));
    if (part.length === 0) break;
    const head = Buffer.alloc(3);
    head[0] = first ? 0x01 : 0x02;
    head.writeUInt16BE(part.length - 1, 1);
    chunks.push(head, Buffer.from(part));
  }
  chunks.push(Buffer.from([0x00]));
  const compressed = Buffer.concat(chunks);
  const padLen = (4 - ((blockHeader.length + compressed.length) % 4)) % 4;
  const check = u32(crc32(data) ^ (opts.corruptCheck ? 1 : 0));
  const block = Buffer.concat([blockHeader, compressed, Buffer.alloc(padLen), check]);

  const unpadded = blockHeader.length + compressed.length + check.length;
  const indexBody = Buffer.concat([Buffer.from([0x00]), vli(1), vli(unpadded), vli(data.length)]);
  const indexPadded = Buffer.concat([indexBody, Buffer.alloc((4 - (indexBody.length % 4)) % 4)]);
  const index = Buffer.concat([indexPadded, u32(crc32(indexPadded))]);

  const backward = Buffer.concat([u32(index.length / 4 - 1), flags]);
  const footer = Buffer.concat([u32(crc32(backward)), backward, Buffer.from('YZ', 'latin1')]);
  return Buffer.concat([header, block, index, footer]);
}
