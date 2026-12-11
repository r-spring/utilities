import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDefaultHandlers } from '../src/core/handlers/index.js';
import { WebcrackHandler, type WebcrackFn } from '../src/core/handlers/webcrack.js';
import { JadxHandler, manifestMainClass } from '../src/core/handlers/java.js';
import { ToolchainManager } from '../src/core/toolchain/manager.js';
import type { DecompileOutcome } from '../src/core/dispatcher.js';
import type { CacheEntry } from '../src/core/cache.js';
import { harness } from './helpers/handlers.js';
import { listFiles, tempDir, writeFile } from './helpers/tmp.js';
import { fakeJava } from './helpers/tools.js';
import { buildZip, zipOf } from './helpers/zip.js';
import { SAMPLE_MANIFEST_XML, sampleManifest } from './helpers/axml.js';
import { buildAsar, crx3, withSignature } from './helpers/binaries.js';

const missingWebcrack = (): Promise<WebcrackFn> => Promise.reject(new Error("Cannot find module 'webcrack'"));

function defaults(root: string, webcrack: () => Promise<WebcrackFn> = missingWebcrack) {
  return harness(root, createDefaultHandlers({ webcrackLoader: webcrack }));
}

function ok(r: DecompileOutcome): CacheEntry {
  if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}: ${r.status === 'failed' ? r.message : ''}`);
  return r.entry;
}

describe('built-in handlers through the dispatcher', () => {
  it('APK: JADX is honestly unavailable, the archive is unpacked and the manifest decoded', async () => {
    const root = await tempDir();
    const apk = buildZip([
      { name: 'AndroidManifest.xml', data: sampleManifest() },
      { name: 'classes.dex', data: 'dex\n035\u0000' },
      { name: 'res/layout/main.xml', data: '<x/>' },
    ]);
    const file = await writeFile(root, 'app.apk', apk);
    const r = await defaults(root).dispatcher.decompile(file);
    const entry = ok(r);
    expect(r.attempts.map((a) => [a.handlerId, a.outcome])).toEqual([
      ['android-jadx', 'unavailable'],
      ['zip-extract', 'ok'],
    ]);
    expect(r.attempts[0]?.reason).toMatch(/decompilator\.java\.path/);
    expect(entry.record.primary).toBe('AndroidManifest.decoded.xml');
    expect(await fs.readFile(path.join(entry.outputDir, 'AndroidManifest.decoded.xml'), 'utf8')).toBe(SAMPLE_MANIFEST_XML);
    expect(await listFiles(entry.outputDir)).toEqual(['AndroidManifest.decoded.xml', 'AndroidManifest.xml', 'classes.dex', 'res/layout/main.xml']);
  });

  it('CRX3: unpacked with manifest.json as the main file', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'ext.crx', crx3(zipOf(['manifest.json', 'bg.js'], { relativeOffsets: true })));
    const entry = ok(await defaults(root).dispatcher.decompile(file));
    expect(entry.handlerId).toBe('crx-extract');
    expect(entry.record.primary).toBe('manifest.json');
  });

  it('CRX differential update: a clear message', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'update.crx', withSignature(64, 0, 'CrOD'));
    const r = await defaults(root).dispatcher.decompile(file);
    expect(r.status).toBe('failed');
    expect(r.status === 'failed' && r.message).toMatch(/differential CRX update/);
  });

  it('asar: unpacked with the main script as the main file', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'app.asar', buildAsar({ 'package.json': '{"main":"./dist/main"}', dist: { 'main.js': 'x' } }));
    const entry = ok(await defaults(root).dispatcher.decompile(file));
    expect(entry.handlerId).toBe('asar-extract');
    expect(entry.record.primary).toBe('dist/main.js');
  });

  it('JavaScript without webcrack: unavailable, with the reason', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'app.js', 'console.log(1);\n');
    const r = await defaults(root).dispatcher.decompile(file);
    expect(r.status).toBe('failed');
    expect(r.status === 'failed' && r.message).toMatch(/webcrack is not installed/);
  });

  it('JavaScript with webcrack: modules are written through the safe path checks', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'bundle.js', 'var __webpack_modules__ = {};\n');
    const fakeWebcrack: WebcrackFn = (code) =>
      Promise.resolve({
        code: `// clean\n${code}`,
        bundle: {
          modules: new Map<unknown, { path?: string; code?: string }>([
            [1, { path: 'src/index.js', code: 'index' }],
            [2, { path: '../../escape.js', code: 'bad' }],
          ]),
        },
      });
    const { dispatcher } = defaults(root, () => Promise.resolve(fakeWebcrack));
    const entry = ok(await dispatcher.decompile(file));
    expect(entry.handlerId).toBe('js-webcrack');
    expect(entry.record.primary).toBe('deobfuscated.js');
    expect(await listFiles(entry.outputDir)).toEqual(['deobfuscated.js', 'modules/src/index.js']);
    expect(entry.record.warnings.join(' ')).toMatch(/escape\.js/);
  });
});

describe('external tool availability is honest', () => {
  it('Java handlers need both Java and the JAR', async () => {
    const root = await tempDir();
    const jadx = new JadxHandler();
    const a = await jadx.available(harness(root, []).env);
    expect(a.available).toBe(false);
    expect(!a.available && a.reason).toMatch(/decompilator\.java\.path/);

    // A Java 21 (never run: its version comes from the release file), JAR missing, nothing to download from.
    const java = await fakeJava(path.join(root, 'jdk21'), '21.0.5');
    const b = await jadx.available(harness(root, [], { settings: { javaPath: java } }).env);
    expect(!b.available && b.reason).toMatch(/JADX is not installed/);

    // With a toolchain manager the pinned JADX is offered instead.
    const manager = new ToolchainManager(path.join(root, 'toolchain'), { platform: 'linux-x64' });
    const offer = await jadx.available(harness(root, [], { settings: { javaPath: java }, manager }).env);
    expect(offer).toMatchObject({ available: true, downloads: [{ id: 'jadx', version: '1.5.7' }] });

    // An unzipped JADX release chosen in the settings.
    await writeFile(root, 'jadx-1.5.1/lib/jadx-1.5.1-all.jar', 'PK');
    await writeFile(root, 'jadx-1.5.1/lib/jadx-gui-1.5.1-all.jar', 'PK');
    const c = await jadx.available(harness(root, [], { settings: { javaPath: java, jadxPath: path.join(root, 'jadx-1.5.1') }, manager }).env);
    expect(c).toMatchObject({ available: true, tool: { name: 'JADX', version: '1.5.1' } });
    expect(c.available && c.tool?.path).toMatch(/jadx-1\.5\.1-all\.jar$/);
    expect(c.available && c.downloads).toBeUndefined();

    // A Java that is too old is named, not silently skipped.
    const old = await fakeJava(path.join(root, 'jdk11'), '11.0.20');
    const d = await jadx.available(harness(root, [], { settings: { javaPath: old }, manager }).env);
    expect(!d.available && d.reason).toMatch(/points at Java 11\.0\.20, but this needs Java 17 or newer/);
  });
  it('webcrack reports itself unavailable when the module cannot load', async () => {
    const h = new WebcrackHandler(missingWebcrack);
    const a = await h.available();
    expect(a.available).toBe(false);
    expect(!a.available && a.reason).toMatch(/optional dependency/);
  });
});

describe('manifestMainClass', () => {
  it('reads Main-Class, including continuation lines', () => {
    expect(manifestMainClass('Manifest-Version: 1.0\r\nMain-Class: com.example.App\r\n')).toBe('com.example.App');
    expect(manifestMainClass('Main-Class: com.example.very.long.packagename.that.wraps.at.seventy.tw\n o.App\n')).toBe(
      'com.example.very.long.packagename.that.wraps.at.seventy.two.App',
    );
    expect(manifestMainClass('Manifest-Version: 1.0\n')).toBeUndefined();
    expect(manifestMainClass('Main-Class: ../../evil\n')).toBeUndefined();
  });
});
