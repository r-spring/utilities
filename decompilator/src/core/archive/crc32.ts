import { Transform, type TransformCallback } from 'node:stream';
import * as zlib from 'node:zlib';

let table: Uint32Array | undefined;

function jsCrc32(data: Uint8Array, value: number): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = (value ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) {
    crc = (table[(crc ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const native = (zlib as unknown as { crc32?: (data: Uint8Array, value?: number) => number }).crc32;

/** CRC-32 (IEEE), continuing from `value`. Uses zlib's native version when Node has it. */
export function crc32(data: Uint8Array, value = 0): number {
  return native ? native(data, value) >>> 0 : jsCrc32(data, value);
}

/** Pass-through stream that computes the CRC-32 of everything that flows through it. */
export class Crc32Stream extends Transform {
  value = 0;
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.value = crc32(chunk, this.value);
    cb(null, chunk);
  }
}
