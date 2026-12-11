/**
 * Small, bounds-safe helpers for reading binary structures.
 *
 * Every reader returns 0 for bytes that are out of range instead of throwing,
 * so parsers must check sizes explicitly where it matters (`has`).
 */

export function has(b: Uint8Array, offset: number, length: number): boolean {
  return offset >= 0 && length >= 0 && offset + length <= b.length;
}

export function u8(b: Uint8Array, o: number): number {
  return b[o] ?? 0;
}

export function u16le(b: Uint8Array, o: number): number {
  return (b[o] ?? 0) | ((b[o + 1] ?? 0) << 8);
}

export function u16be(b: Uint8Array, o: number): number {
  return ((b[o] ?? 0) << 8) | (b[o + 1] ?? 0);
}

export function u32le(b: Uint8Array, o: number): number {
  return (
    ((b[o] ?? 0) | ((b[o + 1] ?? 0) << 8) | ((b[o + 2] ?? 0) << 16) | ((b[o + 3] ?? 0) << 24)) >>> 0
  );
}

export function u32be(b: Uint8Array, o: number): number {
  return (
    (((b[o] ?? 0) << 24) | ((b[o + 1] ?? 0) << 16) | ((b[o + 2] ?? 0) << 8) | (b[o + 3] ?? 0)) >>> 0
  );
}

/** 64-bit little-endian as a JS number (exact up to 2^53, which covers every real file offset). */
export function u64le(b: Uint8Array, o: number): number {
  return u32le(b, o) + u32le(b, o + 4) * 0x1_0000_0000;
}

export function u64be(b: Uint8Array, o: number): number {
  return u32be(b, o) * 0x1_0000_0000 + u32be(b, o + 4);
}

/** Reader that switches endianness once, for formats that can be either (ELF, Mach-O). */
export interface EndianReader {
  u16(b: Uint8Array, o: number): number;
  u32(b: Uint8Array, o: number): number;
  u64(b: Uint8Array, o: number): number;
}

export const LE: EndianReader = { u16: u16le, u32: u32le, u64: u64le };
export const BE: EndianReader = { u16: u16be, u32: u32be, u64: u64be };

export function toBuffer(b: Uint8Array): Buffer {
  return Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength);
}

/** True when `b` holds exactly `sig` at `offset`. `sig` may be a byte list or an ASCII string. */
export function matchAt(b: Uint8Array, offset: number, sig: readonly number[] | string): boolean {
  const len = sig.length;
  if (!has(b, offset, len)) return false;
  for (let i = 0; i < len; i++) {
    const want = typeof sig === 'string' ? sig.charCodeAt(i) : sig[i];
    if (b[offset + i] !== want) return false;
  }
  return true;
}

function needleBuffer(needle: Uint8Array | string): Buffer {
  return typeof needle === 'string' ? Buffer.from(needle, 'latin1') : toBuffer(needle);
}

export function indexOfBytes(hay: Uint8Array, needle: Uint8Array | string, from = 0): number {
  return toBuffer(hay).indexOf(needleBuffer(needle), from);
}

export function lastIndexOfBytes(hay: Uint8Array, needle: Uint8Array | string): number {
  return toBuffer(hay).lastIndexOf(needleBuffer(needle));
}

/** Decode bytes as Latin-1 (one char per byte, never throws). */
export function latin1(b: Uint8Array, start = 0, end = b.length): string {
  return toBuffer(b).toString('latin1', Math.max(0, start), Math.min(b.length, end));
}

/** A NUL-terminated (or length-bounded) ASCII/Latin-1 string. */
export function cString(b: Uint8Array, offset: number, maxLength: number): string {
  const end = Math.min(b.length, offset + maxLength);
  let i = offset;
  while (i < end && b[i] !== 0) i++;
  return latin1(b, offset, i);
}

/** Cut a string at its first NUL character. */
export function beforeNul(s: string): string {
  const i = s.indexOf('\u0000');
  return i >= 0 ? s.slice(0, i) : s;
}

export function utf8(b: Uint8Array, start = 0, end = b.length): string {
  return toBuffer(b).toString('utf8', Math.max(0, start), Math.min(b.length, end));
}

export function utf16le(b: Uint8Array, start = 0, end = b.length): string {
  return toBuffer(b).toString('utf16le', Math.max(0, start), Math.min(b.length, end));
}

export function hex(n: number, width = 8): string {
  return (n >>> 0).toString(16).toUpperCase().padStart(width, '0');
}

/** "1.4 MB" style size for messages. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} bytes`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}
