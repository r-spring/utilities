import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DecompileOutcome } from '../src/core/dispatcher.js';
import { renderIdentifyReport } from '../src/core/report.js';
import { UserError } from '../src/core/types.js';
import { buildPe } from './helpers/binaries.js';
import { fakeHandler, harness } from './helpers/handlers.js';
import { tempDir, writeFile } from './helpers/tmp.js';
import { zipOf } from './helpers/zip.js';

const jar = (): Uint8Array => zipOf(['META-INF/MANIFEST.MF', 'com/example/Main.class']);

describe('Dispatcher fallback', () => {
  it('tries handlers in order and records why each one did not run', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    const a = fakeHandler('fake-a', ['java-jar'], 100, { available: { available: false, reason: 'Java was not found.' } });
    const b = fakeHandler('fake-b', ['java-jar'], 90, { run: () => Promise.resolve({ ok: false, message: 'boom' }) });
    const c = fakeHandler('fake-c', ['java-jar'], 80, { run: () => Promise.reject(new Error('crash')) });
    const d = fakeHandler('fake-d', ['java-jar'], 10);
    const { dispatcher, cache } = harness(root, [d, c, a, b]);

    const r = await dispatcher.decompile(file);
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.entry.handlerId).toBe('fake-d');
    expect(r.attempts.map((x) => [x.handlerId, x.outcome, x.reason])).toEqual([
      ['fake-a', 'unavailable', 'Java was not found.'],
      ['fake-b', 'failed', 'boom'],
      ['fake-c', 'failed', 'crash'],
      ['fake-d', 'ok', undefined],
    ]);
    expect(r.entry.record.primary).toBe('out.txt');
    expect(r.entry.record.format.id).toBe('java-jar');
    expect(await fs.readFile(path.join(r.entry.outputDir, 'out.txt'), 'utf8')).toBe('fake-d ran on lib.jar as java-jar');
    // Failed runs leave nothing behind.
    expect(await fs.readdir(path.join(cache.root, r.entry.sha256))).toEqual(['fake-d']);
    expect((await fs.readdir(root)).filter((n) => n.startsWith('decompilator-'))).toEqual([]);
  });

  it('says no tool is set up when every handler is unavailable', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    const a = fakeHandler('fake-a', ['java-jar'], 100, { available: { available: false, reason: 'Java was not found.' } });
    const b = fakeHandler('fake-b', ['zip'], 10, { available: { available: false, reason: 'disabled' } });
    const { dispatcher } = harness(root, [a, b]);
    const r = await dispatcher.decompile(file);
    expect(r.status).toBe('failed');
    if (r.status !== 'failed') return;
    expect(r.message).toMatch(/^No tool that can open "lib\.jar" \(Java archive \(JAR\)\) is set up\./);
    expect(r.message).toContain('Java was not found.');
  });

  it('explains a format nothing handles', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'blob.bin', new Uint8Array(100).fill(0x5a));
    const { dispatcher } = harness(root, [fakeHandler('fake-a', ['java-jar'], 100)]);
    const r = await dispatcher.decompile(file);
    expect(r.status === 'failed' && r.message).toMatch(/does not recognise the format/);
  });
});

describe('Dispatcher forced handler', () => {
  it('runs a chosen handler even when detection found nothing, with its first format', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'blob.bin', new Uint8Array(100).fill(0x5a));
    const h = fakeHandler('fake-dex', ['dex', 'android-apk'], 50);
    const { dispatcher } = harness(root, [h]);
    const r = await dispatcher.decompile(file, { handlerId: 'fake-dex' });
    expect(r.status).toBe('ok');
    expect(h.runs[0]?.format.id).toBe('dex');
    expect(h.runs[0]?.format.details['forced']).toBe(true);
  });

  it('gives a chosen handler the detected format it takes', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    const h = fakeHandler('fake-zip', ['zip', 'java-jar'], 10);
    const { dispatcher } = harness(root, [h]);
    await dispatcher.decompile(file, { handlerId: 'fake-zip' });
    expect(h.runs[0]?.format.id).toBe('java-jar');
  });

  it('refuses an unknown handler id', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    const { dispatcher } = harness(root, []);
    const r = await dispatcher.decompile(file, { handlerId: 'nope' });
    expect(r.status === 'failed' && r.message).toMatch(/no handler "nope"/);
  });
});

describe('Dispatcher input checks', () => {
  it('handles a folder gracefully', async () => {
    const root = await tempDir();
    const { dispatcher } = harness(root, [fakeHandler('fake-a', ['zip'], 1)]);
    const r = await dispatcher.decompile(root);
    expect(r.status === 'failed' && r.message).toMatch(/is a folder/);
    await expect(dispatcher.identify(root)).rejects.toBeInstanceOf(UserError);
  });

  it('handles a missing file gracefully', async () => {
    const root = await tempDir();
    const { dispatcher } = harness(root, []);
    const r = await dispatcher.decompile(path.join(root, 'gone.zip'));
    expect(r.status === 'failed' && r.message).toMatch(/Cannot open/);
  });
});

describe('Dispatcher confirmation', () => {
  it('skips every external tool after the user declines one, then uses a built-in handler', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    const a = fakeHandler('ext-a', ['java-jar'], 100, { external: true });
    const b = fakeHandler('ext-b', ['java-jar'], 90, { external: true });
    const c = fakeHandler('builtin', ['java-jar'], 10);
    const { dispatcher, confirms } = harness(root, [a, b, c], { confirm: () => false });
    const r = await dispatcher.decompile(file);
    expect(r.status).toBe('ok');
    expect(r.attempts.map((x) => x.outcome)).toEqual(['declined', 'skipped', 'ok']);
    expect(confirms.map((x) => [x.tool.name, path.basename(x.filePath)])).toEqual([['ext-a tool', 'lib.jar']]);
    expect(a.runs.length + b.runs.length).toBe(0);
  });

  it('names the download in the question, and a yes to it is good for that run only', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    const download = { id: 'jadx', name: 'JADX', version: '1.5.7', size: 1, host: 'example.invalid', license: 'Apache-2.0', url: 'https://example.invalid/jadx.zip' };
    const h = fakeHandler('ext-a', ['java-jar'], 100, { external: true, available: { available: true, downloads: [download] } });
    let answer: boolean | 'download' = 'download';
    const { dispatcher, env, confirms } = harness(root, [h], { confirm: () => answer });
    await dispatcher.decompile(file);
    answer = true;
    await dispatcher.decompile(file, { ignoreCache: true });
    expect(confirms.map((c) => c.downloads)).toEqual([[download], [download]]);
    // The toolbox that does not ask again is a new one; every other run keeps the one that asks.
    expect(h.runs.map((ctx) => ctx.env.toolbox === env.toolbox)).toEqual([false, true]);
  });

  it('ends the run when the user goes to choose tools instead', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    const a = fakeHandler('ext-a', ['java-jar'], 100, { external: true });
    const b = fakeHandler('builtin', ['java-jar'], 10);
    const { dispatcher } = harness(root, [a, b], { confirm: () => 'stop' });
    const r = await dispatcher.decompile(file);
    expect(r.status).toBe('cancelled');
    expect(a.runs.length + b.runs.length).toBe(0);
  });
});

describe('Dispatcher second-best results', () => {
  it('asks again after a no, instead of showing what came out without the tool', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    const a = fakeHandler('ext-a', ['java-jar'], 100, { external: true });
    const b = fakeHandler('builtin', ['java-jar'], 10);
    let answer = false;
    const { dispatcher, confirms } = harness(root, [a, b], { confirm: () => answer });
    const no = await dispatcher.decompile(file);
    expect(no.status === 'ok' && no.entry.handlerId).toBe('builtin');
    expect(no.status === 'ok' && no.entry.record.warnings[0]).toMatch(/^You said no to Fake ext-a, .*"Fake builtin".* asked again\.$/);
    answer = true;
    const yes = await dispatcher.decompile(file);
    expect(confirms.length).toBe(2);
    expect(yes.status === 'ok' && [yes.entry.handlerId, yes.fromCache, yes.entry.record.warnings]).toEqual(['ext-a', false, []]);
    const saved = await dispatcher.decompile(file);
    expect(saved.status === 'ok' && [saved.entry.handlerId, saved.fromCache]).toEqual(['ext-a', true]);
  });

  it('does the file again once a missing tool is there, and not before', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    let there = false;
    const a = fakeHandler('fake-a', ['java-jar'], 100);
    a.available = () => Promise.resolve(there ? { available: true } : { available: false, reason: 'Java was not found.' });
    const b = fakeHandler('builtin', ['java-jar'], 10);
    const { dispatcher } = harness(root, [a, b]);
    await dispatcher.decompile(file);
    await dispatcher.decompile(file);
    expect([a.runs.length, b.runs.length]).toEqual([0, 1]);
    there = true;
    const r = await dispatcher.decompile(file);
    expect(r.status === 'ok' && r.entry.handlerId).toBe('fake-a');
  });

  it('does not send an Inno Setup installer to a native-code decompiler, unless it is chosen', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'setup.exe', buildPe({ overlay: Buffer.from('Inno Setup Setup Data (9.0.0) (u)', 'latin1') }));
    const inno = fakeHandler('inno', ['inno-installer'], 100, { run: () => Promise.resolve({ ok: false, message: 'too new' }) });
    const native = Object.assign(fakeHandler('native', ['pe'], 100), { nativeCode: true });
    const { dispatcher } = harness(root, [inno, native]);
    const r = await dispatcher.decompile(file);
    expect(r.status === 'failed' && r.message).toMatch(/too new[^]*"Decompile With…" and Ghidra/);
    expect(native.runs.length).toBe(0);
    expect((await dispatcher.decompile(file, { handlerId: 'native' })).status).toBe('ok');
  });
});

describe('Dispatcher cache', () => {
  it('reuses a result for the same content, and runs again when asked', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    const copy = await writeFile(root, 'other/renamed.jar', jar());
    const h = fakeHandler('fake-a', ['java-jar'], 10);
    const { dispatcher } = harness(root, [h]);

    const fromCache = (r: DecompileOutcome): boolean => {
      if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}`);
      return r.fromCache;
    };
    expect(fromCache(await dispatcher.decompile(file))).toBe(false);
    const second = await dispatcher.decompile(file);
    expect(fromCache(second)).toBe(true);
    expect(second.attempts.map((x) => x.outcome)).toEqual(['cached']);
    expect(fromCache(await dispatcher.decompile(copy))).toBe(true);
    expect(h.runs.length).toBe(1);

    expect(fromCache(await dispatcher.decompile(file, { ignoreCache: true }))).toBe(false);
    expect(h.runs.length).toBe(2);
  });

  it('cancels a running handler and keeps nothing', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    const ac = new AbortController();
    const h = fakeHandler('slow', ['java-jar'], 10, {
      run: (ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve({ ok: false, message: 'Cancelled.' }));
          setTimeout(() => ac.abort(), 50);
        }),
    });
    const { dispatcher, cache } = harness(root, [h]);
    const r = await dispatcher.decompile(file, { signal: ac.signal });
    expect(r.status).toBe('cancelled');
    expect(await cache.list()).toEqual([]);
  });

  it('warns when the named main file was not written', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    const h = fakeHandler('fake-a', ['java-jar'], 10, {
      run: async (ctx) => {
        await fs.writeFile(path.join(ctx.outDir, 'real.txt'), 'x');
        return { ok: true, primary: 'missing.txt' };
      },
    });
    const { dispatcher } = harness(root, [h]);
    const r = await dispatcher.decompile(file);
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.entry.record.primary).toBeNull();
    expect(r.entry.record.warnings.join(' ')).toMatch(/missing\.txt/);
    expect(r.entry.record.stats.files).toBe(1);
  });
});

describe('identify', () => {
  it('lists candidates with availability and the other handlers', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'lib.jar', jar());
    const a = fakeHandler('fake-a', ['java-jar'], 100, { available: { available: false, reason: 'Java was not found.' } });
    const b = fakeHandler('fake-b', ['zip', 'java-jar'], 10);
    const c = fakeHandler('fake-c', ['dex'], 10);
    const { dispatcher } = harness(root, [a, b, c]);
    const info = await dispatcher.identify(file);
    expect(info.candidates.map((x) => [x.handler.id, x.availability.available])).toEqual([
      ['fake-a', false],
      ['fake-b', true],
    ]);
    expect(info.others.map((x) => x.handler.id)).toEqual(['fake-c']);
    const text = renderIdentifyReport(info);
    expect(text).toContain('Java archive (JAR)');
    expect(text).toContain('Java was not found.');
    expect(text).toContain('Fake fake-c');
  });
});
