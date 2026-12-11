import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerOutcome } from '../types.js';
import { DEFAULT_LIMITS } from '../archive/limits.js';
import {
  bundleCompressionName,
  bundleFileKind,
  bundleFileNames,
  readUnityBundle,
  unpackUnityBundle,
  whyNotUnpacked,
  type UnityBundle,
} from '../mobile/unityBundle.js';
import { formatBytes } from '../util/bytes.js';

/**
 * Unity asset bundles (UnityFS): the Unity version, the files inside and how they are
 * compressed, and the files unpacked to files/ when the data is stored or LZ4. The
 * objects inside (textures, meshes, scenes) are Unity's serialized format, which tools
 * such as AssetRipper read; Decompilator does not run them.
 */
export class UnityBundleHandler implements Handler {
  readonly id = 'mobile-unity-bundle';
  readonly displayName = 'Unity asset bundle: list and unpack (built in)';
  readonly formats = ['unity-bundle'];
  readonly priority = 60;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const fh = await fs.open(ctx.input.path, 'r');
    try {
      const read = async (at: number, length: number): Promise<Uint8Array> => {
        const buf = Buffer.alloc(length);
        const { bytesRead } = await fh.read(buf, 0, length, at);
        return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
      };
      ctx.progress.report({ message: 'reading the bundle…' });
      const bundle = await readUnityBundle(read, ctx.input.size);
      const names = bundleFileNames(bundle.files);
      const total = bundle.files.reduce((n, f) => n + f.size, 0);
      const maxBytes = Math.min(DEFAULT_LIMITS.maxTotalBytes, ctx.budget?.bytes ?? Infinity);
      const maxFiles = Math.min(DEFAULT_LIMITS.maxEntries, ctx.budget?.files ?? Infinity);
      let notUnpacked = whyNotUnpacked(bundle);
      if (!notUnpacked && total > maxBytes) notUnpacked = `its files add up to ${formatBytes(total)}, more than the ${formatBytes(maxBytes)} this run may write`;
      if (!notUnpacked && bundle.files.length > maxFiles) notUnpacked = `it holds ${bundle.files.length} files, more than the ${maxFiles} this run may write`;
      if (!notUnpacked && bundle.files.length > 0) {
        ctx.progress.report({ message: `unpacking ${bundle.files.length} files…` });
        await unpackUnityBundle(read, bundle, path.join(ctx.outDir, 'files'), names, ctx.signal);
      }
      await fs.writeFile(path.join(ctx.outDir, 'index.md'), report(ctx.input.name, bundle, names, total, notUnpacked), 'utf8');
      return { ok: true, primary: 'index.md', language: 'markdown', warnings: notUnpacked ? [`The files were listed, not unpacked: ${notUnpacked}.`] : [] };
    } finally {
      await fh.close();
    }
  }
}

function report(name: string, b: UnityBundle, names: readonly string[], total: number, notUnpacked: string | undefined): string {
  const dataKinds = [...new Set(b.blocks.map((x) => bundleCompressionName(x.compression)))];
  const md = [
    `# ${name}`,
    '',
    `Unity asset bundle (UnityFS format ${b.format}), ${b.unityVersion ? `built with Unity ${b.unityVersion}` : 'with its Unity version stripped'}.`,
    '',
    `- Files inside: ${b.files.length} (${formatBytes(total)})`,
    `- Compression: file list ${bundleCompressionName(b.infoCompression)}; data ${dataKinds.length > 0 ? dataKinds.join(', ') : 'none'} in ${b.blocks.length} block${b.blocks.length === 1 ? '' : 's'}`,
    notUnpacked ? `- Not unpacked: ${notUnpacked}.` : '- Unpacked to files/',
    '',
    '| File | Size | What it holds |',
    '|---|---|---|',
    ...b.files.map((f, i) => {
      const n = names[i] ?? f.path;
      const label = notUnpacked ? cell(f.path) : `[${cell(f.path)}](files/${n.split('/').map(encodeURIComponent).join('/')})`;
      return `| ${label} | ${formatBytes(f.size)} | ${bundleFileKind(f.path)} |`;
    }),
    '',
    '## What this is',
    '',
    "An asset bundle carries a Unity game's assets, not its code. The serialized files hold Unity objects (textures, meshes, prefabs, scenes, the data of the game's scripts); .resS and .resource files hold the bulk data they point to. Decompilator lists and unpacks them but does not read the objects: AssetRipper (GPL-3.0) or AssetStudio (MIT), separate programs, open this bundle and export the assets.",
    '',
  ];
  return md.join('\n');
}

function cell(s: string): string {
  return s.replace(/\|/g, '\\|');
}
