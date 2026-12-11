import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { DEFAULT_LIMITS, LimitError, LimitTracker } from '../archive/limits.js';
import { OutputTree, type Target } from '../archive/outputTree.js';
import { openFileSource, type ByteSource } from '../detect/source.js';
import { errorMessage, type Logger, nullLogger } from '../types.js';
import { formatBytes } from '../util/bytes.js';
import { extractEntry, readCArchive, readEntry, subSource, type CArchive, type CArchiveEntry } from './carchive.js';
import { parseVersion, readPycHeader, releaseMagic, versionFromPyvers, versionText } from './pyc.js';
import { pythonVersionFromMagic } from '../detect/pyc.js';
import { PYZ_DATA, PYZ_NAMESPACE, PYZ_PACKAGE, isPyz, keyFromModule, pyzKey, readPyz, readPyzEntry, type Pyz, type PyzKey } from './pyz.js';
import { isPyInstallerInternal } from './stdlib.js';
import type { FrozenApp } from './frozen.js';

/**
 * Unpacks a PyInstaller program (any OS, onefile or onedir, PyInstaller 2.0 to 6.x)
 * or a bare PYZ archive: every Python code object comes back as a CodeItem, every
 * other file is written under `filesDir`.
 */

export interface PyInstallerOptions {
  /** Where the archive's other files (libraries, data) go. */
  filesDir: string;
  signal?: AbortSignal | undefined;
  /** File offset of the cookie, if detection saw it. */
  cookieHint?: number | undefined;
  logger?: Logger | undefined;
  onProgress?: ((message: string) => void) | undefined;
}

/** Bootstrap scripts PyInstaller adds before the program's own ('s' entries). */
function isBootstrapScript(name: string): boolean {
  return /^(pyiboot\d|pyi_rth_|_pyi_|pyi_splash)/.test(name) || isPyInstallerInternal(name);
}

/** Which PyInstaller made the archive, from the loader modules it carries. */
function builderHint(archive: CArchive, moduleHeaders: boolean | undefined): string {
  const names = new Set(archive.entries.map((e) => e.name));
  if (archive.cookie.size === 24) return 'PyInstaller 2.0 or older';
  if (names.has('pyimod01_archive') || archive.entries.some((e) => e.typecode === 'n')) return 'PyInstaller 6';
  if (names.has('pyimod02_archive') || names.has('pyimod03_importers')) {
    return moduleHeaders === false ? 'PyInstaller 5.3 to 5.x' : 'PyInstaller 3 to 5';
  }
  if (names.has('pyi_archive') || names.has('_pyi_bootstrap') || names.has('pyi_carchive')) return 'PyInstaller 2';
  return 'PyInstaller';
}

export async function extractPyInstaller(filePath: string, opts: PyInstallerOptions): Promise<FrozenApp> {
  // Files at the top of the archive go straight into this folder: it must exist first.
  await fs.mkdir(opts.filesDir, { recursive: true });
  const src = await openFileSource(filePath);
  try {
    const head = await src.read(0, 16);
    if (isPyz(head)) return await fromBarePyz(src, opts);
    return await fromCArchive(filePath, src, opts);
  } finally {
    await src.close();
  }
}

async function fromBarePyz(src: ByteSource, opts: PyInstallerOptions): Promise<FrozenApp> {
  const app = emptyApp('PyInstaller PYZ archive');
  const pyz = await readPyz(src);
  app.version = pyz.version;
  app.magic = pyz.magic;
  app.facts.push(`A PyInstaller PYZ archive (Python ${pyz.version ? versionText(pyz.version) : 'unknown'}, ${pyz.entries.length} entries).`);
  app.warnings.push(...pyz.problems);
  await addPyz(app, src, pyz, undefined, opts, new LimitTracker(DEFAULT_LIMITS), new OutputTree(opts.filesDir));
  return app;
}

function emptyApp(kind: string): FrozenApp {
  return { kind, version: undefined, magic: undefined, items: [], facts: [], warnings: [], files: 0, bytes: 0, encryption: undefined, onedir: false };
}

async function fromCArchive(filePath: string, src: ByteSource, opts: PyInstallerOptions): Promise<FrozenApp> {
  const logger = opts.logger ?? nullLogger;
  const archive = await readCArchive(src, { hint: opts.cookieHint });
  if (!archive) {
    throw new Error('No PyInstaller archive was found: the "MEI" cookie at the end of the file is missing or damaged.');
  }
  const { cookie } = archive;
  const app = emptyApp('PyInstaller');
  app.warnings.push(...archive.problems);
  const cookieVersion = versionFromPyvers(cookie.pyvers);
  const tracker = new LimitTracker(DEFAULT_LIMITS);
  const tree = new OutputTree(opts.filesDir);

  // Loader modules ('m'/'M') carried a .pyc header before PyInstaller 5.3.
  const modules = archive.entries.filter((e) => e.typecode === 'm' || e.typecode === 'M');
  let moduleHeaders: boolean | undefined;
  const moduleData = new Map<CArchiveEntry, Uint8Array>();
  for (const e of modules) {
    try {
      const data = await readEntry(src, archive, e);
      moduleData.set(e, data);
      const h = readPycHeader(data);
      moduleHeaders ??= h !== undefined;
      if (h && app.magic === undefined) app.magic = h.magic;
    } catch (err) {
      app.warnings.push(`The loader module "${e.name}" could not be read: ${errorMessage(err)}.`);
    }
  }

  // The PYZ decides the exact version: it carries the magic of the Python that built it.
  const pyzEntries = archive.entries.filter((e) => e.typecode === 'z');
  const pyzs: { entry: CArchiveEntry; src: ByteSource; pyz: Pyz }[] = [];
  for (const e of pyzEntries) {
    if (e.compressed) {
      app.warnings.push(`The PYZ archive "${e.name}" is itself compressed, which PyInstaller never does; it was skipped.`);
      continue;
    }
    const sub = subSource(src, cookie.start + e.offset, e.length);
    try {
      const pyz = await readPyz(sub, cookieVersion);
      pyzs.push({ entry: e, src: sub, pyz });
      app.magic = pyz.magic;
    } catch (err) {
      app.warnings.push(`The PYZ archive "${e.name}" could not be read: ${errorMessage(err)}.`);
    }
  }
  app.version = pyzs[0]?.pyz.version ?? (app.magic !== undefined ? parseVersion(pythonVersionFromMagic(app.magic)) : undefined) ?? cookieVersion;
  if (app.version && app.magic === undefined) app.magic = releaseMagic(app.version);
  if (cookieVersion && app.version && versionText(cookieVersion) !== versionText(app.version)) {
    app.warnings.push(`The archive says Python ${versionText(cookieVersion)}, but its bytecode is Python ${versionText(app.version)}; the bytecode's version is used.`);
  }

  const builder = builderHint(archive, moduleHeaders);
  app.kind = builder;
  const binaries = archive.entries.filter((e) => e.typecode === 'b').length;
  app.onedir = binaries === 0;
  app.facts.push(
    `${builder} program, Python ${app.version ? versionText(app.version) : 'unknown'}${cookie.pythonLibrary ? ` (${cookie.pythonLibrary})` : ''}.`,
    `Archive: ${archive.entries.length} entries, ${formatBytes(cookie.length)}, from offset ${cookie.start} of the file.`,
    app.onedir
      ? 'One-folder build: this file holds the program\'s Python code; its libraries and data files are in the folder next to it.'
      : `One-file build: the archive holds the libraries and data files too (${binaries} binaries).`,
  );
  if (archive.options.length > 0) app.facts.push(`Runtime options: ${archive.options.join('; ')}.`);

  // Encryption (PyInstaller 3 to 5 with --key): the key module travels in the archive.
  let key: PyzKey | undefined;
  const keyEntry = modules.find((e) => /(^|\.)pyimod00_crypto_key$|_crypto_key$/.test(e.name));
  if (keyEntry) {
    const data = moduleData.get(keyEntry);
    const text = data && app.version ? keyFromModule(data, app.version) : undefined;
    if (text) key = pyzKey(text);
    else app.warnings.push('The archive is encrypted, but its key module could not be read.');
  }

  // Bootstrap modules first, then scripts in archive order, then the PYZ.
  for (const e of modules) {
    const data = moduleData.get(e);
    if (!data) continue;
    const h = readPycHeader(data);
    app.items.push({
      name: e.name,
      role: 'internal',
      isPackage: e.typecode === 'M',
      marshal: h ? data.subarray(h.size) : data,
      problem: undefined,
      origin: 'loader module',
    });
  }
  for (const e of archive.entries.filter((x) => x.typecode === 's')) {
    try {
      const data = await readEntry(src, archive, e);
      const h = readPycHeader(data);
      app.items.push({
        name: e.name,
        role: isBootstrapScript(e.name) ? 'internal' : 'entry',
        isPackage: false,
        marshal: h ? data.subarray(h.size) : data,
        problem: undefined,
        origin: 'script',
      });
    } catch (err) {
      app.items.push({ name: e.name, role: 'entry', isPackage: false, marshal: undefined, problem: `could not be read: ${errorMessage(err)}`, origin: 'script' });
    }
  }
  for (const { src: sub, pyz } of pyzs) {
    app.warnings.push(...pyz.problems);
    await addPyz(app, sub, pyz, key, opts, tracker, tree);
  }

  // Everything else: libraries, data, splash screen, zip files.
  const symlinks: string[] = [];
  const dependencies: string[] = [];
  let done = 0;
  const others = archive.entries.filter((e) => !['s', 'm', 'M', 'z'].includes(e.typecode));
  for (const e of others) {
    if (opts.signal?.aborted) throw abortError();
    if (e.typecode === 'n') {
      symlinks.push(e.name);
      continue;
    }
    if (e.typecode === 'd') {
      dependencies.push(e.name);
      continue;
    }
    if (++done % 50 === 0) opts.onProgress?.(`unpacking files: ${done} of ${others.length}`);
    tracker.countEntry();
    let target: Target;
    try {
      target = await tree.file(e.name);
    } catch (err) {
      app.warnings.push(`Skipped "${e.name}": ${errorMessage(err)}.`);
      continue;
    }
    if (!target.ok) {
      app.warnings.push(`Skipped "${e.name}": ${target.reason}.`);
      continue;
    }
    try {
      await extractEntry(filePath, archive, e, target.abs, tracker, opts.signal);
      app.files++;
    } catch (err) {
      if (err instanceof LimitError || opts.signal?.aborted) throw err;
      app.warnings.push(`Could not unpack "${e.name}": ${errorMessage(err)}.`);
      await fs.rm(target.abs, { force: true }).catch(() => undefined);
    }
  }
  app.bytes = tracker.totalBytes;
  if (symlinks.length > 0) app.facts.push(`${symlinks.length} symbolic link(s) in the archive were not created (for example ${symlinks.slice(0, 3).join(', ')}).`);
  if (dependencies.length > 0) app.facts.push(`Files shared with other programs of the same build: ${dependencies.slice(0, 5).join(', ')}${dependencies.length > 5 ? '…' : ''}.`);
  if (tree.renamed > 0) app.warnings.push(`${tree.renamed} file name(s) were changed to be safe on this system.`);
  logger.debug(`pyinstaller: ${app.items.length} code objects, ${app.files} files`);
  return app;
}

async function addPyz(app: FrozenApp, src: ByteSource, pyz: Pyz, key: PyzKey | undefined, opts: PyInstallerOptions, tracker: LimitTracker, tree: OutputTree): Promise<void> {
  let encrypted = 0;
  let opened = 0;
  let n = 0;
  for (const e of pyz.entries) {
    if (opts.signal?.aborted) throw abortError();
    if (++n % 200 === 0) opts.onProgress?.(`reading modules: ${n} of ${pyz.entries.length}`);
    if (e.type === PYZ_NAMESPACE) continue;
    const content = await readPyzEntry(src, e, key);
    if (!content.ok) {
      if (content.encrypted) encrypted++;
      if (e.type !== PYZ_DATA) {
        app.items.push({ name: e.name, role: 'module', isPackage: e.type === PYZ_PACKAGE, marshal: undefined, problem: content.reason, origin: 'PYZ' });
      }
      continue;
    }
    if (content.decrypted) {
      encrypted++;
      opened++;
    }
    if (e.type === PYZ_DATA) {
      tracker.countEntry();
      const target = await tree.file(e.name.replace(/\\/g, '/'));
      if (target.ok) {
        await fs.mkdir(path.dirname(target.abs), { recursive: true });
        await fs.writeFile(target.abs, content.data);
        app.files++;
      }
      continue;
    }
    app.items.push({ name: e.name, role: 'module', isPackage: e.type === PYZ_PACKAGE, marshal: content.data, problem: undefined, origin: 'PYZ' });
  }
  if (encrypted > 0) {
    app.encryption = { entries: encrypted, opened, key: key?.key, mode: key?.mode };
    if (opened === encrypted) {
      app.facts.push(`The modules were encrypted (PyInstaller --key, AES-128 ${key?.mode === 'aes-128-cfb8' ? 'CFB' : 'CTR'}); the key was in the archive ("${key?.key ?? ''}") and all ${opened} were decrypted.`);
    } else if (opened > 0) {
      app.warnings.push(`${encrypted - opened} of ${encrypted} encrypted modules could not be decrypted with the key found in the archive.`);
    } else {
      app.warnings.push(
        key
          ? `The ${encrypted} modules are encrypted and the key found in the archive does not open them (a modified PyInstaller?). Only the entry scripts can be decompiled.`
          : `The ${encrypted} modules are encrypted (PyInstaller --key) and the key is not in the archive, so they cannot be decrypted. Only the entry scripts can be decompiled.`,
      );
    }
  }
}

function abortError(): Error {
  const err = new Error('cancelled');
  err.name = 'AbortError';
  return err;
}

