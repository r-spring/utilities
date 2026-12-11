import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ANDROID_ABIS } from './frameworks.js';
import { isUnityVersion, unityVersionFromBinaryFile, unityVersionFromHeader } from './unity.js';

/**
 * A Unity IL2CPP game around its global-metadata.dat: the native binary that holds the
 * compiled code, and the Unity version Cpp2IL needs, from the folders the metadata sits in.
 *
 *   Android  assets/bin/Data/Managed/Metadata/  ->  lib/<abi>/libil2cpp.so (libunity.so)
 *   Windows  <Game>_Data/il2cpp_data/Metadata/  ->  GameAssembly.dll (UnityPlayer.dll)
 *   Linux    <Game>_Data/il2cpp_data/Metadata/  ->  GameAssembly.so (UnityPlayer.so)
 *   macOS    <Game>.app/Contents/Resources/Data/il2cpp_data/Metadata/
 *                                               ->  Contents/Frameworks/GameAssembly.dylib
 *   iOS      <App>.app/Data/Managed/Metadata/   ->  Frameworks/UnityFramework.framework/UnityFramework
 *
 * The version comes from unity-version.txt (left next to the metadata by the mobile-app
 * step), else globalgamemanagers or data.unity3d in the data folder, else the engine binary.
 */

export type Il2CppPlatform = 'android' | 'windows' | 'linux' | 'macos' | 'ios';

export interface Il2CppGame {
  binary?: { path: string; platform: Il2CppPlatform; abi?: string | undefined } | undefined;
  unityVersion?: string | undefined;
  /** Where the version was read, relative to the metadata's folder. */
  versionSource?: string | undefined;
}

/** How many folders above the metadata's folder are searched. */
const MAX_UP = 6;

async function isFile(p: string): Promise<boolean> {
  return (await fs.stat(p).catch(() => undefined))?.isFile() ?? false;
}

async function head(p: string, n: number): Promise<Uint8Array | undefined> {
  const fh = await fs.open(p, 'r').catch(() => undefined);
  if (!fh) return undefined;
  try {
    const b = Buffer.alloc(n);
    const { bytesRead } = await fh.read(b, 0, n, 0);
    return new Uint8Array(b.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

/** Binaries next to `dir`, best first: [relative path, platform, ABI, engine binary]. */
function candidates(): [string, Il2CppPlatform, string | undefined, string | undefined][] {
  return [
    ...ANDROID_ABIS.map((abi): [string, Il2CppPlatform, string, string] => [`lib/${abi}/libil2cpp.so`, 'android', abi, `lib/${abi}/libunity.so`]),
    ['GameAssembly.dll', 'windows', undefined, 'UnityPlayer.dll'],
    ['GameAssembly.so', 'linux', undefined, 'UnityPlayer.so'],
    ['Frameworks/GameAssembly.dylib', 'macos', undefined, 'Frameworks/UnityPlayer.dylib'],
    ['Contents/Frameworks/GameAssembly.dylib', 'macos', undefined, 'Contents/Frameworks/UnityPlayer.dylib'],
    ['Frameworks/UnityFramework.framework/UnityFramework', 'ios', undefined, 'Frameworks/UnityFramework.framework/UnityFramework'],
  ];
}

export async function findIl2CppGame(metadataPath: string): Promise<Il2CppGame> {
  const metaDir = path.dirname(path.resolve(metadataPath));
  const rel = (p: string): string => path.relative(metaDir, p).split(path.sep).join('/');
  const game: Il2CppGame = {};

  const txt = path.join(metaDir, 'unity-version.txt');
  if (await isFile(txt)) {
    const v = (await fs.readFile(txt, 'utf8')).trim();
    if (isUnityVersion(v)) {
      game.unityVersion = v;
      game.versionSource = 'unity-version.txt';
    }
  }

  let engine: string | undefined;
  let dir = metaDir;
  for (let up = 0; up <= MAX_UP; up++) {
    if (!game.unityVersion && up >= 1 && up <= 3) {
      for (const name of ['globalgamemanagers', 'data.unity3d', 'mainData']) {
        const f = path.join(dir, name);
        const h = (await isFile(f)) ? await head(f, 256) : undefined;
        const v = h ? unityVersionFromHeader(h) : undefined;
        if (v) {
          game.unityVersion = v;
          game.versionSource = rel(f);
          break;
        }
      }
    }
    if (!game.binary) {
      for (const [file, platform, abi, eng] of candidates()) {
        const f = path.join(dir, ...file.split('/'));
        if (await isFile(f)) {
          game.binary = { path: f, platform, abi };
          engine = eng ? path.join(dir, ...eng.split('/')) : undefined;
          break;
        }
      }
    }
    if (game.binary && game.unityVersion) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!game.unityVersion && engine) {
    const v = await unityVersionFromBinaryFile(engine);
    if (v) {
      game.unityVersion = v;
      game.versionSource = rel(engine);
    }
  }
  return game;
}
