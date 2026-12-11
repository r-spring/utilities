import { UserError } from '../types.js';

/**
 * LZ4 block format (no frame header), as used by Xamarin's compressed assemblies
 * (XALZ) and Unity asset bundles. https://github.com/lz4/lz4/blob/dev/doc/lz4_Block_format.md
 *
 * Every length and offset is checked, so a hostile input ends in an error, never in a
 * read or write outside the buffers.
 */

export class Lz4Error extends UserError {}

/**
 * Decompress one LZ4 block of `src[start, end)` into a buffer of `outSize` bytes.
 * Returns exactly `outSize` bytes; a block that decodes to fewer or more is an error.
 */
export function lz4DecompressBlock(src: Uint8Array, outSize: number, start = 0, end = src.length): Uint8Array {
  if (!Number.isInteger(outSize) || outSize < 0) throw new Lz4Error(`LZ4: invalid output size ${outSize}.`);
  const out = new Uint8Array(outSize);
  let ip = start;
  let op = 0;
  const limit = Math.min(end, src.length);
  while (ip < limit) {
    const token = src[ip++] ?? 0;

    let literals = token >>> 4;
    if (literals === 15) {
      let b = 255;
      while (b === 255) {
        if (ip >= limit) throw new Lz4Error('LZ4: the data ends inside a literal length.');
        b = src[ip++] ?? 0;
        literals += b;
      }
    }
    if (ip + literals > limit) throw new Lz4Error('LZ4: a literal run goes past the end of the data.');
    if (op + literals > outSize) throw new Lz4Error('LZ4: the data decodes to more bytes than declared.');
    out.set(src.subarray(ip, ip + literals), op);
    ip += literals;
    op += literals;

    // The last sequence holds literals only.
    if (ip >= limit) break;

    if (ip + 2 > limit) throw new Lz4Error('LZ4: the data ends inside a match offset.');
    const offset = (src[ip] ?? 0) | ((src[ip + 1] ?? 0) << 8);
    ip += 2;
    if (offset === 0 || offset > op) throw new Lz4Error('LZ4: a match points before the start of the output.');

    let matchLength = token & 15;
    if (matchLength === 15) {
      let b = 255;
      while (b === 255) {
        if (ip >= limit) throw new Lz4Error('LZ4: the data ends inside a match length.');
        b = src[ip++] ?? 0;
        matchLength += b;
      }
    }
    matchLength += 4;
    if (op + matchLength > outSize) throw new Lz4Error('LZ4: the data decodes to more bytes than declared.');
    let from = op - offset;
    if (offset >= matchLength) {
      out.copyWithin(op, from, from + matchLength);
      op += matchLength;
    } else {
      // Overlapping copy: repeats the last `offset` bytes.
      for (let i = 0; i < matchLength; i++) out[op++] = out[from++] ?? 0;
    }
  }
  if (op !== outSize) throw new Lz4Error(`LZ4: the data decodes to ${op} bytes, not the ${outSize} declared.`);
  return out;
}
