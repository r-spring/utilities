import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { errorMessage } from '../types.js';
import { matchAt, u32le } from '../util/bytes.js';
import { resolveInside, sanitizeEntryPath } from '../archive/safePath.js';
import {
  STORE_MAGIC,
  decodeAssembly,
  discreteAssemblyName,
  isCompressedAssembly,
  parseAssemblyStore,
  parseStoreManifest,
  storeEntryFileName,
  unwrapElf,
  type AssemblyCompression,
} from './xamarin.js';

/**
 * Turn the managed code of a .NET for Android / Xamarin app, in whichever layout it was
 * packed, into plain .dll files ILSpy can read.
 */

export interface UnpackedAssembly {
  /** Relative to `outDir`, "/" separated. */
  rel: string;
  name: string;
  size: number;
  compression: AssemblyCompression;
  /** Where it came from: the store or file name. */
  source: string;
  debug: boolean;
}

export interface UnpackReport {
  assemblies: UnpackedAssembly[];
  /** One line per store read: "assemblies.blob: format 1, 120 assemblies". */
  stores: string[];
  warnings: string[];
  /** Entries a v3 store marks as not present. */
  ignored: number;
}

const MAX_INPUT = 1024 * 1024 * 1024;

export interface DotnetInput {
  /** File on disk. */
  path: string;
  /** Its name in the package ("lib/arm64-v8a/libassemblies.arm64-v8a.blob.so"). */
  name: string;
}

/**
 * Unpack stores, compressed and wrapped assemblies into `outDir/sub/`. Assemblies with the
 * same name are written once (the first wins: pass the best ABI first).
 */
export async function unpackDotnet(inputs: readonly DotnetInput[], outDir: string, opts: { sub?: string; manifestText?: string | undefined; signal?: AbortSignal } = {}): Promise<UnpackReport> {
  const sub = opts.sub ?? 'managed';
  const report: UnpackReport = { assemblies: [], stores: [], warnings: [], ignored: 0 };
  const written = new Set<string>();
  const manifest = opts.manifestText ? parseStoreManifest(opts.manifestText) : undefined;

  const write = async (name: string, data: Uint8Array, compression: AssemblyCompression, source: string, debug?: Uint8Array, config?: Uint8Array): Promise<void> => {
    const clean = sanitizeEntryPath(name);
    if (!clean.ok) {
      report.warnings.push(`${source}: skipped an assembly named "${name}": ${clean.reason}.`);
      return;
    }
    const key = clean.path.toLowerCase();
    if (written.has(key)) return;
    written.add(key);
    const rel = `${sub}/${clean.path}`;
    const abs = resolveInside(outDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, data);
    if (debug && debug.length > 0) await fs.writeFile(abs.replace(/\.(dll|exe)$/i, '') + '.pdb', debug);
    if (config && config.length > 0) await fs.writeFile(`${abs}.config`, config);
    report.assemblies.push({ rel, name: clean.path, size: data.length, compression, source, debug: (debug?.length ?? 0) > 0 });
  };

  for (const input of inputs) {
    if (opts.signal?.aborted) break;
    const base = input.name.slice(input.name.lastIndexOf('/') + 1);
    let bytes: Uint8Array;
    try {
      const st = await fs.stat(input.path);
      if (st.size > MAX_INPUT) {
        report.warnings.push(`${input.name}: skipped, it is larger than 1 GB.`);
        continue;
      }
      bytes = await fs.readFile(input.path);
    } catch (err) {
      report.warnings.push(`${input.name}: cannot be read: ${errorMessage(err)}`);
      continue;
    }
    try {
      const { data, wrapped } = await unwrapElf(bytes);
      if (u32le(data, 0) === STORE_MAGIC) {
        const store = await parseAssemblyStore(bytes, manifest);
        const where = [store.abi, store.wrapped ? 'in a shared library' : ''].filter(Boolean).join(', ');
        report.stores.push(`${input.name}: assembly store format ${store.format}${where ? ` (${where})` : ''}, ${store.entries.length} assemblies`);
        if (store.format === 1 && !manifest) report.warnings.push(`${input.name}: assemblies.manifest is missing, so the assemblies get numbers instead of names.`);
        for (const e of store.entries) {
          if (e.ignored) {
            report.ignored++;
            continue;
          }
          const fileName = storeEntryFileName(e, `assembly-${store.storeId ?? 0}-`);
          try {
            const dec = decodeAssembly(e.data);
            await write(fileName, dec.data, dec.compression, base, e.debug, e.config);
          } catch (err) {
            report.warnings.push(`${input.name}: ${fileName} could not be unpacked: ${errorMessage(err)}`);
          }
        }
        continue;
      }
      if (isCompressedAssembly(data) || matchAt(data, 0, 'MZ')) {
        const name = wrapped ? (discreteAssemblyName(base) ?? base.replace(/\.so$/i, '')) : base;
        const dec = decodeAssembly(data);
        await write(name, dec.data, dec.compression, base);
        continue;
      }
      report.warnings.push(`${input.name}: holds no assembly Decompilator recognises.`);
    } catch (err) {
      report.warnings.push(`${input.name}: ${errorMessage(err)}`);
    }
  }
  return report;
}
