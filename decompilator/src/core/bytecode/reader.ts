/**
 * A bounds-checked cursor over bytes, for the bytecode parsers (Lua, LuaJIT, SWF,
 * AutoIt). Every read past the end throws a ParseError that names the offset, so a
 * damaged or hostile file stops the parser with a clear message instead of reading
 * garbage.
 */

export class ParseError extends Error {
  constructor(
    message: string,
    readonly offset: number,
  ) {
    super(`${message} (at byte ${offset})`);
    this.name = 'ParseError';
  }
}

export class ByteReader {
  pos: number;
  littleEndian: boolean;

  constructor(
    readonly bytes: Uint8Array,
    start = 0,
    littleEndian = true,
  ) {
    this.pos = start;
    this.littleEndian = littleEndian;
  }

  get length(): number {
    return this.bytes.length;
  }

  get remaining(): number {
    return this.bytes.length - this.pos;
  }

  get atEnd(): boolean {
    return this.pos >= this.bytes.length;
  }

  fail(message: string): never {
    throw new ParseError(message, this.pos);
  }

  need(n: number, what = 'data'): void {
    if (n < 0 || !Number.isSafeInteger(n) || this.pos + n > this.bytes.length) {
      this.fail(`unexpected end of file while reading ${what} (${n} bytes needed, ${this.remaining} left)`);
    }
  }

  u8(): number {
    this.need(1, 'a byte');
    return this.bytes[this.pos++] as number;
  }

  peek(offset = 0): number | undefined {
    return this.bytes[this.pos + offset];
  }

  take(n: number, what = 'data'): Uint8Array {
    this.need(n, what);
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  skip(n: number, what = 'data'): void {
    this.need(n, what);
    this.pos += n;
  }

  u16(): number {
    const b = this.take(2, 'a 16-bit value');
    return this.littleEndian ? ((b[0] as number) | ((b[1] as number) << 8)) : (((b[0] as number) << 8) | (b[1] as number));
  }

  u32(): number {
    const b = this.take(4, 'a 32-bit value');
    const [b0, b1, b2, b3] = [b[0] as number, b[1] as number, b[2] as number, b[3] as number];
    return this.littleEndian ? (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0 : ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
  }

  i32(): number {
    return this.u32() | 0;
  }

  /** An unsigned integer of 1, 2, 4 or 8 bytes. 8-byte values above 2^53 lose precision (only sizes use it). */
  uint(size: number, what = 'an integer'): number {
    switch (size) {
      case 1:
        return this.u8();
      case 2:
        return this.u16();
      case 4:
        return this.u32();
      case 8: {
        const lo = this.u32();
        const hi = this.u32();
        return this.littleEndian ? hi * 0x1_0000_0000 + lo : lo * 0x1_0000_0000 + hi;
      }
      default:
        return this.fail(`unsupported size ${size} for ${what}`);
    }
  }

  /** A signed integer of 4 or 8 bytes as a bigint (exact). */
  intBig(size: number): bigint {
    const b = this.take(size, 'an integer');
    let v = 0n;
    for (let i = 0; i < size; i++) {
      const byte = BigInt(b[this.littleEndian ? size - 1 - i : i] as number);
      v = (v << 8n) | byte;
    }
    return BigInt.asIntN(size * 8, v);
  }

  /** An IEEE float of 4 or 8 bytes. */
  float(size: number): number {
    const b = this.take(size, 'a number');
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (size === 8) return view.getFloat64(0, this.littleEndian);
    if (size === 4) return view.getFloat32(0, this.littleEndian);
    return this.fail(`unsupported number size ${size}`);
  }

  /** Unsigned LEB128 (LuaJIT), limited to 32 bits. */
  uleb128(): number {
    let v = 0;
    let shift = 0;
    for (;;) {
      const b = this.u8();
      v += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) break;
      shift += 7;
      if (shift > 35) this.fail('a LEB128 number is too long');
    }
    return v >>> 0 === v ? v : v % 0x1_0000_0000;
  }

  /** A NUL-terminated string, decoded as UTF-8 where valid and Latin-1 otherwise. */
  cstring(max = 1 << 20): string {
    const start = this.pos;
    const end = Math.min(this.bytes.length, start + max);
    let i = start;
    while (i < end && this.bytes[i] !== 0) i++;
    if (i >= end) this.fail('a string is not terminated');
    this.pos = i + 1;
    return decodeText(this.bytes.subarray(start, i));
  }
}

/** UTF-8 when the bytes are valid UTF-8, otherwise Latin-1 (never throws). */
export function decodeText(b: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1');
  }
}

/** A string literal as Lua would write it: double quotes and escapes for anything unprintable. */
export function quoteLua(s: string, max = 200): string {
  let out = '';
  for (const ch of s) {
    if (out.length >= max) {
      out += '…';
      break;
    }
    const c = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || c === 0x7f) out += `\\${c}`;
    else out += ch;
  }
  return `"${out}"`;
}

/** A Lua number as Lua 5.3+ prints it: integers without a fraction, floats with one. */
export function formatLuaNumber(n: number): string {
  if (Number.isNaN(n)) return '0/0';
  if (n === Infinity) return '1/0';
  if (n === -Infinity) return '-1/0';
  if (Object.is(n, -0)) return '-0.0';
  if (Number.isInteger(n) && Math.abs(n) < 1e16) return `${n}.0`;
  return String(n);
}
