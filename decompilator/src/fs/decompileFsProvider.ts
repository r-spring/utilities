import * as vscode from 'vscode';
import * as path from 'node:path';

export const SCHEME = 'decompilator';

class Entry {
  ctime = Date.now();
  mtime = Date.now();
  size = 0;
  constructor(
    public name: string,
    public type: vscode.FileType,
  ) {}
}

class File extends Entry {
  data: Uint8Array = new Uint8Array();
  constructor(name: string) {
    super(name, vscode.FileType.File);
  }
}

class Directory extends Entry {
  entries = new Map<string, File | Directory>();
  constructor(name: string) {
    super(name, vscode.FileType.Directory);
  }
}

/**
 * In-memory filesystem hosting decompiled output under `decompilator:/`.
 * Sessions group output by run; the top level is one folder per source file.
 */
export class DecompilerFsProvider implements vscode.FileSystemProvider {
  private root = new Directory('');
  private emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  private buffered: vscode.FileChangeEvent[] = [];
  private flushHandle: NodeJS.Timeout | undefined;

  readonly onDidChangeFile: vscode.Event<vscode.FileChangeEvent[]> = this.emitter.event;

  // ----- vscode.FileSystemProvider -----

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    return this.lookup(uri, false);
  }

  readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
    const dir = this.lookupAsDirectory(uri);
    return [...dir.entries].map(([name, child]) => [name, child.type]);
  }

  readFile(uri: vscode.Uri): Uint8Array {
    return this.lookupAsFile(uri).data;
  }

  writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): void {
    const basename = path.posix.basename(uri.path);
    const parent = this.lookupParent(uri);
    let entry = parent.entries.get(basename);
    if (entry instanceof Directory) throw vscode.FileSystemError.FileIsADirectory(uri);
    if (!entry && !options.create) throw vscode.FileSystemError.FileNotFound(uri);
    if (entry && options.create && !options.overwrite) {
      throw vscode.FileSystemError.FileExists(uri);
    }
    if (!entry) {
      entry = new File(basename);
      parent.entries.set(basename, entry);
      this.fire({ type: vscode.FileChangeType.Created, uri });
    }
    const f = entry as File;
    f.mtime = Date.now();
    f.size = content.byteLength;
    f.data = content;
    this.fire({ type: vscode.FileChangeType.Changed, uri });
  }

  createDirectory(uri: vscode.Uri): void {
    const basename = path.posix.basename(uri.path);
    const dirname = uri.with({ path: path.posix.dirname(uri.path) });
    const parent = this.lookupAsDirectory(dirname);
    if (parent.entries.has(basename)) return;
    parent.entries.set(basename, new Directory(basename));
    parent.mtime = Date.now();
    this.fire(
      { type: vscode.FileChangeType.Changed, uri: dirname },
      { type: vscode.FileChangeType.Created, uri },
    );
  }

  delete(uri: vscode.Uri): void {
    const dirname = uri.with({ path: path.posix.dirname(uri.path) });
    const basename = path.posix.basename(uri.path);
    const parent = this.lookupAsDirectory(dirname);
    if (!parent.entries.has(basename)) throw vscode.FileSystemError.FileNotFound(uri);
    parent.entries.delete(basename);
    parent.mtime = Date.now();
    this.fire(
      { type: vscode.FileChangeType.Changed, uri: dirname },
      { type: vscode.FileChangeType.Deleted, uri },
    );
  }

  rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): void {
    if (!options.overwrite && this.tryLookup(newUri)) {
      throw vscode.FileSystemError.FileExists(newUri);
    }
    const entry = this.lookup(oldUri, false) as File | Directory;
    const oldParent = this.lookupParent(oldUri);
    const newParent = this.lookupParent(newUri);
    const newName = path.posix.basename(newUri.path);
    oldParent.entries.delete(entry.name);
    entry.name = newName;
    newParent.entries.set(newName, entry);
    this.fire(
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri },
    );
  }

  // ----- helpers used by handlers -----

  /** Materialize a real-fs directory tree into memfs under the given anchor path. */
  async ingestDirectory(anchorUri: vscode.Uri, srcDir: string): Promise<void> {
    const fs = await import('node:fs/promises');
    this.createDirectory(anchorUri);
    const walk = async (rel: string): Promise<void> => {
      const absolute = path.join(srcDir, rel);
      const entries = await fs.readdir(absolute, { withFileTypes: true });
      for (const e of entries) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        const childUri = vscode.Uri.from({
          scheme: anchorUri.scheme,
          path: path.posix.join(anchorUri.path, childRel.split(path.sep).join('/')),
        });
        if (e.isDirectory()) {
          this.createDirectory(childUri);
          await walk(childRel);
        } else if (e.isFile()) {
          const data = await fs.readFile(path.join(srcDir, childRel));
          this.writeFile(childUri, data, { create: true, overwrite: true });
        }
      }
    };
    await walk('');
  }

  // ----- internals -----

  private fire(...events: vscode.FileChangeEvent[]): void {
    this.buffered.push(...events);
    if (this.flushHandle) clearTimeout(this.flushHandle);
    this.flushHandle = setTimeout(() => {
      this.emitter.fire(this.buffered);
      this.buffered = [];
    }, 5);
  }

  private lookup(uri: vscode.Uri, silent: false): File | Directory;
  private lookup(uri: vscode.Uri, silent: true): File | Directory | undefined;
  private lookup(uri: vscode.Uri, silent: boolean): File | Directory | undefined {
    const parts = uri.path.split('/').filter(Boolean);
    let entry: File | Directory = this.root;
    for (const part of parts) {
      if (!(entry instanceof Directory)) {
        if (silent) return undefined;
        throw vscode.FileSystemError.FileNotFound(uri);
      }
      const child = entry.entries.get(part);
      if (!child) {
        if (silent) return undefined;
        throw vscode.FileSystemError.FileNotFound(uri);
      }
      entry = child;
    }
    return entry;
  }

  private tryLookup(uri: vscode.Uri): File | Directory | undefined {
    return this.lookup(uri, true);
  }

  private lookupAsDirectory(uri: vscode.Uri): Directory {
    const e = this.lookup(uri, false);
    if (e instanceof Directory) return e;
    throw vscode.FileSystemError.FileNotADirectory(uri);
  }

  private lookupAsFile(uri: vscode.Uri): File {
    const e = this.lookup(uri, false);
    if (e instanceof File) return e;
    throw vscode.FileSystemError.FileIsADirectory(uri);
  }

  private lookupParent(uri: vscode.Uri): Directory {
    const dirname = uri.with({ path: path.posix.dirname(uri.path) });
    return this.lookupAsDirectory(dirname);
  }
}
