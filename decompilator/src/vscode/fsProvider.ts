import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Dirent, Stats } from 'node:fs';

export const SCHEME = 'decompilator';

const SHA_RE = /^[0-9a-f]{64}$/;
const HANDLER_RE = /^[a-z0-9][a-z0-9-]*$/;

/** `decompilator:/<sha256>/<handlerId>/<path inside the output>` */
export function outputUri(sha256: string, handlerId: string, rel = ''): vscode.Uri {
  const tail = rel ? `/${rel.split('/').filter(Boolean).join('/')}` : '';
  return vscode.Uri.from({ scheme: SCHEME, path: `/${sha256}/${handlerId}${tail}` });
}

/** The file on disk behind a `decompilator:` URI of a result file, to decompile it in turn. */
export function cachePathFor(cacheRoot: string, uri: vscode.Uri): string | undefined {
  const [sha, handler, ...rest] = uri.path.split('/').filter(Boolean);
  if (sha === undefined || handler === undefined || rest.length === 0) return undefined;
  if (!SHA_RE.test(sha) || !HANDLER_RE.test(handler)) return undefined;
  if (rest.some((seg) => seg === '.' || seg === '..' || seg.includes('\\'))) return undefined;
  return path.join(cacheRoot, sha, handler, 'output', ...rest);
}

/**
 * Fills in a file that is produced when it is first opened (a native function
 * decompiled on demand). Returns the new content, or undefined to serve the file as it is.
 */
export type PendingFileResolver = (file: {
  sha256: string;
  handlerId: string;
  /** Path inside the output folder, "/" separated. */
  rel: string;
  /** The file on disk. */
  path: string;
  content: Uint8Array;
}) => Promise<Uint8Array | undefined>;

/**
 * Read-only view of the result cache. Files open in normal editors (with syntax
 * colouring by extension) and survive a window reload, because the data is on disk.
 */
export class CacheFileSystemProvider implements vscode.FileSystemProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;

  constructor(
    private readonly cacheRoot: string,
    private readonly resolvePending?: PendingFileResolver | undefined,
  ) {}

  /** Tell open editors that results under this URI (or everything) went away. */
  notifyRemoved(uri: vscode.Uri = vscode.Uri.from({ scheme: SCHEME, path: '/' })): void {
    this.emitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
  }

  /** Tell open editors that these files have new content. */
  notifyChanged(uris: readonly vscode.Uri[]): void {
    if (uris.length > 0) this.emitter.fire(uris.map((uri) => ({ type: vscode.FileChangeType.Changed, uri })));
  }

  private async resolve(uri: vscode.Uri): Promise<string> {
    const parts = uri.path.split('/').filter(Boolean);
    const [sha, handler, ...rest] = parts;
    if (sha === undefined) return this.cacheRoot;
    if (!SHA_RE.test(sha)) throw vscode.FileSystemError.FileNotFound(uri);
    if (handler === undefined) return path.join(this.cacheRoot, sha);
    if (!HANDLER_RE.test(handler)) throw vscode.FileSystemError.FileNotFound(uri);
    for (const seg of rest) {
      if (seg === '.' || seg === '..' || seg.includes('\\')) throw vscode.FileSystemError.FileNotFound(uri);
    }
    const base = path.join(this.cacheRoot, sha, handler, 'output');
    const target = path.join(base, ...rest);
    // Never serve anything outside the output folder, even through links a tool created.
    let real: string;
    let realBase: string;
    try {
      [real, realBase] = await Promise.all([fs.realpath(target), fs.realpath(base)]);
    } catch {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    const rel = path.relative(realBase, real);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw vscode.FileSystemError.NoPermissions(uri);
    return real;
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const p = await this.resolve(uri);
    let st: Stats;
    try {
      st = await fs.stat(p);
    } catch {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return {
      type: st.isDirectory() ? vscode.FileType.Directory : vscode.FileType.File,
      ctime: st.ctimeMs,
      mtime: st.mtimeMs,
      size: st.size,
      permissions: vscode.FilePermission.Readonly,
    };
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const p = await this.resolve(uri);
    const depth = uri.path.split('/').filter(Boolean).length;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(p, { withFileTypes: true });
    } catch {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    const out: [string, vscode.FileType][] = [];
    for (const e of entries) {
      // At the top two levels, list only cache keys and handler folders.
      if (depth === 0 && !(e.isDirectory() && SHA_RE.test(e.name))) continue;
      if (depth === 1 && !(e.isDirectory() && HANDLER_RE.test(e.name))) continue;
      if (e.isDirectory()) out.push([e.name, vscode.FileType.Directory]);
      else if (e.isFile()) out.push([e.name, vscode.FileType.File]);
    }
    return out;
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const p = await this.resolve(uri);
    let content: Uint8Array;
    try {
      content = await fs.readFile(p);
    } catch {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    if (this.resolvePending) {
      const [sha256, handlerId, ...rest] = uri.path.split('/').filter(Boolean);
      if (sha256 && handlerId && rest.length > 0) {
        const filled = await this.resolvePending({ sha256, handlerId, rel: rest.join('/'), path: p, content });
        if (filled) return filled;
      }
    }
    return content;
  }

  writeFile(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  createDirectory(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  delete(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  rename(oldUri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(oldUri);
  }
}
