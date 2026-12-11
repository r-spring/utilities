import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { extractZip } from '../archive/zipExtract.js';
import { readZipDirectory } from '../archive/zipReader.js';
import { openFileSource, type ByteSource } from '../detect/source.js';
import { peResources, type PeResource } from '../detect/peResources.js';
import { pythonVersionFromMagic } from '../detect/pyc.js';
import { errorMessage } from '../types.js';
import { latin1 } from '../util/bytes.js';
import { MarshalError, loadCode, splitSequence, type PyVersion } from './marshal.js';
import { parseVersion, readPycHeader, releaseMagic, versionText } from './pyc.js';
import type { CodeItem, FrozenApp } from './frozen.js';

/**
 * py2exe (Windows): the program's scripts are a marshalled list of code objects in
 * the resource PYTHONSCRIPT/1, after a small header:
 *
 *   int32 magic 0x78563412, int32 optimize, int32 unbuffered, int32 length of the code,
 *   the library's zip path (NUL-terminated; empty when the library is appended to the exe),
 *   marshal.dumps([code, ...])
 *
 * The first code objects are py2exe's own start-up code (boot_common.py, "<bootstrap2>",
 * "<install zipextimporter>", "<boot hacks>"); then the program's scripts. The
 * imported modules are .pyc files in a zip: appended to the exe, or library.zip
 * beside it.
 */

export const PY2EXE_MAGIC = 0x78563412;
export const PY2EXE_RESOURCE = 'PYTHONSCRIPT';

export interface Py2exeHeader {
  optimize: number;
  unbuffered: number;
  zipPath: string;
  code: Uint8Array;
}

export function parseScriptResource(data: Uint8Array): Py2exeHeader | undefined {
  if (data.length < 17) return undefined;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0, true) !== PY2EXE_MAGIC) return undefined;
  const optimize = view.getInt32(4, true);
  const unbuffered = view.getInt32(8, true);
  const length = view.getInt32(12, true);
  const nul = data.indexOf(0, 16);
  if (nul < 0 || length < 0 || nul + 1 + length > data.length) return undefined;
  return { optimize, unbuffered, zipPath: latin1(data, 16, nul), code: data.subarray(nul + 1, nul + 1 + length) };
}

/** The script resource, if this PE file has one. */
export async function findScriptResource(src: ByteSource, head: Uint8Array): Promise<PeResource | undefined> {
  return (await peResources(src, head, [PY2EXE_RESOURCE])).find((r) => r.size >= 17);
}

/** "python311.dll" (imported or embedded) names the Python version. */
export function versionFromDllName(bytes: Uint8Array): PyVersion | undefined {
  const m = /python(\d)(\d{1,2})(?:_d)?\.dll/i.exec(latin1(bytes));
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : undefined;
}

/** Versions to try when none is named; one layout covers 3.11 to 3.14, another 3.8 to 3.10. */
const LAYOUT_GUESSES: PyVersion[] = ['3.12', '3.11', '3.13', '3.14', '3.10', '3.9', '3.8', '3.7', '3.6', '3.5', '3.4', '2.7'].map((v) => ({
  major: Number(v.split('.')[0]),
  minor: Number(v.split('.')[1]),
}));

/** Split the code list for a version; undefined when it does not read as that version. */
function splitScripts(code: Uint8Array, version: PyVersion): Uint8Array[] | undefined {
  try {
    const items = splitSequence(code, version);
    for (const item of items) loadCode(item, version);
    return items;
  } catch (err) {
    if (err instanceof MarshalError) return undefined;
    throw err;
  }
}

export interface Py2exeOptions {
  filesDir: string;
  signal?: AbortSignal | undefined;
  onProgress?: ((message: string) => void) | undefined;
}

export async function extractPy2exe(filePath: string, opts: Py2exeOptions): Promise<FrozenApp> {
  await fs.mkdir(opts.filesDir, { recursive: true });
  const app: FrozenApp = { kind: 'py2exe', version: undefined, magic: undefined, items: [], facts: [], warnings: [], files: 0, bytes: 0, encryption: undefined, onedir: false };
  const src = await openFileSource(filePath);
  let header: Py2exeHeader | undefined;
  let dllVersion: PyVersion | undefined;
  let appended = false;
  try {
    const head = await src.read(0, 4096);
    const res = await findScriptResource(src, head);
    if (!res) throw new Error('This program has no py2exe script resource (PYTHONSCRIPT).');
    header = parseScriptResource(await src.read(res.offset, Math.min(res.size, 64 * 1024 * 1024)));
    if (!header) throw new Error('The py2exe script resource is damaged.');
    dllVersion = versionFromDllName(await src.read(0, Math.min(src.size, 8 * 1024 * 1024)));
    appended = (await readZipDirectory(src).catch(() => undefined)) !== undefined;
  } finally {
    await src.close();
  }

  // The library: appended to the exe, or the zip the header names, beside it.
  let library: string | undefined;
  if (appended) {
    library = filePath;
    app.facts.push('The library (imported modules) is appended to the program.');
  } else if (header.zipPath) {
    const beside = path.join(path.dirname(filePath), path.basename(header.zipPath.replace(/\\/g, '/')));
    if (await fs.stat(beside).then((s) => s.isFile()).catch(() => false)) {
      library = beside;
      app.facts.push(`The library (imported modules) is ${path.basename(beside)}, beside the program.`);
    } else {
      app.warnings.push(`The imported modules are in "${header.zipPath}" next to the program, which is not there; only the program's own scripts come back.`);
    }
  }

  let pycVersion: PyVersion | undefined;
  if (library) {
    opts.onProgress?.('unpacking the library…');
    const result = await extractZip(library, opts.filesDir, { signal: opts.signal });
    app.warnings.push(...result.warnings.slice(0, 5));
    for (const rel of result.written) {
      if (!/\.py[co]$/i.test(rel)) {
        app.files++;
        continue;
      }
      const abs = path.join(opts.filesDir, ...rel.split('/'));
      const bytes = new Uint8Array(await fs.readFile(abs));
      const h = readPycHeader(bytes);
      if (!h?.version) {
        app.files++;
        continue;
      }
      pycVersion ??= h.version;
      app.magic ??= h.magic;
      const parts = rel.replace(/\.py[co]$/i, '').split('/');
      const isPackage = parts[parts.length - 1] === '__init__';
      if (isPackage) parts.pop();
      app.items.push({ name: parts.join('.'), role: 'module', isPackage, marshal: bytes.subarray(h.size), problem: undefined, origin: 'library' });
      await fs.rm(abs, { force: true });
    }
    app.bytes = result.bytes;
    // Packages whose only files were .pyc leave empty folders behind.
    await pruneEmpty(opts.filesDir);
  }

  // The version: the library's bytecode, else the Python DLL's name, else the layout that reads.
  let scripts: Uint8Array[] | undefined;
  let version = pycVersion ?? dllVersion;
  if (version) scripts = splitScripts(header.code, version);
  if (!scripts) {
    for (const guess of LAYOUT_GUESSES) {
      scripts = splitScripts(header.code, guess);
      if (scripts) {
        if (version) app.warnings.push(`The scripts do not read as Python ${versionText(version)}; they read as Python ${versionText(guess)}.`);
        else app.warnings.push(`The Python version is not named anywhere; the scripts read as Python ${versionText(guess)}, which may be off by a version or two (the same layout covers 3.8 to 3.10 and 3.11 to 3.14).`);
        version = guess;
        break;
      }
    }
  }
  if (!scripts || !version) throw new Error('The py2exe scripts could not be read as Python bytecode of any version.');
  app.version = version;
  app.magic ??= releaseMagic(version);
  app.facts.unshift(
    `py2exe program, Python ${versionText(version)}${pycVersion ? '' : dllVersion ? ' (from the name of its Python DLL)' : ''}.`,
    `Optimize level ${header.optimize}${header.unbuffered ? ', unbuffered output' : ''}.`,
  );

  const items: CodeItem[] = [];
  scripts.forEach((marshal, i) => {
    let filename = '';
    try {
      filename = loadCode(marshal, version).filename;
    } catch (err) {
      app.warnings.push(`Script ${i + 1} could not be read: ${errorMessage(err)}.`);
    }
    const base = filename.replace(/\\/g, '/').split('/').pop() ?? '';
    // py2exe's own start-up code: "<bootstrap2>", "<boot hacks>", and its boot_common.py.
    const internal = filename.startsWith('<') || filename === '' || /^boot_\w+\.py$/i.test(base);
    // "<boot hacks>" can occur more than once: numbered. Real files keep their name.
    const name = filename.startsWith('<') || filename === '' ? `${i}_${filename.replace(/[<>]/g, '').trim().replace(/[^\w.-]+/g, '_') || 'start'}` : base.replace(/\.pyw?$/i, '') || `script${i}`;
    items.push({ name, role: internal ? 'internal' : 'entry', isPackage: false, marshal, problem: undefined, origin: 'script' });
  });
  app.items.unshift(...items);
  if (pycVersion && dllVersion && versionText(pycVersion) !== versionText(dllVersion)) {
    app.warnings.push(`The library's bytecode is Python ${versionText(pycVersion)}, but the program loads ${versionText(dllVersion)}.`);
  }
  if (app.magic === undefined) app.magic = releaseMagic(version);
  // pythonVersionFromMagic keeps the magic honest when the library had one.
  if (app.magic !== undefined && !parseVersion(pythonVersionFromMagic(app.magic))) app.magic = releaseMagic(version);
  return app;
}

/** Removes empty folders under `dir` (and `dir` itself when it ends up empty). */
async function pruneEmpty(dir: string): Promise<boolean> {
  let empty = true;
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory() && (await pruneEmpty(path.join(dir, e.name)))) continue;
    empty = false;
  }
  if (empty) await fs.rmdir(dir).catch(() => undefined);
  return empty;
}