import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { bufferSource } from '../src/core/detect/source.js';
import { detectBytes } from '../src/core/detect/index.js';
import { createDefaultHandlers } from '../src/core/handlers/index.js';
import { pycStem } from '../src/core/handlers/python.js';
import { nullProgress } from '../src/core/types.js';
import type { DecompileOutcome } from '../src/core/dispatcher.js';
import type { CacheEntry } from '../src/core/cache.js';
import { MarshalError, loadCode, loads, nestedCode, splitSequence, type PyVersion } from '../src/core/python/marshal.js';
import { extractPy2exe, parseScriptResource } from '../src/core/python/py2exe.js';
import { peResources } from '../src/core/detect/peResources.js';
import { buildPyc, pycdcMagic, pycdcQuality, readPycHeader, releaseMagic, versionFromPyvers } from '../src/core/python/pyc.js';
import { findCookie, readCArchive, readEntry } from '../src/core/python/carchive.js';
import { keyFromModule, normalizeKey, pyzKey, readPyz, readPyzEntry } from '../src/core/python/pyz.js';
import { extractPyInstaller } from '../src/core/python/pyinstaller.js';
import { writeFrozenApp } from '../src/core/python/frozen.js';
import { annotateSource, findIncomplete, missingDefsOutline } from '../src/core/python/pycdc.js';
import { harness } from './helpers/handlers.js';
import { listFiles, tempDir, writeFile } from './helpers/tmp.js';
import { buildElf, buildMachO64, buildPe, concat } from './helpers/binaries.js';
import { buildZip, zipOf } from './helpers/zip.js';
import { MAGIC_312, PY312, buildCArchive, buildPyz, code, fakeBootloader, m, py2exeScript, pyc, rsrcSection, sampleModule, type CArchiveSpecEntry } from './helpers/python.js';

const V = (major: number, minor: number): PyVersion => ({ major, minor });
const PY38 = V(3, 8);
const MAGIC_38 = 3413;

function ok(r: DecompileOutcome): CacheEntry {
  if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}: ${r.status === 'failed' ? r.message : ''}`);
  return r.entry;
}

/** A PyInstaller 6 style one-file program: loader modules, bootstrap and main scripts, a PYZ, a library and data. */
function pyInstaller6(): Uint8Array {
  const pyz = buildPyz(MAGIC_312, PY312, [
    { name: 'helpers', type: 0, data: sampleModule(PY312, 'helpers', { stringConst: 'from-helpers' }) },
    { name: 'mypkg', type: 1, data: code(PY312, { name: '<module>', consts: [m.str('package-init'), m.none()] }) },
    { name: 'json', type: 0, data: code(PY312, { name: '<module>' }) },
    { name: 'mypkg/data.txt', type: 2, data: new TextEncoder().encode('package data') },
  ]);
  const entries: CArchiveSpecEntry[] = [
    { name: 'pyi-contents-directory _internal', typecode: 'o', data: new Uint8Array(0) },
    { name: 'pyimod01_archive', typecode: 'm', data: code(PY312, { name: '<module>' }), compress: true },
    { name: 'struct', typecode: 'm', data: code(PY312, { name: '<module>' }), compress: true },
    { name: 'pyiboot01_bootstrap', typecode: 's', data: code(PY312, { name: '<module>' }), compress: true },
    { name: 'pyi_rth_inspect', typecode: 's', data: code(PY312, { name: '<module>' }), compress: true },
    { name: 'myapp', typecode: 's', data: sampleModule(PY312, 'myapp'), compress: true },
    { name: 'PYZ.pyz', typecode: 'z', data: pyz },
    { name: 'libfoo.so', typecode: 'b', data: new Uint8Array(5000).fill(7), compress: true },
    { name: 'assets/config.txt', typecode: 'x', data: new TextEncoder().encode('setting=1') },
  ];
  return concat(fakeBootloader(), buildCArchive(entries, { pyvers: 312, pythonLibrary: 'libpython3.12.so.1.0' }));
}

/** PyInstaller 4/5 with --key: modules carry .pyc headers, the PYZ is encrypted, the key module travels along. */
function pyInstallerEncrypted(mode: 'aes-128-ctr' | 'aes-128-cfb8', withKey = true): Uint8Array {
  const key = 'secret-key';
  const pyz = buildPyz(MAGIC_38, PY38, [{ name: 'business', type: 0, data: sampleModule(PY38, 'business', { stringConst: 'trade-secret' }) }], {
    encrypt: { key, mode },
  });
  const entries: CArchiveSpecEntry[] = [
    { name: 'pyimod02_archive', typecode: 'm', data: pyc(MAGIC_38, PY38, code(PY38, { name: '<module>' })), compress: true },
    ...(withKey
      ? [{ name: 'pyimod00_crypto_key', typecode: 'm', data: pyc(MAGIC_38, PY38, code(PY38, { name: '<module>', consts: [m.str(key), m.none()], names: ['key'] })), compress: true }]
      : []),
    { name: 'main', typecode: 's', data: sampleModule(PY38, 'main'), compress: true },
    { name: 'PYZ-00.pyz', typecode: 'z', data: pyz },
    { name: 'python38.dll', typecode: 'b', data: new Uint8Array(100), compress: true },
  ];
  return concat(fakeBootloader(), buildCArchive(entries, { pyvers: 38, pythonLibrary: 'python38.dll' }));
}

describe('marshal', () => {
  it('reads the plain types, references and long integers', () => {
    const v = PY312;
    expect(loads(m.int(-5), v)).toEqual({ t: 'int', v: -5 });
    expect(loads(m.long(-(2n ** 70n)), v)).toEqual({ t: 'int', v: -(2n ** 70n) });
    expect(loads(m.long(123456789n), v)).toEqual({ t: 'int', v: 123456789 });
    expect(loads(m.float(1.5), v)).toEqual({ t: 'float', v: 1.5 });
    expect(loads(m.str('héllo'), v)).toEqual({ t: 'str', v: 'héllo' });
    const shared = loads(m.smallTuple([m.short('name', true), m.ref(0), m.bool(true)]), v);
    expect(shared).toEqual({ t: 'tuple', items: [{ t: 'str', v: 'name' }, { t: 'str', v: 'name' }, { t: 'bool', v: true }] });
    const d = loads(m.dict([[m.str('a'), m.int(1)]]), v);
    expect(d).toEqual({ t: 'dict', entries: [[{ t: 'str', v: 'a' }, { t: 'int', v: 1 }]] });
  });

  it('reads Python 2 interned strings and their references', () => {
    const o = loads(m.tuple([m.interned('spam'), m.stringRef(0)]), V(2, 7));
    expect(o.t === 'tuple' && o.items.map((x) => (x.t === 'bytes' ? Buffer.from(x.v).toString() : x.t))).toEqual(['spam', 'spam']);
  });

  it.each([V(2, 7), V(3, 6), V(3, 8), V(3, 10), V(3, 11), V(3, 12), V(3, 13), V(3, 14)])('reads code objects of Python %o', (v) => {
    const mod = loadCode(sampleModule(v, 'app'), v);
    expect(mod.name).toBe('<module>');
    const nested = [...nestedCode(mod)].map((n) => n.path.join('.'));
    expect(nested).toEqual(['Greeter', 'Greeter.greet', 'main']);
    const greet = [...nestedCode(mod)].find((n) => n.code.name === 'greet')?.code;
    expect(greet?.varnames).toEqual(['self', 'who']);
    expect(greet?.argcount).toBe(2);
    expect(greet?.qualname).toBe(v.major === 3 && v.minor >= 11 ? 'Greeter.greet' : undefined);
  });

  it('fails cleanly on cut-off or hostile data', () => {
    const data = sampleModule(PY312);
    expect(() => loads(data.subarray(0, data.length - 10), PY312)).toThrow(MarshalError);
    expect(() => loads(Uint8Array.from([0x28, 0xff, 0xff, 0xff, 0x7f]), PY312)).toThrow(/larger than the data/);
    const deep = concat(...Array.from({ length: 50 }, () => Uint8Array.from([0x29, 1])), m.none());
    expect(() => loads(deep, PY312, { maxDepth: 10, maxObjects: 1000 })).toThrow(/nested more than 10/);
    expect(() => loads(Uint8Array.from([0x30]), PY312)).toThrow(/NULL/);
  });
});

describe('.pyc headers', () => {
  it('reads headers of every layout and rebuilds them', () => {
    const body = m.none();
    expect(readPycHeader(pyc(MAGIC_312, PY312, body))).toMatchObject({ magic: 3531, version: PY312, size: 16, hashBased: false });
    expect(readPycHeader(pyc(MAGIC_312, PY312, body, { hashBased: true }))?.hashBased).toBe(true);
    expect(readPycHeader(pyc(3379, V(3, 6), body))).toMatchObject({ version: V(3, 6), size: 12 });
    expect(readPycHeader(pyc(62211, V(2, 7), body))).toMatchObject({ version: V(2, 7), size: 8 });
    expect(readPycHeader(Uint8Array.from([0x12, 0x34, 0x0d, 0x0a, 0, 0, 0, 0]))).toBeUndefined();
    const rebuilt = buildPyc(releaseMagic(V(3, 11)) ?? 0, V(3, 11), body);
    expect(readPycHeader(rebuilt)).toMatchObject({ magic: 3495, version: V(3, 11), size: 16 });
    expect(rebuilt.subarray(16)).toEqual(body);
    expect(releaseMagic(V(3, 14))).toBe(3627);
  });

  it('maps versions to what pycdc accepts and says how good it is', () => {
    expect(pycdcMagic(PY312)).toBe(0x0dcb);
    expect(pycdcMagic(V(3, 5), 3351)).toBe(0x0d17);
    expect(pycdcMagic(V(3, 5), 3350)).toBe(0x0d16);
    expect(pycdcMagic(V(3, 14))).toBeUndefined();
    expect(pycdcQuality(V(2, 7)).quality).toBe('good');
    expect(pycdcQuality(V(3, 8)).quality).toBe('good');
    expect(pycdcQuality(V(3, 10)).quality).toBe('fair');
    expect(pycdcQuality(V(3, 13)).quality).toBe('weak');
    expect(pycdcQuality(V(3, 14))).toMatchObject({ quality: 'none' });
    expect(versionFromPyvers(27)).toEqual(V(2, 7));
    expect(versionFromPyvers(313)).toEqual(V(3, 13));
  });

  it('names a module from its .pyc file name', () => {
    expect(pycStem('mod.cpython-312.pyc')).toBe('mod');
    expect(pycStem('mod.cpython-311.opt-1.pyc')).toBe('mod');
    expect(pycStem('legacy.pyo')).toBe('legacy');
  });
});

describe('PyInstaller CArchive', () => {
  it('finds the real cookie past a bootloader constant and trailing data, and reads the TOC', async () => {
    const program = pyInstaller6();
    const archiveStart = fakeBootloader().length;
    // A code signature after the archive, holding a stray magic of its own.
    const trailer = concat(new Uint8Array(70_000), Uint8Array.from([0x4d, 0x45, 0x49, 0x0c, 0x0b, 0x0a, 0x0b, 0x0e]), new Uint8Array(200).fill(0xee));
    const src = bufferSource(concat(program, trailer));
    const cookie = await findCookie(src);
    expect(cookie).toMatchObject({ start: archiveStart, size: 88, pyvers: 312, pythonLibrary: 'libpython3.12.so.1.0' });
    const archive = await readCArchive(src);
    expect(archive?.options).toEqual(['pyi-contents-directory _internal']);
    expect(archive?.entries.map((e) => `${e.typecode}:${e.name}`)).toEqual([
      'm:pyimod01_archive',
      'm:struct',
      's:pyiboot01_bootstrap',
      's:pyi_rth_inspect',
      's:myapp',
      'z:PYZ.pyz',
      'b:libfoo.so',
      'x:assets/config.txt',
    ]);
    const lib = archive?.entries.find((e) => e.name === 'libfoo.so');
    if (!archive || !lib) throw new Error('no archive');
    expect(lib.compressed).toBe(true);
    expect(await readEntry(src, archive, lib)).toEqual(new Uint8Array(5000).fill(7));
  });

  it('reads the 24-byte cookie of PyInstaller 2.0', async () => {
    const archive = buildCArchive([{ name: 'main', typecode: 's', data: sampleModule(V(2, 7)), compress: true }], { pyvers: 27, cookieSize: 24 });
    const r = await readCArchive(bufferSource(concat(fakeBootloader(), archive)));
    expect(r?.cookie).toMatchObject({ size: 24, pyvers: 27, pythonLibrary: undefined });
    expect(r?.entries.map((e) => e.name)).toEqual(['main']);
  });

  it('finds no archive in a file that only holds the magic', async () => {
    expect(await readCArchive(bufferSource(fakeBootloader()))).toBeUndefined();
  });
});

describe('PYZ archives', () => {
  it('reads a list TOC and a dict TOC', async () => {
    const mod = sampleModule(PY312);
    for (const dictToc of [false, true]) {
      const src = bufferSource(buildPyz(MAGIC_312, PY312, [{ name: 'a.b', type: 0, data: mod }, { name: 'a', type: 1, data: m.none() }], { dictToc }));
      const pyz = await readPyz(src);
      expect(pyz.version).toEqual(PY312);
      expect(pyz.entries.map((e) => [e.name, e.type])).toEqual([
        ['a.b', 0],
        ['a', 1],
      ]);
      const first = pyz.entries[0];
      if (!first) throw new Error('no entry');
      expect(await readPyzEntry(src, first, undefined)).toEqual({ ok: true, data: new Uint8Array(mod), decrypted: false });
    }
  });

  it.each(['aes-128-ctr', 'aes-128-cfb8'] as const)('decrypts %s entries with the key from the archive', async (mode) => {
    const mod = sampleModule(PY38);
    const src = bufferSource(buildPyz(MAGIC_38, PY38, [{ name: 'secret', type: 0, data: mod }], { encrypt: { key: 'abc', mode } }));
    const pyz = await readPyz(src);
    const entry = pyz.entries[0];
    if (!entry) throw new Error('no entry');
    expect(await readPyzEntry(src, entry, undefined)).toMatchObject({ ok: false, encrypted: true });
    const key = pyzKey('abc');
    expect(key.key).toBe('0000000000000abc');
    expect(await readPyzEntry(src, entry, key)).toEqual({ ok: true, data: new Uint8Array(mod), decrypted: true });
    expect(key.mode).toBe(mode);
    expect(await readPyzEntry(src, entry, pyzKey('wrong'))).toMatchObject({ ok: false, encrypted: true });
  });

  it('takes the key from pyimod00_crypto_key, with or without a .pyc header', () => {
    const keyModule = code(PY38, { name: '<module>', consts: [m.str('my-key'), m.none()], names: ['key'] });
    expect(keyFromModule(keyModule, PY38)).toBe('my-key');
    expect(keyFromModule(pyc(MAGIC_38, PY38, keyModule), PY38)).toBe('my-key');
    expect(normalizeKey('0123456789abcdefXYZ')).toBe('0123456789abcdef');
  });
});

describe('PyInstaller programs', () => {
  it('unpacks a PyInstaller 6 one-file program and writes outlines without pycdc', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'myapp.bin', pyInstaller6());
    const outDir = path.join(root, 'out');
    await fs.mkdir(outDir);
    const app = await extractPyInstaller(file, { filesDir: path.join(outDir, '_files') });
    expect(app.kind).toBe('PyInstaller 6');
    expect(app.version).toEqual(PY312);
    expect(app.onedir).toBe(false);
    expect(app.items.map((i) => `${i.role}:${i.name}`)).toEqual([
      'internal:pyimod01_archive',
      'internal:struct',
      'internal:pyiboot01_bootstrap',
      'internal:pyi_rth_inspect',
      'entry:myapp',
      'module:helpers',
      'module:mypkg',
      'module:json',
    ]);
    expect(app.files).toBe(3);

    const out = await writeFrozenApp(app, {
      outDir,
      tempDir: path.join(root, 'tmp'),
      inputName: 'myapp.bin',
      internalFolder: '_pyinstaller',
      tools: undefined,
      toolProblem: 'not installed',
      signal: new AbortController().signal,
      progress: nullProgress,
      processTimeoutMs: 60_000,
    });
    expect(out.primary).toBe('myapp.py');
    const files = await listFiles(outDir);
    expect(files).toEqual(
      expect.arrayContaining([
        'myapp.py',
        'helpers.py',
        'mypkg/__init__.py',
        '_pyinstaller/pyiboot01_bootstrap.py',
        '_bytecode/myapp.pyc',
        '_bytecode/json.pyc',
        '_bytecode/_pyinstaller/pyimod01_archive.pyc',
        '_files/libfoo.so',
        '_files/assets/config.txt',
        '_files/mypkg/data.txt',
        '_summary.md',
      ]),
    );
    expect(files).not.toContain('json.py');
    const main = await fs.readFile(path.join(outDir, 'myapp.py'), 'utf8');
    expect(main).toContain('class Greeter:');
    expect(main).toContain('def greet(self, who):');
    expect(main).toContain('def main():');
    expect(main).toContain('"sample-constant"');
    expect(main.split('\n')[0]).toMatch(/not the source/);
    const header = await fs.readFile(path.join(outDir, '_bytecode', 'myapp.pyc'));
    expect(readPycHeader(header)).toMatchObject({ magic: MAGIC_312, size: 16 });
    expect(await fs.readFile(path.join(outDir, '_files', 'libfoo.so'))).toEqual(Buffer.alloc(5000, 7));
    const summary = await fs.readFile(path.join(outDir, '_summary.md'), 'utf8');
    expect(summary).toContain('PyInstaller 6 program, Python 3.12');
    expect(summary).toContain('[myapp.py](myapp.py)');
    expect(out.warnings[0]).toMatch(/pycdc was not used \(not installed\)/);
  });

  it.each(['aes-128-ctr', 'aes-128-cfb8'] as const)('decrypts an encrypted PyInstaller 4/5 archive (%s)', async (mode) => {
    const root = await tempDir();
    const file = await writeFile(root, 'enc.exe', pyInstallerEncrypted(mode));
    const app = await extractPyInstaller(file, { filesDir: path.join(root, 'files') });
    expect(app.kind).toBe('PyInstaller 3 to 5');
    expect(app.version).toEqual(PY38);
    expect(app.encryption).toMatchObject({ entries: 1, opened: 1, key: '000000secret-key', mode });
    const business = app.items.find((i) => i.name === 'business');
    expect(business?.marshal).toEqual(new Uint8Array(sampleModule(PY38, 'business', { stringConst: 'trade-secret' })));
    expect(app.items.find((i) => i.name === 'main')?.role).toBe('entry');
  });

  it('says plainly when the key is not in the archive', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'enc.exe', pyInstallerEncrypted('aes-128-ctr', false));
    const app = await extractPyInstaller(file, { filesDir: path.join(root, 'files') });
    expect(app.items.find((i) => i.name === 'business')).toMatchObject({ marshal: undefined, problem: expect.stringMatching(/encrypted/) });
    expect(app.warnings.join(' ')).toMatch(/key is not in the archive, so they cannot be decrypted/);
  });
});

describe('pycdc output', () => {
  it('names the functions pycdc could not finish', () => {
    const text = [
      '# Source Generated with Decompyle++',
      '# File: 0.pyc (Python 3.12)',
      '',
      'class Greeter:',
      '',
      '    def greet(self, who):',
      '        x = 1',
      '        # WARNING: Decompyle incomplete',
      '',
      'def main():',
      '    return <NODE:12>',
      '',
    ].join('\n');
    expect(findIncomplete(text)).toEqual(['Greeter.greet', 'main']);
    const { data, incomplete } = annotateSource(Buffer.from(text, 'latin1'), { displayName: 'pkg/app.py', version: PY312 }, 'app.dis.txt');
    expect(incomplete).toEqual(['Greeter.greet', 'main']);
    const out = data.toString('utf8');
    expect(out).toContain('# File: pkg/app.py (Python 3.12)');
    expect(out).not.toContain('0.pyc');
    expect(out).toMatch(/pycdc's support for Python 3.12 is weak/);
    expect(out).toMatch(/could not decompile all of: Greeter.greet, main/);
    expect(out).toContain('app.dis.txt');
  });
});

describe('pycdc stopping early', () => {
  it('outlines the definitions pycdc never reached, in comments', () => {
    const job = { marshal: sampleModule(PY312), version: PY312 };
    const partial = 'class Greeter:\n    pass\n# WARNING: Decompyle incomplete\n';
    const appendix = missingDefsOutline(job, partial);
    expect(appendix).toMatch(/pycdc stopped before main\./);
    expect(appendix).toContain('# def main():  # line 9');
    expect(appendix?.split('\n').every((l) => l === '' || l.startsWith('#'))).toBe(true);
    // A name that only appears in a comment does not count as decompiled.
    expect(missingDefsOutline(job, '# class Greeter:\n# def main():\n')).toMatch(/before Greeter, main/);
    expect(missingDefsOutline(job, 'class Greeter:\n    pass\n\ndef main():\n    pass\n')).toBeUndefined();
  });
});

describe('Python detection', () => {
  it('ranks a checked PyInstaller archive above its ELF host', async () => {
    const r = await detectBytes(concat(buildElf(), pyInstaller6().subarray(fakeBootloader().length)), 'myapp');
    expect(r.matches[0]?.id).toBe('pyinstaller');
    expect(r.matches[0]?.details).toMatchObject({ pythonVersion: '3.12', archiveOffset: buildElf().length, pyinstallerCookie: '2.1+' });
    expect(r.matches.find((x) => x.id === 'elf')?.confidence).toBeLessThanOrEqual(0.9);
  });

  it('finds PyInstaller in a PE overlay', async () => {
    const r = await detectBytes(buildPe({ overlay: pyInstallerEncrypted('aes-128-ctr').subarray(fakeBootloader().length) }), 'app.exe');
    expect(r.matches[0]).toMatchObject({ id: 'pyinstaller', details: { pythonVersion: '3.8', pythonLibrary: 'python38.dll' } });
  });

  it('recognises a bare PYZ, eggs, zip applications and .pyc libraries', async () => {
    const pyz = await detectBytes(buildPyz(MAGIC_312, PY312, [{ name: 'x', type: 0, data: m.none() }]), 'PYZ-00.pyz');
    expect(pyz.matches[0]).toMatchObject({ id: 'pyinstaller-pyz', details: { pythonVersion: '3.12' } });
    expect((await detectBytes(zipOf(['EGG-INFO/PKG-INFO', 'pkg/__init__.py']), 'pkg.egg')).matches[0]?.id).toBe('python-egg');
    expect((await detectBytes(zipOf(['__main__.py', 'lib.py']), 'tool.pyz')).matches[0]?.id).toBe('python-zipapp');
    const lib = await detectBytes(zipOf(['BUILD_CONSTANTS.pyc', 'app__main__.pyc', 'os.pyc']), 'library.zip');
    expect(lib.matches[0]).toMatchObject({ id: 'python-pyc-zip', details: { builder: 'cx_Freeze', pycFiles: 3 } });
    expect((await detectBytes(zipOf(['readme.txt', 'a.txt', 'one.pyc']), 'x.zip')).matches[0]?.id).toBe('zip');
  });
});

describe('Python handlers through the dispatcher', () => {
  // No JavaScript worker: the JavaScript handlers stay out of these runs.
  const defaults = (root: string) => harness(root, createDefaultHandlers({ jsWorkerPath: path.join(root, 'no-jsworker.js') }));

  it('PyInstaller without pycdc: the built-in unpacker runs and opens the main script', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'myapp', pyInstaller6());
    const r = await defaults(root).dispatcher.decompile(file);
    const entry = ok(r);
    expect(r.attempts.map((a) => [a.handlerId, a.outcome])).toEqual([
      ['python-pyinstaller', 'unavailable'],
      ['python-pyinstaller-unpack', 'ok'],
    ]);
    expect(entry.record.primary).toBe('myapp.py');
    expect(await fs.readFile(path.join(entry.outputDir, 'helpers.py'), 'utf8')).toContain('"from-helpers"');
    // A layered run looks only at the files the program carries, not at the modules again.
    expect(entry.record.children).toEqual({ scan: ['_files'] });
  });

  it('a single .pyc without pycdc: an outline', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'tool.cpython-312.pyc', pyc(MAGIC_312, PY312, sampleModule(PY312, 'tool')));
    const r = await defaults(root).dispatcher.decompile(file);
    const entry = ok(r);
    expect(entry.handlerId).toBe('python-pyc-outline');
    expect(entry.record.primary).toBe('tool.py');
    expect(await fs.readFile(path.join(entry.outputDir, 'tool.py'), 'utf8')).toContain('class Greeter:');
  });

  it('a wheel: unpacked, the top-level package opened', async () => {
    const root = await tempDir();
    const whl = buildZip([
      { name: 'demo/__init__.py', data: 'VALUE = 1\n' },
      { name: 'demo/core.py', data: 'def run(): pass\n' },
      { name: 'demo-1.0.dist-info/WHEEL', data: 'Wheel-Version: 1.0\n' },
      { name: 'demo-1.0.dist-info/top_level.txt', data: 'demo\n' },
    ]);
    const entry = ok(await defaults(root).dispatcher.decompile(await writeFile(root, 'demo-1.0-py3-none-any.whl', whl)));
    expect(entry.handlerId).toBe('python-archive-unpack');
    expect(entry.record.primary).toBe('demo/__init__.py');
    expect(entry.record.children).toEqual({ scan: true });
  });

  it('a zip application of bytecode: __main__ comes back as an outline', async () => {
    const root = await tempDir();
    const zipapp = buildZip([
      { name: '__main__.pyc', data: pyc(MAGIC_312, PY312, sampleModule(PY312, '__main__')) },
      { name: 'lib/__pycache__/util.cpython-312.pyc', data: pyc(MAGIC_312, PY312, sampleModule(PY312, 'util')) },
    ]);
    const entry = ok(await defaults(root).dispatcher.decompile(await writeFile(root, 'tool.pyz', zipapp)));
    expect(entry.handlerId).toBe('python-archive-unpack');
    expect(entry.record.primary).toBe('__main__.py');
    expect(await listFiles(entry.outputDir)).toEqual(expect.arrayContaining(['__main__.py', 'lib/util.py']));
    expect(entry.record.children).toBeUndefined();
  });
});

const PY311 = V(3, 11);
const MAGIC_311 = 3495;

/** A py2exe program: the scripts in PYTHONSCRIPT/1, python311.dll imported, the library appended. */
function py2exeProgram(withLibrary = true): Uint8Array {
  const scripts = m.list([
    code(PY311, { name: '<module>', filename: 'C:\\Python311\\Lib\\site-packages\\py2exe\\boot_common.py' }),
    code(PY311, { name: '<module>', filename: '<bootstrap2>' }),
    sampleModule(PY311, 'hello'),
  ]);
  const rsrc = rsrcSection(
    [
      { type: 'PYTHONSCRIPT', name: 1, data: py2exeScript(scripts) },
      { type: 10, name: 'OTHER', data: new TextEncoder().encode('unrelated') },
    ],
    0x3000,
  );
  const library = buildZip([
    { name: 'mylib/__init__.pyc', data: pyc(MAGIC_311, PY311, code(PY311, { name: '<module>', consts: [m.str('library-init'), m.none()] })) },
    { name: 'helper.pyc', data: pyc(MAGIC_311, PY311, sampleModule(PY311, 'helper')) },
    { name: 'data/readme.txt', data: 'library data' },
  ]);
  return buildPe({
    sections: [
      { name: '.text', data: 'code' },
      { name: '.rdata', data: 'KERNEL32.dll\u0000python311.dll\u0000' },
      { name: '.rsrc', data: rsrc },
    ],
    ...(withLibrary ? { overlay: library } : {}),
  });
}

describe('marshal streams split into items', () => {
  it('copies what later items refer back to', () => {
    const first = code(PY312, { name: 'first', consts: [m.short('shared-const', true), m.none()] });
    const second = code(PY312, { name: 'second', consts: [m.ref(0)] });
    const [a, b] = splitSequence(m.list([first, second]), PY312);
    if (!a || !b) throw new Error('two items expected');
    expect(loadCode(a, PY312).name).toBe('first');
    const copy = loadCode(b, PY312);
    expect(copy.name).toBe('second');
    expect(copy.consts).toEqual([{ t: 'str', v: 'shared-const' }]);
    // No reference flags are left in the copy.
    expect(b.some((x, i) => i > 0 && x === 0xfa)).toBe(false);
  });

  it('turns Python 2 string references into strings', () => {
    const items = splitSequence(m.tuple([m.tuple([m.interned('spam')]), m.tuple([m.stringRef(0)])]), V(2, 7));
    const second = loads(items[1] ?? new Uint8Array(0), V(2, 7));
    expect(second.t === 'tuple' && second.items[0]?.t === 'bytes' && Buffer.from(second.items[0].v).toString()).toBe('spam');
  });

  it('refuses references that point nowhere', () => {
    expect(() => splitSequence(m.list([m.ref(3)]), PY312)).toThrow(MarshalError);
  });
});

describe('py2exe', () => {
  it('finds the script resource and reads its header', async () => {
    const program = py2exeProgram(false);
    const resources = await peResources(bufferSource(program), program.subarray(0, 4096));
    expect(resources.map((r) => [r.type, r.name, r.language])).toEqual([
      ['PYTHONSCRIPT', 1, 0x409],
      [10, 'OTHER', 0x409],
    ]);
    const script = resources[0];
    if (!script) throw new Error('no resource');
    const header = parseScriptResource(program.subarray(script.offset, script.offset + script.size));
    expect(header).toMatchObject({ optimize: 0, unbuffered: 0, zipPath: '' });
  });

  it('unpacks the scripts and the appended library', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'hello.exe', py2exeProgram());
    const app = await extractPy2exe(file, { filesDir: path.join(root, 'files') });
    expect(app.version).toEqual(PY311);
    expect(app.magic).toBe(MAGIC_311);
    expect(app.items.map((i) => `${i.role}:${i.name}`)).toEqual(['internal:boot_common', 'internal:1_bootstrap2', 'entry:hello', 'module:mylib', 'module:helper']);
    expect(app.items.find((i) => i.name === 'mylib')?.isPackage).toBe(true);
    expect(await listFiles(path.join(root, 'files'))).toEqual(['data/readme.txt']);
  });

  it('takes the version from the Python DLL when there is no library', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'hello.exe', py2exeProgram(false));
    const app = await extractPy2exe(file, { filesDir: path.join(root, 'files') });
    expect(app.version).toEqual(PY311);
    expect(app.facts[0]).toMatch(/from the name of its Python DLL/);
  });

  it('is detected above its PE host and unpacked by the built-in handler', async () => {
    const r = await detectBytes(py2exeProgram(), 'hello.exe');
    expect(r.matches[0]?.id).toBe('py2exe');
    const root = await tempDir();
    const file = await writeFile(root, 'hello.exe', py2exeProgram());
    const out = await harness(root, createDefaultHandlers({ jsWorkerPath: path.join(root, 'no-jsworker.js') })).dispatcher.decompile(file);
    const entry = ok(out);
    expect(out.attempts.map((a) => [a.handlerId, a.outcome])).toEqual([
      ['python-py2exe', 'unavailable'],
      ['python-py2exe-unpack', 'ok'],
    ]);
    expect(entry.record.primary).toBe('hello.py');
    expect(await fs.readFile(path.join(entry.outputDir, 'hello.py'), 'utf8')).toContain('class Greeter:');
    expect(await listFiles(entry.outputDir)).toEqual(expect.arrayContaining(['helper.py', 'mylib/__init__.py', '_files/data/readme.txt', '_py2exe/boot_common.py', '_py2exe/1_bootstrap2.py']));
  });
});

describe('Python compiled to machine code', () => {
  it('names Nuitka and says only native code comes back', async () => {
    const r = await detectBytes(buildElf({ sections: [{ name: '.rodata', data: 'compiled_function\u0000compiled_generator\u0000' }] }), 'app.bin');
    expect(r.matches.find((x) => x.id === 'nuitka')?.label).toBe('Python program compiled with Nuitka');
    expect(r.matches.map((x) => x.id)).toEqual(['nuitka', 'elf']);
    expect(r.warnings.join(' ')).toMatch(/Compiled with Nuitka.*Only native code comes back/);
  });

  it('finds the Nuitka one-file launcher by its payload', async () => {
    const elf = buildElf();
    const tail = Buffer.alloc(8);
    tail.writeBigUInt64LE(BigInt(elf.length));
    const r = await detectBytes(concat(elf, 'KAY', new Uint8Array(100), tail), 'app.bin');
    expect(r.matches.find((x) => x.id === 'nuitka')?.label).toBe('Nuitka one-file program');
    expect(r.warnings.join(' ')).toMatch(/one-file launcher/);
  });

  it('names a Cython extension module', async () => {
    const r = await detectBytes(buildElf({ sections: [{ name: '.rodata', data: 'cython_runtime\u0000_cython_3_0_11\u0000PyInit_fast\u0000' }] }), 'fast.so');
    expect(r.matches.find((x) => x.id === 'cython-module')).toMatchObject({ label: 'Python extension module compiled with Cython (Cython 3.0.11)', details: { cython: '3.0.11' } });
    expect(r.warnings.join(' ')).toMatch(/Compiled with Cython.*Only native code comes back/);
  });

  it('names a Cython module built for macOS', async () => {
    const r = await detectBytes(concat(buildMachO64({ fileType: 8 }), 'cython_runtime\u0000_cython_3_1_2\u0000PyInit_fast\u0000'), 'fast.cpython-312-darwin.so');
    expect(r.matches.map((x) => x.id).slice(0, 2)).toEqual(['cython-module', 'macho']);
    expect(r.matches[0]?.details).toEqual({ cython: '3.1.2' });
  });

  it('says nothing about ordinary programs', async () => {
    const r = await detectBytes(buildElf({ sections: [{ name: '.rodata', data: 'hello world\u0000' }] }), 'hello');
    expect(r.matches.map((x) => x.id)).not.toContain('nuitka');
    expect(r.matches.map((x) => x.id)).not.toContain('cython-module');
  });

  it('adds the one-file note when the general probe already named Nuitka, once', async () => {
    const elf = buildElf({ sections: [{ name: '.rodata', data: 'NUITKA_ONEFILE_PARENT\u0000' }] });
    const r = await detectBytes(elf, 'app.bin');
    expect(r.matches.filter((x) => x.id === 'nuitka')).toHaveLength(1);
    expect(r.warnings.filter((w) => /Compiled with Nuitka/.test(w))).toHaveLength(1);
    expect(r.warnings.join(' ')).toMatch(/one-file launcher/);
  });
});