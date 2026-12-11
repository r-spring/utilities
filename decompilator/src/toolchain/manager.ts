import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { which } from '../util/which.js';
import { sha256 } from '../util/hash.js';
import { getLogger } from '../util/logger.js';
import { MANIFEST } from './manifest.js';
import type { Platform, ToolDownload, ToolManifestEntry } from './types.js';

const PLATFORM_KEY: Platform =
  process.platform === 'win32'
    ? 'win32-x64'
    : process.platform === 'darwin'
      ? process.arch === 'arm64'
        ? 'darwin-arm64'
        : 'darwin-x64'
      : process.arch === 'arm64'
        ? 'linux-arm64'
        : 'linux-x64';

export class ToolchainManager {
  constructor(private readonly extensionContext: vscode.ExtensionContext) {}

  cacheRoot(): string {
    const setting = vscode.workspace
      .getConfiguration('decompilator')
      .get<string>('toolchain.cacheDir', '');
    if (setting && setting.length > 0) return setting;
    return path.join(this.extensionContext.globalStorageUri.fsPath, 'toolchain');
  }

  /**
   * Resolve a tool by id. Order of resolution:
   *  1) explicit setting `decompilator.<settingsKey>.path` (if provided)
   *  2) executable on $PATH (via `which`)
   *  3) cached download under `cacheRoot()/<id>/...` (if previously installed)
   *  4) auto-download per manifest (gated by `toolchain.autoDownload`)
   *
   * Returns the absolute path to the executable, or undefined if unresolved
   * and auto-download is disabled.
   */
  async resolve(
    id: string,
    options: { settingsKey?: string; pathHint?: string } = {},
  ): Promise<string | undefined> {
    const logger = getLogger();
    if (options.settingsKey) {
      const fromSetting = vscode.workspace
        .getConfiguration('decompilator')
        .get<string>(options.settingsKey, '');
      if (fromSetting && (await exists(fromSetting))) return fromSetting;
    }
    if (options.pathHint && (await exists(options.pathHint))) return options.pathHint;

    const onPath = await which(id);
    if (onPath) return onPath;

    const cached = await this.cachedExecutable(id);
    if (cached) return cached;

    const autoDownload = vscode.workspace
      .getConfiguration('decompilator')
      .get<boolean>('toolchain.autoDownload', true);
    if (!autoDownload) {
      logger.warn(`tool ${id} not resolved and auto-download is disabled`);
      return undefined;
    }

    return await this.download(id);
  }

  private async cachedExecutable(id: string): Promise<string | undefined> {
    const entry: ToolManifestEntry | undefined = MANIFEST[id];
    if (!entry) return undefined;
    const dl: ToolDownload | undefined = entry.downloads[PLATFORM_KEY];
    if (!dl) return undefined;
    const exe = path.join(this.cacheRoot(), id, dl.executable);
    return (await exists(exe)) ? exe : undefined;
  }

  /** Download + verify + extract a tool from the manifest. */
  async download(id: string): Promise<string | undefined> {
    const logger = getLogger();
    const entry = MANIFEST[id];
    if (!entry) {
      logger.warn(`no manifest entry for tool: ${id}`);
      return undefined;
    }
    const dl = entry.downloads[PLATFORM_KEY];
    if (!dl) {
      logger.warn(`no download for ${id} on ${PLATFORM_KEY}`);
      return undefined;
    }

    const root = path.join(this.cacheRoot(), id);
    await fs.mkdir(root, { recursive: true });
    const tmpName = path.join(root, `download-${Date.now()}`);
    logger.info(`downloading ${id} from ${dl.url}`);
    try {
      const res = await fetch(dl.url);
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      await pipeline(Readable.fromWeb(res.body as any), createWriteStream(tmpName));
    } catch (err) {
      logger.error(`download failed for ${id}: ${(err as Error).message}`);
      return undefined;
    }

    const verify = vscode.workspace
      .getConfiguration('decompilator')
      .get<boolean>('toolchain.verifyChecksums', true);
    if (verify) {
      const got = await sha256(tmpName);
      if (got.toLowerCase() !== dl.sha256.toLowerCase()) {
        logger.error(`checksum mismatch for ${id}: expected ${dl.sha256}, got ${got}`);
        await fs.rm(tmpName, { force: true });
        return undefined;
      }
    }

    // Extraction is deferred — Phase 1 of toolchain implements per-archive-kind
    // extractors. Tools shipped as raw single-file binaries (`archive: "none"`)
    // can be used directly.
    if (dl.archive === 'none') {
      const exe = path.join(root, dl.executable);
      await fs.rename(tmpName, exe);
      if (process.platform !== 'win32') {
        await fs.chmod(exe, 0o755);
      }
      return exe;
    }

    logger.warn(`extraction for archive type ${dl.archive} is not yet implemented in scaffold`);
    return undefined;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
