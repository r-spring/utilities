import * as fs from 'node:fs/promises';
import { openFileSource } from '../detect/source.js';
import { cString, matchAt, u32be, u32le } from '../util/bytes.js';

/**
 * Unity file headers: the engine version a game was built with (from a serialized file
 * such as globalgamemanagers, or an asset bundle), and the IL2CPP metadata version.
 */

export const IL2CPP_METADATA_MAGIC = 0xfab11baf;

const VERSION_RE = /^\d{1,4}\.\d{1,2}\.\d{1,3}(?:[abfpcx]\d{1,3})?(?:[a-z0-9-]*)$/i;

export function isUnityVersion(s: string): boolean {
  return VERSION_RE.test(s);
}

/** Version of a Unity serialized file (globalgamemanagers, level0, *.assets). */
export function unityVersionFromSerialized(head: Uint8Array): string | undefined {
  if (head.length < 24) return undefined;
  const format = u32be(head, 8);
  if (format < 9 || format > 40) return undefined;
  const at = format >= 22 ? 48 : 20;
  const v = cString(head, at, 32);
  return isUnityVersion(v) ? v : undefined;
}

/** Version of a UnityFS / UnityWeb / UnityRaw bundle (data.unity3d). */
export function unityVersionFromBundle(head: Uint8Array): string | undefined {
  for (const sig of ['UnityFS', 'UnityWeb', 'UnityRaw']) {
    if (!matchAt(head, 0, `${sig}\u0000`)) continue;
    let p = sig.length + 1 + 4;
    const player = cString(head, p, 32);
    p += player.length + 1;
    const engine = cString(head, p, 32);
    if (isUnityVersion(engine)) return engine;
    if (isUnityVersion(player)) return player;
  }
  return undefined;
}

export function unityVersionFromHeader(head: Uint8Array): string | undefined {
  return unityVersionFromBundle(head) ?? unityVersionFromSerialized(head);
}

/** Search a binary (libunity.so, UnityPlayer.dll, UnityFramework) for its version string. */
export function unityVersionFromBinary(bytes: Uint8Array): string | undefined {
  // The player keeps its version next to its revision hash: "2021.3.5f1_40eb3a945986".
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  const re = /(?<![\d.])((?:20\d\d|[56]\d{3}|[3-6])\.\d{1,2}\.\d{1,3}[abfpcx]\d{1,3})(?:_[0-9a-f]{12})/g;
  const m = re.exec(text);
  return m?.[1];
}

/** The version string inside libunity.so, UnityPlayer.dll or UnityFramework, read in slices. */
export async function unityVersionFromBinaryFile(file: string): Promise<string | undefined> {
  const st = await fs.stat(file).catch(() => undefined);
  if (!st?.isFile()) return undefined;
  const src = await openFileSource(file);
  try {
    const step = 16 * 1024 * 1024;
    for (let off = 0; off < src.size && off < 512 * 1024 * 1024; off += step - 64) {
      const v = unityVersionFromBinary(await src.read(off, step));
      if (v) return v;
    }
    return undefined;
  } finally {
    await src.close();
  }
}

export interface Il2CppMetadataInfo {
  version: number;
  /** False when the magic is missing: the file is encrypted or obfuscated. */
  plain: boolean;
}

export function il2cppMetadataInfo(head: Uint8Array): Il2CppMetadataInfo | undefined {
  if (head.length < 8) return undefined;
  if (u32le(head, 0) !== IL2CPP_METADATA_MAGIC) return { version: 0, plain: false };
  return { version: u32le(head, 4), plain: true };
}

/** Unity releases that write a given metadata version (for the report only). */
export function il2cppMetadataEra(version: number): string {
  if (version <= 16) return 'Unity 5.3 or older';
  if (version <= 23) return 'Unity 5.3 to 2017.1';
  if (version === 24) return 'Unity 2017.1 to 2020.1';
  if (version === 27) return 'Unity 2020.2 to 2021.1';
  if (version === 29) return 'Unity 2021.2 to 2022.3';
  if (version === 31) return 'Unity 2022.3.33 and later, Unity 6';
  return version > 31 ? 'newer than Unity 6.0' : `metadata version ${version}`;
}
