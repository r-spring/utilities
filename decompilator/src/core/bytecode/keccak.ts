/**
 * Keccak-256 as Ethereum uses it (the original Keccak padding, not SHA3-256), for
 * function selectors and event topics. Small inputs only (signatures), so it is
 * written for clarity with 64-bit BigInt lanes rather than for speed.
 */

const ROUND_CONSTANTS = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

/** Rotation offsets, indexed x + 5y. */
const ROTATIONS = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];

const MASK = (1n << 64n) - 1n;
const RATE = 136;

function rotl(x: bigint, n: number): bigint {
  if (n === 0) return x;
  const s = BigInt(n);
  return ((x << s) | (x >> (64n - s))) & MASK;
}

function keccakF(a: BigUint64Array): void {
  const c = new BigUint64Array(5);
  const b = new BigUint64Array(25);
  const at = (arr: BigUint64Array, i: number): bigint => arr[i] ?? 0n;
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) c[x] = at(a, x) ^ at(a, x + 5) ^ at(a, x + 10) ^ at(a, x + 15) ^ at(a, x + 20);
    for (let x = 0; x < 5; x++) {
      const d = at(c, (x + 4) % 5) ^ rotl(at(c, (x + 1) % 5), 1);
      for (let y = 0; y < 25; y += 5) a[y + x] = at(a, y + x) ^ d;
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(at(a, x + 5 * y), ROTATIONS[x + 5 * y] ?? 0);
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        a[x + 5 * y] = at(b, x + 5 * y) ^ (~at(b, ((x + 1) % 5) + 5 * y) & at(b, ((x + 2) % 5) + 5 * y));
      }
    }
    a[0] = at(a, 0) ^ (ROUND_CONSTANTS[round] ?? 0n);
  }
}

export function keccak256(data: Uint8Array): Uint8Array {
  const blocks = Math.floor(data.length / RATE) + 1;
  const padded = new Uint8Array(blocks * RATE);
  padded.set(data);
  padded[data.length] = (padded[data.length] ?? 0) ^ 0x01;
  padded[padded.length - 1] = (padded[padded.length - 1] ?? 0) ^ 0x80;
  const state = new BigUint64Array(25);
  const view = new DataView(padded.buffer);
  for (let blk = 0; blk < blocks; blk++) {
    for (let i = 0; i < RATE / 8; i++) state[i] = (state[i] ?? 0n) ^ view.getBigUint64(blk * RATE + i * 8, true);
    keccakF(state);
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) outView.setBigUint64(i * 8, state[i] ?? 0n, true);
  return out;
}

export function toHex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

/** keccak256 of a UTF-8 string, as hex. */
export function keccakHex(text: string): string {
  return toHex(keccak256(new TextEncoder().encode(text)));
}
