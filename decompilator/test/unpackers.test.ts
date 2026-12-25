import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectBytes, detectFile } from '../src/core/detect/index.js';
import { AsarExtractHandler } from '../src/core/handlers/asar.js';
import { ElectronAppHandler } from '../src/core/handlers/electron.js';
import { InnoextractHandler, InnounpHandler, LessmsiHandler, leavesFolder } from '../src/core/handlers/installers.js';
import { SevenZipHandler, parseListing } from '../src/core/handlers/sevenzip.js';
import { UpxHandler } from '../src/core/handlers/upx.js';
import { mainFiles, removeLinks } from '../src/core/handlers/unpackers.js';
import { buildAsar, buildElf, buildPe } from './helpers/binaries.js';
import { harness } from './helpers/handlers.js';
import { tempDir, writeFile } from './helpers/tmp.js';

const isWin = process.platform === 'win32';

describe('7-Zip listing', () => {
  it('counts files and bytes, and spots encryption', () => {
    const text = [
      '7-Zip 26.06 (x64) : Copyright (c) 1999-2026 Igor Pavlov',
      '',
      'Listing archive: input.7z',
      '',
      '--',
      'Path = input.7z',
      'Type = 7z',
      'Physical Size = 900',
      '',
      '----------',
      'Path = docs',
      'Size = 0',
      'Folder = +',
      'Attributes = D',
      '',
      'Path = docs/readme.txt',
      'Size = 1200',
      'Folder = -',
      'Encrypted = -',
      '',
      'Path = app.exe',
      'Size = 4096',
      'Folder = -',
      'Encrypted = +',
      '',
    ].join('\r\n');
    expect(parseListing(text)).toEqual({ entries: 2, bytes: 5296, encrypted: true });
    expect(parseListing('garbage')).toEqual({ entries: 0, bytes: 0, encrypted: false });
  });
});

describe('main files of an unpacked installer', () => {
  it('follows an Electron app, an electron-builder package, or a lone file', () => {
    expect(mainFiles(['app/locales/en.pak', 'app/resources/app.asar', 'app/App.exe'])).toEqual([{ path: 'app/resources/app.asar', main: true, note: "the Electron app's code" }]);
    expect(mainFiles(['$PLUGINSDIR/app-32.7z', '$PLUGINSDIR/app-64.7z', '$PLUGINSDIR/System.dll'])[0]?.path).toBe('$PLUGINSDIR/app-64.7z');
    expect(mainFiles(['payload.tar'])).toEqual([{ path: 'payload.tar', main: true, note: 'the only file inside' }]);
    expect(mainFiles(['a.dll', 'b.dll'])).toEqual([]);
  });

  it.skipIf(isWin)('removes symbolic links an unpacker left', async () => {
    const root = await tempDir();
    await writeFile(root, 'real.txt', 'x');
    await fs.mkdir(path.join(root, 'sub'));
    await fs.symlink('/etc/passwd', path.join(root, 'sub', 'evil'));
    expect(await removeLinks(root)).toBe(1);
    expect(await fs.readdir(path.join(root, 'sub'))).toEqual([]);
  });
});

describe('detection of packed, compiled and Electron programs', () => {
  it('ranks UPX first for packed Windows and Linux programs', async () => {
    const pe = await detectBytes(buildPe({ sections: [{ name: 'UPX0' }, { name: 'UPX1', data: 'x' }] }), 'packed.exe');
    expect(pe.matches[0]?.id).toBe('upx-packed');
    expect(pe.warnings.join(' ')).toMatch(/unpacks it with UPX/);
    const elf = await detectBytes(buildElf({ sections: [{ name: '.text', data: `\u0000UPX!${'x'.repeat(64)}` }] }), 'packed');
    expect(elf.matches.map((m) => m.id).slice(0, 2)).toEqual(['upx-packed', 'elf']);
  });

  it('names Nuitka programs and Cython modules, and says only native code comes back', async () => {
    const nuitka = await detectBytes(buildPe({ sections: [{ name: '.text', data: 'code' }, { name: '.rdata', data: 'xxNUITKA_ONEFILE_PARENTxx' }] }), 'app.exe');
    expect(nuitka.matches[0]?.id).toBe('nuitka');
    expect(nuitka.warnings.join(' ')).toMatch(/Only native code comes back/);
    const cython = await detectBytes(
      buildElf({ type: 3, sections: [{ name: '.text', data: 'code' }, { name: '.rodata', data: '__pyx_capi__\u0000cython_runtime\u0000PyInit_fast\u0000' }] }),
      'fast.cpython-312-x86_64-linux-gnu.so',
    );
    expect(cython.matches[0]?.id).toBe('cython-module');
    const plain = await detectBytes(buildPe({ sections: [{ name: '.text', data: 'code' }, { name: '.rdata', data: 'hello world' }] }), 'plain.exe');
    expect(plain.matches.map((m) => m.id)).not.toContain('nuitka');
  });

  it('recognises an Electron program by the app.asar next to it', async () => {
    const root = await tempDir();
    const exe = await writeFile(root, 'App/App.exe', buildPe({ subsystem: 2 }));
    expect((await detectFile(exe)).matches[0]?.id).toBe('pe');
    await writeFile(root, 'App/resources/app.asar', buildAsar({ 'package.json': '{"main":"main.js"}', 'main.js': 'console.log(1)' }));
    const r = await detectFile(exe);
    expect(r.matches[0]?.id).toBe('electron-app');
    expect(r.matches[0]?.details['app']).toBe('resources/app.asar');
    const dll = await writeFile(root, 'App/ffmpeg.dll', buildPe({ dll: true }));
    expect((await detectFile(dll)).matches[0]?.id).toBe('pe');
  });
});

describe('Electron app handler', () => {
  it('copies app.asar and app.asar.unpacked, then "Decompile" opens the entry script', async () => {
    const root = await tempDir();
    const exe = await writeFile(root, 'App/App.exe', buildPe({ subsystem: 2 }));
    await writeFile(
      root,
      'App/resources/app.asar',
      buildAsar({ 'package.json': '{"name":"demo","main":"dist/main.js"}', dist: { 'main.js': 'const app = require("electron").app;\napp.whenReady();\n', 'native.node': { unpacked: true, size: 4 } } }),
    );
    await writeFile(root, 'App/resources/app.asar.unpacked/dist/native.node', 'NODE');
    const { dispatcher } = harness(root, [new ElectronAppHandler(), new AsarExtractHandler()]);
    const r = await dispatcher.decompileLayers(exe, { mode: 'follow' });
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.layers.nodes.map((n) => [n.path, n.handler?.id, n.main ?? false])).toEqual([
      ['App.exe', 'electron-app', false],
      ['app.asar', 'asar-extract', true],
    ]);
    expect(r.open?.file).toBe('dist/main.js');
    const asarOut = r.entries.get(1)?.outputDir ?? '';
    expect(await fs.readFile(path.join(asarOut, 'dist', 'native.node'), 'utf8')).toBe('NODE');
  });
});

describe('paths an installer names', () => {
  it('are refused when they leave the output folder, however they are written', () => {
    for (const inside of ['  {app}\\a.txt', '{app}\\..\\shared\\a.txt', '{app}\\.\\a..b\\...c', 'C_\\abs\\a.txt', '\\a.txt', '']) expect(leavesFolder(inside), inside).toBe(false);
    for (const outside of ['..\\a.txt', '{app}\\..\\..\\a.txt', '{app}/../../a.txt', '{app}\\.. \\..\\a.txt', '{app}\\...\\a.txt', 'a\\..\\..\\b\\c\\d']) expect(leavesFolder(outside), outside).toBe(true);
  });
});

describe('external unpackers are honest about what they need', () => {
  it('say how to get 7-Zip, UPX and innoextract when nothing can be downloaded', async () => {
    const root = await tempDir();
    const { env } = harness(root, []);
    const seven = await new SevenZipHandler().available(env);
    expect(seven.available).toBe(false);
    if (!seven.available) expect(seven.reason).toMatch(/7-Zip is not installed/);
    const upx = await new UpxHandler().available(env);
    if (!upx.available) expect(upx.reason).toMatch(/UPX is not installed/);
    expect(upx.available).toBe(false);
    const inno = await new InnoextractHandler().available(env);
    expect(inno.available).toBe(false);
    const innounp = await new InnounpHandler().available(env);
    expect(innounp.available).toBe(false);
    if (!innounp.available && !isWin) expect(innounp.reason).toMatch(/only on Windows/);
    const lessmsi = await new LessmsiHandler().available(env);
    expect(lessmsi.available).toBe(false);
    if (!lessmsi.available && !isWin) expect(lessmsi.reason).toMatch(/only on Windows/);
  });
});
