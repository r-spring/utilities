import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { sha256File } from '../util/hash.js';
import { type Logger, UserError } from '../types.js';
import { MANIFEST } from './manifest.js';
import type { Platform, ToolDownload } from './types.js';

/**
 * Downloads pinned tools into `<toolchainDir>/<id>/`.
 *
 * Status in 0.2.0: NOT wired to any handler or command. Single-file downloads
 * (`archive: 'none'`) work; archive extraction and the per-handler calls arrive with
 * the tool-downloader milestone. Checksums are always verified, and an entry without
 * a pinned SHA-256 is refused.
 */

export function currentPlatform(platform: NodeJS.Platform = process.platform, arch: string = process.arch): Platform {
  if (platform === 'win32') return 'win32-x64';
  if (platform === 'darwin') return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
  return arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
}

export class ToolchainManager {
  constructor(
    private readonly toolchainDir: string,
    private readonly logger: Logger,
    private readonly platform: Platform = currentPlatform(),
  ) {}

  toolDir(id: string): string {
    return path.join(this.toolchainDir, id);
  }

  /** Download, verify and install one tool. Returns the executable path. */
  async download(id: string, signal?: AbortSignal): Promise<string> {
    const entry = MANIFEST[id];
    if (!entry) throw new UserError(`No download is known for tool "${id}".`);
    const dl: ToolDownload | undefined = entry.downloads[this.platform];
    if (!dl) throw new UserError(`${entry.displayName} has no download for ${this.platform}.`);
    if (!/^[0-9a-f]{64}$/i.test(dl.sha256)) {
      throw new UserError(`${entry.displayName} has no pinned SHA-256 checksum, so it will not be downloaded.`);
    }
    if (dl.archive !== 'none') {
      throw new UserError(`Unpacking ${dl.archive} downloads is not implemented yet (${entry.displayName}).`);
    }
    const root = this.toolDir(id);
    await fs.mkdir(root, { recursive: true });
    const tmp = path.join(root, `.download-${process.pid}-${Date.now()}`);
    this.logger.info(`downloading ${entry.displayName} from ${dl.url}`);
    try {
      const res = await fetch(dl.url, signal ? { signal } : {});
      if (!res.ok || !res.body) throw new UserError(`Download failed: HTTP ${res.status} ${res.statusText}`);
      await pipeline(Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream), createWriteStream(tmp));
      const got = await sha256File(tmp);
      if (got.toLowerCase() !== dl.sha256.toLowerCase()) {
        throw new UserError(`Checksum mismatch for ${entry.displayName}: expected ${dl.sha256}, got ${got}.`);
      }
      const exe = path.join(root, dl.executable);
      await fs.rename(tmp, exe);
      if (process.platform !== 'win32') await fs.chmod(exe, 0o755);
      return exe;
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
  }
}
