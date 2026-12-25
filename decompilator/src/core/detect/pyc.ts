/**
 * Python bytecode version from the 16-bit magic number (the first two bytes of a
 * .pyc, followed by "\r\n"). Ranges follow CPython's importlib/_bootstrap_external.py.
 */

const RANGES: readonly [number, number, string][] = [
  [20121, 20121, '1.5'],
  [50428, 50428, '1.6'],
  [50823, 50823, '2.0'],
  [60202, 60202, '2.1'],
  [60717, 60717, '2.2'],
  [62011, 62021, '2.3'],
  [62041, 62061, '2.4'],
  [62071, 62131, '2.5'],
  [62151, 62161, '2.6'],
  [62171, 62211, '2.7'],
  [3000, 3131, '3.0'],
  [3141, 3151, '3.1'],
  [3160, 3180, '3.2'],
  [3190, 3230, '3.3'],
  [3250, 3310, '3.4'],
  [3320, 3351, '3.5'],
  [3360, 3379, '3.6'],
  [3390, 3399, '3.7'],
  [3400, 3419, '3.8'],
  [3420, 3429, '3.9'],
  [3430, 3449, '3.10'],
  [3450, 3499, '3.11'],
  [3500, 3549, '3.12'],
  [3550, 3599, '3.13'],
  [3600, 3649, '3.14'],
  [3650, 3699, '3.15'],
];

export function pythonVersionFromMagic(magic: number): string | undefined {
  for (const [lo, hi, version] of RANGES) {
    if (magic >= lo && magic <= hi) return version;
  }
  return undefined;
}

/**
 * The magic number of each version's final release: what its own .pyc files carry.
 * Used to rebuild a .pyc header when only the version is known. From CPython's
 * Include/internal/pycore_magic_number.h (3.14 branch), which lists every value.
 */
export const RELEASE_MAGIC: Readonly<Record<string, number>> = {
  '1.5': 20121,
  '1.6': 50428,
  '2.0': 50823,
  '2.1': 60202,
  '2.2': 60717,
  '2.3': 62011,
  '2.4': 62061,
  '2.5': 62131,
  '2.6': 62161,
  '2.7': 62211,
  '3.0': 3131,
  '3.1': 3151,
  '3.2': 3180,
  '3.3': 3230,
  '3.4': 3310,
  '3.5': 3351,
  '3.6': 3379,
  '3.7': 3394,
  '3.8': 3413,
  '3.9': 3425,
  '3.10': 3439,
  '3.11': 3495,
  '3.12': 3531,
  '3.13': 3571,
  '3.14': 3627,
};

/** Length of a .pyc header: magic and mtime; then the source size (3.3); then flags (3.7, PEP 552). */
export function pycHeaderSize(version: string): number {
  const [major, minor] = version.split('.').map(Number) as [number, number];
  if (major < 3 || (major === 3 && minor < 3)) return 8;
  if (major === 3 && minor < 7) return 12;
  return 16;
}
