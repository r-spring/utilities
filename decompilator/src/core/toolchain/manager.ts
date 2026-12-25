import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { type Logger, UserError, errorMessage, nullLogger } from '../types.js';
import { extractZip } from '../archive/zipExtract.js';
import { extractTar } from '../archive/tarExtract.js';
import { folderStats } from '../cache.js';
import { MANIFEST } from './manifest.js';
import { downloadVerified } from './download.js';
import { withLock } from './lock.js';
import { describeRunFailure, runProcess } from '../process/run.js';
import type { Platform, ToolDownload, ToolManifest, ToolManifestEntry } from './types.js';

/**
 * Downloads pinned tools into `<root>/<id>/<version>/`.
 *
 * - Every download is checked against its pinned size and SHA-256; nothing else runs.
 * - Archives are unpacked with the built-in streaming readers and their limits.
 * - Installs are atomic: unpacked in `<root>/.staging/`, then renamed into place. A
 *   folder counts as installed only when its marker file is there, and the marker is
 *   written before the rename, so readers need no lock.
 * - One lock per tool, shared by all VS Code windows, so a tool is never downloaded
 *   twice at the same time.
 */

export const MARKER = '.decompilator-tool.json';

export interface InstalledTool {
  id: string;
  version: string;
  /** The version folder. */
  dir: string;
  /** Absolute path of the entry file (the java program, the JAR, ...). */
  entry: string;
  sha256: string;
  url: string;
  installedAt: string;
}

interface Marker {
  schema: 1;
  id: string;
  version: string;
  sha256: string;
  url: string;
  size: number;
  entry: string;
  platform: Platform;
  installedAt: string;
}

/** What a download prompt shows. */
export interface DownloadInfo {
  id: string;
  name: string;
  version: string;
  size: number;
  host: string;
  url: string;
  license: string;
}

/** Where an install is, as numbers, for a progress bar. */
export type InstallStep = { step: 'waiting' } | { step: 'downloading'; received: number; total: number } | { step: 'unpacking' };

export interface InstallOptions {
  signal?: AbortSignal | undefined;
  onProgress?: ((message: string) => void) | undefined;
  onStep?: ((step: InstallStep) => void) | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export function currentPlatform(platform: NodeJS.Platform = process.platform, arch: string = process.arch): Platform {
  if (platform === 'win32') return 'win32-x64';
  if (platform === 'darwin') return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
  return arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
}

function versionFolder(version: string): string {
  return version.replace(/[^A-Za-z0-9._+-]/g, '_');
}

function mbText(n: number): string {
  return `${(n / (1024 * 1024)).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
}

/** Applies a download's `strip` and `only` to an archive entry name. */
export function archiveNameMapper(dl: ToolDownload): (name: string) => string | undefined {
  return (name: string) => {
    const parts = name.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.');
    const stripped = parts.slice(dl.strip ?? 0);
    if (stripped.length === 0) return undefined;
    let rel = stripped.join('/') + (name.endsWith('/') ? '/' : '');
    if (dl.only) {
      if (!rel.startsWith(dl.only)) return undefined;
      rel = rel.slice(dl.only.length);
      if (rel === '' || rel === '/') return undefined;
    }
    return rel;
  };
}

export class ToolchainManager {
  readonly manifest: ToolManifest;
  readonly platform: Platform;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(
    readonly root: string,
    opts: { logger?: Logger | undefined; platform?: Platform | undefined; manifest?: ToolManifest | undefined; fetchImpl?: typeof fetch | undefined } = {},
  ) {
    this.logger = opts.logger ?? nullLogger;
    this.platform = opts.platform ?? currentPlatform();
    this.manifest = opts.manifest ?? MANIFEST;
    this.fetchImpl = opts.fetchImpl;
  }

  entry(id: string): ToolManifestEntry | undefined {
    return this.manifest[id];
  }

  /** The pinned download for this platform, if there is one. */
  download(id: string): ToolDownload | undefined {
    return this.manifest[id]?.downloads[this.platform];
  }

  downloadInfo(id: string): DownloadInfo | undefined {
    const entry = this.manifest[id];
    const dl = entry?.downloads[this.platform];
    if (!entry || !dl) return undefined;
    let host = dl.url;
    try {
      host = new URL(dl.url).host;
    } catch {
      // keep the URL
    }
    // A download unpacked by another pinned tool brings that tool along (7-Zip and its 7zr).
    const helper = dl.extractWith ? this.manifest[dl.extractWith]?.downloads[this.platform] : undefined;
    const size = dl.size + (helper?.size ?? 0);
    return { id, name: entry.name, version: entry.version, size, host, url: dl.url, license: entry.license };
  }

  toolDir(id: string): string {
    return path.join(this.root, id);
  }

  private async readMarker(dir: string, id: string): Promise<InstalledTool | undefined> {
    try {
      const m = JSON.parse(await fs.readFile(path.join(dir, MARKER), 'utf8')) as Partial<Marker>;
      if (m.schema !== 1 || m.id !== id || typeof m.entry !== 'string' || typeof m.version !== 'string') return undefined;
      const entry = path.join(dir, ...m.entry.split('/'));
      if (!(await fs.stat(entry)).isFile()) return undefined;
      return {
        id,
        version: m.version,
        dir,
        entry,
        sha256: String(m.sha256 ?? ''),
        url: String(m.url ?? ''),
        installedAt: String(m.installedAt ?? ''),
      };
    } catch {
      return undefined;
    }
  }

  /** Every complete install of a tool, newest first. */
  async installedVersions(id: string): Promise<InstalledTool[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.toolDir(id));
    } catch {
      return [];
    }
    const out: InstalledTool[] = [];
    for (const name of names) {
      const t = await this.readMarker(path.join(this.toolDir(id), name), id);
      if (t) out.push(t);
    }
    return out.sort((a, b) => b.installedAt.localeCompare(a.installedAt));
  }

  /** The pinned version if installed; otherwise the newest older install (until the user updates). */
  async installed(id: string): Promise<InstalledTool | undefined> {
    const entry = this.manifest[id];
    if (entry) {
      const pinned = await this.readMarker(path.join(this.toolDir(id), versionFolder(entry.version)), id);
      if (pinned) return pinned;
    }
    return (await this.installedVersions(id))[0];
  }

  /** True when the pinned version for this platform is installed. */
  async isCurrent(id: string): Promise<boolean> {
    const entry = this.manifest[id];
    const dl = this.download(id);
    if (!entry || !dl) return false;
    const t = await this.readMarker(path.join(this.toolDir(id), versionFolder(entry.version)), id);
    return t !== undefined && t.sha256 === dl.sha256;
  }

  /** Download, verify, unpack and install the pinned version. Returns at once when it is already installed. */
  async install(id: string, opts: InstallOptions = {}): Promise<InstalledTool> {
    const entry = this.manifest[id];
    const dl = this.download(id);
    if (!entry) throw new UserError(`No download is known for "${id}".`);
    if (!dl) throw new UserError(`${entry.name} has no download for ${this.platform}.`);
    const finalDir = path.join(this.toolDir(id), versionFolder(entry.version));
    const lockFile = path.join(this.root, '.locks', `${id}.lock`);
    await fs.mkdir(this.root, { recursive: true });

    return withLock(
      lockFile,
      async () => {
        const already = await this.readMarker(finalDir, id);
        if (already && already.sha256 === dl.sha256) return already;

        const staging = path.join(this.root, '.staging', `${id}-${process.pid}-${randomBytes(4).toString('hex')}`);
        await fs.mkdir(staging, { recursive: true });
        try {
          const file = path.join(staging, dl.archive === 'none' ? 'download.bin' : dl.archive === '7z' ? 'download.exe' : `download.${dl.archive}`);
          this.logger.info(`downloading ${entry.name} ${entry.version} from ${dl.url}`);
          let lastReport = 0;
          await downloadVerified(dl.url, file, dl, {
            signal: opts.signal,
            fetchImpl: opts.fetchImpl ?? this.fetchImpl,
            onProgress: (received, total) => {
              const now = Date.now();
              if (now - lastReport < 250 && received < total) return;
              lastReport = now;
              opts.onProgress?.(`downloading ${entry.name}: ${mbText(received)} of ${mbText(total)}`);
              opts.onStep?.({ step: 'downloading', received, total });
            },
          });
          this.logger.info(`${entry.name} ${entry.version}: size and SHA-256 verified`);

          const content = path.join(staging, 'content');
          await fs.mkdir(content, { recursive: true });
          opts.onProgress?.(`unpacking ${entry.name}…`);
          opts.onStep?.({ step: 'unpacking' });
          let written: string[] = [];
          if (dl.archive === 'none') {
            await fs.rename(file, path.join(content, ...dl.entry.split('/')));
          } else if (dl.archive === '7z') {
            written = await this.unpackWithHelper(entry.name, dl, file, content, opts);
            await fs.rm(file, { force: true });
          } else {
            const options = { signal: opts.signal, mapName: archiveNameMapper(dl), keepExecutable: true };
            const r =
              dl.archive === 'zip'
                ? await extractZip(file, content, options)
                : await extractTar(file, content, { ...options, compression: dl.archive === 'tar.xz' ? 'xz' : 'gzip' });
            for (const w of r.warnings.slice(0, 20)) this.logger.debug(`${entry.name}: ${w}`);
            written = r.written;
            await fs.rm(file, { force: true });
          }
          const entryPath = path.join(content, ...dl.entry.split('/'));
          const st = await fs.stat(entryPath).catch(() => undefined);
          if (!st?.isFile()) {
            const seen = written.length > 0 ? ` It holds ${written.length} file(s), such as ${written.slice(0, 6).join(', ')}.` : ' Nothing was unpacked from it.';
            throw new UserError(`${entry.name} was downloaded, but "${dl.entry}" is not in it. The pinned download does not match its expected layout.${seen}`);
          }
          if (process.platform !== 'win32') {
            for (const rel of [dl.entry, ...(dl.executables ?? [])]) {
              await fs.chmod(path.join(content, ...rel.split('/')), 0o755).catch(() => undefined);
            }
          }
          const marker: Marker = {
            schema: 1,
            id,
            version: entry.version,
            sha256: dl.sha256,
            url: dl.url,
            size: dl.size,
            entry: dl.entry,
            platform: this.platform,
            installedAt: new Date().toISOString(),
          };
          await fs.writeFile(path.join(content, MARKER), `${JSON.stringify(marker, null, 2)}\n`);

          await fs.mkdir(this.toolDir(id), { recursive: true });
          await fs.rm(finalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
          await renameWithRetry(content, finalDir);
        } finally {
          await fs.rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
        }

        // Older versions of this tool are no longer needed (a running one may keep files busy on Windows).
        for (const name of await fs.readdir(this.toolDir(id)).catch(() => [] as string[])) {
          const dir = path.join(this.toolDir(id), name);
          if (dir !== finalDir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
        const done = await this.readMarker(finalDir, id);
        if (!done) throw new UserError(`${entry.name} was installed but cannot be read back from "${finalDir}".`);
        this.logger.info(`${entry.name} ${entry.version} installed in ${finalDir}`);
        return done;
      },
      {
        signal: opts.signal,
        onWait: () => {
          opts.onProgress?.(`waiting for another window that is downloading ${entry.name}…`);
          opts.onStep?.({ step: 'waiting' });
        },
      },
    );
  }

  /**
   * Unpacks a download that the built-in readers cannot read (7-Zip's own installer) with
   * another pinned tool, installed first. The helper only ever sees a file whose size and
   * SHA-256 were just checked.
   */
  private async unpackWithHelper(name: string, dl: ToolDownload, file: string, content: string, opts: InstallOptions): Promise<string[]> {
    if (!dl.extractWith) throw new UserError(`${name}: the pinned download names no tool to unpack it with.`);
    const helper = await this.install(dl.extractWith, { ...opts, onStep: undefined });
    const r = await runProcess(helper.entry, {
      args: ['x', '-y', '-bd', '-bso0', '-bsp0', `-o${content}`, file],
      timeoutMs: 5 * 60 * 1000,
      signal: opts.signal,
      logger: this.logger,
    });
    if (!r.ok) throw new UserError(`${name} was downloaded but could not be unpacked. ${describeRunFailure(r, this.manifest[dl.extractWith]?.name ?? dl.extractWith, 5 * 60 * 1000)}`);
    const written: string[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      for (const d of await fs.readdir(dir, { withFileTypes: true })) {
        const r2 = rel ? `${rel}/${d.name}` : d.name;
        if (d.isDirectory()) await walk(path.join(dir, d.name), r2);
        else written.push(r2);
      }
    };
    await walk(content, '');
    return written;
  }

  /** Delete every downloaded version of a tool (waits for an install in progress to finish). */
  async remove(id: string, signal?: AbortSignal): Promise<void> {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new UserError(`"${id}" is not a tool id.`);
    await withLock(
      path.join(this.root, '.locks', `${id}.lock`),
      async () => {
        try {
          await fs.rm(this.toolDir(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        } catch (err) {
          throw new UserError(`${this.manifest[id]?.name ?? id} could not be removed; it may be in use. Close the programs using it and try again. (${errorMessage(err)})`);
        }
      },
      { signal },
    );
  }

  /** Bytes used by a tool's downloads. */
  async sizeOnDisk(id: string): Promise<number> {
    return (await folderStats(this.toolDir(id))).bytes;
  }

  /** Delete every downloaded tool. Returns the bytes freed. */
  async clear(): Promise<number> {
    const bytes = (await folderStats(this.root)).bytes;
    let names: string[];
    try {
      names = await fs.readdir(this.root);
    } catch {
      return 0;
    }
    const failures: string[] = [];
    for (const name of names) {
      if (name.startsWith('.')) continue;
      await this.remove(name).catch(() => failures.push(this.manifest[name]?.name ?? name));
    }
    if (failures.length > 0) {
      throw new UserError(`Some tools could not be removed because they are in use: ${failures.join(', ')}. Close the programs using them and try again.`);
    }
    return bytes;
  }

  /** Remove staging folders left by a crash (older than a day). */
  async cleanStaging(): Promise<void> {
    const dir = path.join(this.root, '.staging');
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      const p = path.join(dir, name);
      const st = await fs.stat(p).catch(() => undefined);
      if (st && Date.now() - st.mtimeMs > 24 * 60 * 60 * 1000) await fs.rm(p, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (i >= 6 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      await new Promise((r) => setTimeout(r, 150 * (i + 1)));
    }
  }
}
