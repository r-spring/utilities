import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChecksumError, downloadVerified } from '../src/core/toolchain/download.js';
import { MARKER, ToolchainManager, archiveNameMapper } from '../src/core/toolchain/manager.js';
import { withLock } from '../src/core/toolchain/lock.js';
import { DownloadDeclinedError, Toolbox, type DownloadRequest } from '../src/core/toolchain/toolbox.js';
import { forgetJavaInfo, javaMajor, parseReleaseFile } from '../src/core/toolchain/runtimes.js';
import { describeRow, toolRows } from '../src/core/toolchain/status.js';
import type { ToolDownload, ToolManifest } from '../src/core/toolchain/types.js';
import { buildTarGz } from './helpers/tar.js';
import { buildZip } from './helpers/zip.js';
import { fakeJava, serveFiles, sha256, type FileServer } from './helpers/tools.js';
import { tempDir, writeFile } from './helpers/tmp.js';

const servers: FileServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  forgetJavaInfo();
});

async function serve(files: Record<string, Uint8Array | string>, opts: { delayMs?: number } = {}): Promise<FileServer> {
  const s = await serveFiles(files, opts);
  servers.push(s);
  return s;
}

const isWin = process.platform === 'win32';

describe('downloadVerified', () => {
  it('accepts exactly the pinned bytes and refuses anything else', async () => {
    const dir = await tempDir();
    const body = 'pinned content';
    const s = await serve({ 'a.bin': body, 'b.bin': `${body}!` });
    const dest = path.join(dir, 'a.bin');
    await downloadVerified(s.url('a.bin'), dest, { sha256: sha256(body), size: body.length });
    expect(await fs.readFile(dest, 'utf8')).toBe(body);

    const wrongHash = path.join(dir, 'wrong-hash.bin');
    await expect(downloadVerified(s.url('a.bin'), wrongHash, { sha256: sha256('other'), size: body.length })).rejects.toBeInstanceOf(ChecksumError);
    await expect(fs.access(wrongHash)).rejects.toThrow();

    const wrongSize = path.join(dir, 'wrong-size.bin');
    await expect(downloadVerified(s.url('b.bin'), wrongSize, { sha256: sha256(body), size: body.length })).rejects.toBeInstanceOf(ChecksumError);
    await expect(fs.access(wrongSize)).rejects.toThrow();
  });

  it('never downloads without a valid pin', async () => {
    const dir = await tempDir();
    await expect(downloadVerified('https://example.invalid/x', path.join(dir, 'x'), { sha256: '', size: 1 })).rejects.toThrow(/No valid SHA-256/);
    await expect(downloadVerified('https://example.invalid/x', path.join(dir, 'x'), { sha256: 'a'.repeat(64), size: 0 })).rejects.toThrow(/No size/);
  });

  it('reports an HTTP error plainly', async () => {
    const dir = await tempDir();
    const s = await serve({});
    await expect(downloadVerified(s.url('missing'), path.join(dir, 'x'), { sha256: 'a'.repeat(64), size: 4 })).rejects.toThrow(/HTTP 404/);
  });
});

describe('withLock', () => {
  it('runs one holder at a time and frees the lock after an error', async () => {
    const dir = await tempDir();
    const lock = path.join(dir, 'locks', 'x.lock');
    const order: string[] = [];
    const slow = withLock(lock, async () => {
      order.push('a-start');
      await new Promise((r) => setTimeout(r, 300));
      order.push('a-end');
    }, { pollMs: 20 });
    await new Promise((r) => setTimeout(r, 50));
    const second = withLock(lock, () => {
      order.push('b');
      return Promise.resolve();
    }, { pollMs: 20 });
    await Promise.all([slow, second]);
    expect(order).toEqual(['a-start', 'a-end', 'b']);

    await expect(withLock(lock, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(withLock(lock, () => Promise.resolve('free'))).resolves.toBe('free');
  });

  it('takes over a lock whose holder is gone', async () => {
    const dir = await tempDir();
    const lock = path.join(dir, 'x.lock');
    await fs.writeFile(lock, JSON.stringify({ pid: 2 ** 22 + 12345, host: 'gone', at: 0 }));
    const old = new Date(Date.now() - 10 * 60 * 1000);
    await fs.utimes(lock, old, old);
    await expect(withLock(lock, () => Promise.resolve('mine'), { pollMs: 20 })).resolves.toBe('mine');
  });
});

/** A manifest of fake tools served from a local HTTP server. */
async function fakeManifest(s: FileServer, files: Record<string, Buffer>): Promise<ToolManifest> {
  const dl = (name: string, extra: Omit<ToolDownload, 'url' | 'sha256' | 'size'>): ToolDownload => {
    const body = files[name] as Buffer;
    return { url: s.url(name), sha256: sha256(body), size: body.length, ...extra };
  };
  return {
    'fake-zip': {
      id: 'fake-zip',
      name: 'Fake Zip Tool',
      version: '1.0',
      purpose: 'test',
      homepage: 'https://example.invalid',
      license: 'MIT',
      downloads: { 'linux-x64': dl('tool.zip', { archive: 'zip', strip: 1, entry: 'bin/tool', executables: ['bin/helper'] }) },
    },
    'fake-tar': {
      id: 'fake-tar',
      name: 'Fake Tar Tool',
      version: '2.0',
      purpose: 'test',
      homepage: 'https://example.invalid',
      license: 'MIT',
      downloads: { 'linux-x64': dl('tool.tar.gz', { archive: 'tar.gz', strip: 1, entry: 'bin/run' }) },
    },
    'fake-jar': {
      id: 'fake-jar',
      name: 'Fake Jar',
      version: '3.0',
      purpose: 'test',
      homepage: 'https://example.invalid',
      license: 'MIT',
      downloads: { 'linux-x64': dl('tool.jar', { archive: 'none', entry: 'tool-3.0.jar' }) },
    },
    'fake-bad': {
      id: 'fake-bad',
      name: 'Fake Bad Tool',
      version: '1.0',
      purpose: 'test',
      homepage: 'https://example.invalid',
      license: 'MIT',
      downloads: { 'linux-x64': { ...dl('tool.jar', { archive: 'none', entry: 'x.jar' }), sha256: sha256('something else') } },
    },
  };
}

async function fixtureServer(opts: { delayMs?: number } = {}): Promise<{ s: FileServer; manifest: ToolManifest }> {
  const files: Record<string, Buffer> = {
    'tool.zip': Buffer.from(
      buildZip([
        { name: 'tool-1.0/bin/tool', data: '#!/bin/sh\necho tool\n', unixMode: 0o100755 },
        { name: 'tool-1.0/bin/helper', data: 'helper', unixMode: 0o100644 },
        { name: 'tool-1.0/README', data: 'read me' },
      ]),
    ),
    'tool.tar.gz': buildTarGz([
      { name: 'run-2.0/', type: '5' },
      { name: 'run-2.0/bin/run', data: 'run', mode: 0o755 },
      { name: 'run-2.0/lib/real.txt', data: 'real' },
      { name: 'run-2.0/lib/link.txt', type: '2', linkName: 'real.txt' },
    ]),
    'tool.jar': Buffer.from('PK fake jar'),
  };
  const s = await serve(files, opts);
  return { s, manifest: await fakeManifest(s, files) };
}

describe('ToolchainManager', () => {
  it('installs a zip with the top folder stripped, marks it and finds it again', async () => {
    const root = await tempDir();
    const { s, manifest } = await fixtureServer();
    const m = new ToolchainManager(root, { platform: 'linux-x64', manifest });
    expect(await m.installed('fake-zip')).toBeUndefined();
    const steps: string[] = [];
    const t = await m.install('fake-zip', { onStep: (s) => steps.push(s.step === 'downloading' ? `${s.received} of ${s.total}` : s.step) });
    const count = steps.length;
    const size = manifest['fake-zip']?.downloads['linux-x64']?.size;
    expect(steps.slice(-2)).toEqual([`${size} of ${size}`, 'unpacking']);
    expect(t.version).toBe('1.0');
    expect(t.entry).toBe(path.join(root, 'fake-zip', '1.0', 'bin', 'tool'));
    expect(await fs.readFile(path.join(t.dir, 'README'), 'utf8')).toBe('read me');
    await expect(fs.access(path.join(t.dir, 'tool-1.0'))).rejects.toThrow();
    const marker = JSON.parse(await fs.readFile(path.join(t.dir, MARKER), 'utf8')) as { sha256: string; version: string };
    expect(marker).toMatchObject({ version: '1.0', sha256: manifest['fake-zip']?.downloads['linux-x64']?.sha256 });
    if (!isWin) {
      expect((await fs.stat(t.entry)).mode & 0o111).not.toBe(0);
      expect((await fs.stat(path.join(t.dir, 'bin', 'helper'))).mode & 0o111).not.toBe(0);
    }
    expect(await m.isCurrent('fake-zip')).toBe(true);
    // Installing again does not download again.
    await m.install('fake-zip', { onStep: (s) => steps.push(s.step) });
    expect(steps.slice(count)).toEqual([]);
    expect(s.hits.get('tool.zip')).toBe(1);
    expect((await m.installed('fake-zip'))?.entry).toBe(t.entry);
    // Nothing is left in the staging folder.
    expect(await fs.readdir(path.join(root, '.staging'))).toEqual([]);
  });

  it('installs a tar.gz and turns a symbolic link into a copy', async () => {
    const root = await tempDir();
    const { manifest } = await fixtureServer();
    const m = new ToolchainManager(root, { platform: 'linux-x64', manifest });
    const t = await m.install('fake-tar');
    expect(t.entry).toBe(path.join(root, 'fake-tar', '2.0', 'bin', 'run'));
    const link = path.join(t.dir, 'lib', 'link.txt');
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(false);
    expect(await fs.readFile(link, 'utf8')).toBe('real');
  });

  it('installs a bare JAR, and refuses a download whose hash does not match', async () => {
    const root = await tempDir();
    const { manifest } = await fixtureServer();
    const m = new ToolchainManager(root, { platform: 'linux-x64', manifest });
    expect((await m.install('fake-jar')).entry).toBe(path.join(root, 'fake-jar', '3.0', 'tool-3.0.jar'));
    await expect(m.install('fake-bad')).rejects.toBeInstanceOf(ChecksumError);
    expect(await m.installed('fake-bad')).toBeUndefined();
    await expect(m.install('nope')).rejects.toThrow(/No download is known/);
    const other = new ToolchainManager(root, { platform: 'darwin-x64', manifest });
    await expect(other.install('fake-jar')).rejects.toThrow(/no download for darwin-x64/);
  });

  it('two installs at once download once', async () => {
    const root = await tempDir();
    const { s, manifest } = await fixtureServer({ delayMs: 300 });
    const a = new ToolchainManager(root, { platform: 'linux-x64', manifest });
    const b = new ToolchainManager(root, { platform: 'linux-x64', manifest });
    const [x, y] = await Promise.all([a.install('fake-jar'), b.install('fake-jar')]);
    expect(x.entry).toBe(y.entry);
    expect(s.hits.get('tool.jar')).toBe(1);
  });

  it('removes one tool or all of them', async () => {
    const root = await tempDir();
    const { manifest } = await fixtureServer();
    const m = new ToolchainManager(root, { platform: 'linux-x64', manifest });
    await m.install('fake-jar');
    await m.install('fake-tar');
    expect(await m.sizeOnDisk('fake-jar')).toBeGreaterThan(0);
    await m.remove('fake-jar');
    expect(await m.installed('fake-jar')).toBeUndefined();
    expect(await m.installed('fake-tar')).toBeDefined();
    await expect(m.remove('../escape')).rejects.toThrow(/not a tool id/);
    expect(await m.clear()).toBeGreaterThan(0);
    expect(await m.installed('fake-tar')).toBeUndefined();
  });

  it('maps archive names: strip and only', () => {
    const strip = archiveNameMapper({ url: '', sha256: '', size: 1, archive: 'tar.gz', strip: 1, entry: 'bin/x' });
    expect(strip('jdk-21/bin/java')).toBe('bin/java');
    expect(strip('jdk-21/')).toBeUndefined();
    const only = archiveNameMapper({ url: '', sha256: '', size: 1, archive: 'zip', only: 'tools/any/linux-x64/', entry: 'ilspycmd' });
    expect(only('tools/any/linux-x64/ilspycmd')).toBe('ilspycmd');
    expect(only('lib/other')).toBeUndefined();
  });
});

describe('runtimes', () => {
  it('reads Java versions', () => {
    expect(javaMajor('1.8.0_392')).toBe(8);
    expect(javaMajor('21.0.5')).toBe(21);
    expect(javaMajor('25')).toBe(25);
    expect(javaMajor('abc')).toBeUndefined();
    expect(parseReleaseFile('JAVA_VERSION="21.0.5"\nIMPLEMENTOR="Eclipse Adoptium"\n')).toMatchObject({ JAVA_VERSION: '21.0.5' });
  });
});

describe('Toolbox', () => {
  it('uses an explicit Java setting as given, and says when it is too old', async () => {
    const root = await tempDir();
    const old = await fakeJava(path.join(root, 'jdk11'), '11.0.20');
    const tb = new Toolbox({ settings: () => ({ javaPath: old }), env: {} });
    const l = await tb.lookupJava(17);
    expect(l.found).toBe(false);
    expect(!l.found && l.reason).toMatch(/points at Java 11\.0\.20, but this needs Java 17 or newer/);

    const ok = await fakeJava(path.join(root, 'jdk21'), '21.0.5', true);
    const good = await new Toolbox({ settings: () => ({ javaPath: ok }), env: {} }).lookupJava(17, true);
    expect(good).toMatchObject({ found: true, tool: { version: '21.0.5', source: 'setting decompilator.java.path', managed: false } });
  });

  it('skips a JAVA_HOME that is too old and offers the download instead', async () => {
    const root = await tempDir();
    const old = await fakeJava(path.join(root, 'jdk8'), '1.8.0_392');
    const manager = new ToolchainManager(path.join(root, 'toolchain'), { platform: 'linux-x64' });
    const l = await new Toolbox({ manager, settings: () => ({}), env: { JAVA_HOME: old } }).lookupJava(17);
    expect(l.found).toBe(false);
    expect(!l.found && l.reason).toMatch(/Found only Java 1\.8\.0_392 \(.*\) from JAVA_HOME|Found only Java 1\.8\.0_392 from JAVA_HOME/);
    expect(!l.found && l.download).toMatchObject({ id: 'temurin-jre', version: '21.0.13.1+2' });
    const jdk = await new Toolbox({ manager, settings: () => ({}), env: {} }).lookupJava(25, true);
    expect(!jdk.found && jdk.download).toMatchObject({ id: 'temurin-jdk' });
  });

  it('finds Java from JAVA_HOME and a JAR from its setting', async () => {
    const root = await tempDir();
    const home = await fakeJava(path.join(root, 'jdk17'), '17.0.9');
    const jar = await writeFile(root, 'tools/vineflower-1.11.1.jar', 'PK');
    const tb = new Toolbox({ settings: () => ({ vineflowerPath: path.join(root, 'tools') }), env: { JAVA_HOME: home } });
    expect(await tb.lookupJava(17)).toMatchObject({ found: true, tool: { source: 'JAVA_HOME', version: '17.0.9' } });
    expect(await tb.lookupJar('vineflower')).toMatchObject({ found: true, tool: { path: jar, version: '1.11.1' } });
    const bad = await new Toolbox({ settings: () => ({ cfrPath: path.join(root, 'nothing') }), env: {} }).lookupJar('cfr');
    expect(!bad.found && bad.reason).toMatch(/decompilator\.cfr\.path/);
  });

  it('downloads after one confirmation, or reports a decline', async () => {
    const root = await tempDir();
    const { s, manifest } = await fixtureServer();
    const manager = new ToolchainManager(path.join(root, 'toolchain'), { platform: 'linux-x64', manifest });
    const asked: DownloadRequest[] = [];
    const lookups = [
      { found: false as const, reason: 'missing', download: manager.downloadInfo('fake-jar') },
      { found: false as const, reason: 'missing', download: manager.downloadInfo('fake-tar') },
    ];
    const no = new Toolbox({
      manager,
      settings: () => ({}),
      env: {},
      confirmDownload: (r) => {
        asked.push(r);
        return Promise.resolve(false);
      },
    });
    await expect(no.ensure(lookups, { purpose: 'test' })).rejects.toBeInstanceOf(DownloadDeclinedError);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.downloads.map((d) => d.id)).toEqual(['fake-jar', 'fake-tar']);
    expect(s.hits.size).toBe(0);

    const yes = new Toolbox({ manager, settings: () => ({}), env: {}, confirmDownload: () => Promise.resolve(true) });
    const tools = await yes.ensure(lookups, { purpose: 'test' });
    expect(tools.map((t) => t.managed)).toEqual([true, true]);
    expect(tools[0]?.path).toBe(path.join(root, 'toolchain', 'fake-jar', '3.0', 'tool-3.0.jar'));
    expect(Toolbox.describeDownloads(asked[0]?.downloads ?? [])).toMatch(/Fake Jar 3\.0 \(.+\) and Fake Tar Tool 2\.0/);
  });

  it('gets what was agreed to without asking again, and still asks about anything else', async () => {
    const root = await tempDir();
    const { manifest } = await fixtureServer();
    const manager = new ToolchainManager(path.join(root, 'toolchain'), { platform: 'linux-x64', manifest });
    const asked: string[][] = [];
    const box = new Toolbox({
      manager,
      settings: () => ({}),
      env: {},
      confirmDownload: (r) => {
        asked.push(r.downloads.map((d) => d.id));
        return Promise.resolve(false);
      },
    }).withApproved(['fake-jar']);
    const missing = (id: string) => ({ found: false as const, reason: 'missing', download: manager.downloadInfo(id) });
    expect(await box.ensure([missing('fake-jar')], { purpose: 'test' })).toMatchObject([{ managed: true }]);
    expect(asked).toEqual([]);
    await expect(box.ensure([missing('fake-tar')], { purpose: 'test' })).rejects.toBeInstanceOf(DownloadDeclinedError);
    expect(asked).toEqual([['fake-tar']]);
  });

  it('offers Ghidra as a download only when no installation was found, and says how to install it', async () => {
    const root = await tempDir();
    const manager = new ToolchainManager(path.join(root, 'toolchain'), { platform: 'linux-x64' });
    const l = await new Toolbox({ manager, settings: () => ({}), env: {} }).lookupGhidra();
    expect(l.found).toBe(false);
    expect(!l.found && l.download?.id).toBe('ghidra');
    expect(!l.found && l.reason).toMatch(/github\.com\/NationalSecurityAgency\/ghidra\/releases/);
    const none = await new Toolbox({ settings: () => ({}), env: {} }).lookupGhidra();
    expect(!none.found && none.download).toBeUndefined();
    // A setting that points nowhere is reported, not silently replaced by a download.
    const wrong = await new Toolbox({ manager, settings: () => ({ ghidraPath: path.join(root, 'nowhere') }), env: {} }).lookupGhidra();
    expect(!wrong.found && wrong.download).toBeUndefined();
  });

  it('lists every tool for Manage Tools', async () => {
    const root = await tempDir();
    const manager = new ToolchainManager(path.join(root, 'toolchain'), { platform: 'darwin-arm64' });
    const home = await fakeJava(path.join(root, 'jdk21'), '21.0.5');
    const rows = await toolRows(new Toolbox({ manager, settings: () => ({ javaPath: home }), env: {} }));
    expect(rows.map((r) => r.key)).toEqual(['java', 'jadx', 'vineflower', 'cfr', 'ilspycmd', 'dotnet', 'decompilator-rs', 'wabt', '7zip', 'upx', 'innoextract', 'pycdc', 'unluac', 'ffdec', 'heimdall', 'cpp2il', 'ghidra', 'jdk']);
    const java = rows.find((r) => r.key === 'java');
    expect(java && describeRow(java).status).toMatch(/^21\.0\.5, from setting decompilator\.java\.path/);
    const jadx = rows.find((r) => r.key === 'jadx');
    expect(jadx && describeRow(jadx).status).toMatch(/downloads on first use \(.+ from github\.com\)/);
    const ghidra = rows.find((r) => r.key === 'ghidra');
    expect(ghidra && describeRow(ghidra).status).toMatch(/^not installed; downloads on first use, after asking \(\d+ MB from github\.com\)/);
  });
});

describe('Toolbox with a Java runtime installed by the manager', () => {
  it('finds the downloaded JRE by its release file', async () => {
    const root = await tempDir();
    const javaName = isWin ? 'java.exe' : 'java';
    const files = {
      'jre.tar.gz': buildTarGz([
        { name: 'jdk-21.0.13+2-jre/release', data: 'JAVA_VERSION="21.0.13"\nMODULES="java.base"\n' },
        { name: `jdk-21.0.13+2-jre/bin/${javaName}`, data: '', mode: 0o755 },
      ]),
    };
    const s = await serve(files);
    const body = files['jre.tar.gz'];
    const platform = 'linux-x64' as const;
    const manifest: ToolManifest = {
      'temurin-jre': {
        id: 'temurin-jre',
        name: 'Java runtime',
        version: '21.0.13+2',
        purpose: 'test',
        homepage: 'https://example.invalid',
        license: 'GPL-2.0-only WITH Classpath-exception-2.0',
        downloads: { [platform]: { url: s.url('jre.tar.gz'), sha256: sha256(body), size: body.length, archive: 'tar.gz', strip: 1, entry: `bin/${javaName}` } },
      },
    };
    const manager = new ToolchainManager(path.join(root, 'toolchain'), { platform, manifest });
    const tb = new Toolbox({ manager, settings: () => ({}), env: {}, confirmDownload: () => Promise.resolve(true) });
    const before = await tb.lookupJava(17);
    expect(before.found).toBe(false);
    const [java] = await tb.ensure([before], { purpose: 'test' });
    expect(java).toMatchObject({ id: 'java', version: '21.0.13', managed: true, source: 'downloaded' });
    expect(await tb.lookupJava(17)).toMatchObject({ found: true, tool: { managed: true, version: '21.0.13' } });
    // A JRE is not a JDK: Ghidra would need the JDK download.
    expect((await tb.lookupJava(17, true)).found).toBe(false);
  });
});
