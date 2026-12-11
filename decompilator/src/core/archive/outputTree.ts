import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { resolveInside, sanitizeEntryPath } from './safePath.js';

export type Target = { ok: true; rel: string; abs: string } | { ok: false; reason: string };

/**
 * Hands out safe, unique paths under one output folder for archive entries.
 * Names that collide (also case-insensitively, as on Windows and macOS) get " (2)", " (3)"...
 */
export class OutputTree {
  private readonly usedFiles = new Set<string>();
  private readonly madeDirs = new Set<string>();
  private readonly createdDirs = new Set<string>();
  readonly warnings: string[] = [];
  renamed = 0;

  constructor(readonly root: string) {}

  async directory(name: string): Promise<Target> {
    const s = sanitizeEntryPath(name);
    if (!s.ok) return s;
    const abs = resolveInside(this.root, s.path);
    await this.mkdir(abs);
    return { ok: true, rel: s.path, abs };
  }

  async file(name: string): Promise<Target> {
    const s = sanitizeEntryPath(name);
    if (!s.ok) return s;
    if (s.changed) this.renamed++;
    let rel = s.path;
    if (this.usedFiles.has(rel.toLowerCase()) || this.madeDirs.has(rel.toLowerCase())) {
      rel = this.unique(rel);
    }
    this.usedFiles.add(rel.toLowerCase());
    const abs = resolveInside(this.root, rel);
    await this.mkdir(path.dirname(abs));
    return { ok: true, rel, abs };
  }

  private unique(rel: string): string {
    const slash = rel.lastIndexOf('/');
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
    const base = rel.slice(slash + 1);
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : '';
    for (let n = 2; ; n++) {
      const candidate = `${dir}${stem} (${n})${ext}`;
      if (!this.usedFiles.has(candidate.toLowerCase()) && !this.madeDirs.has(candidate.toLowerCase())) return candidate;
    }
  }

  private async mkdir(abs: string): Promise<void> {
    const rel = path.relative(this.root, abs).split(path.sep).join('/');
    // Exact spelling: on a case-sensitive disk "A" and "a" are different folders to create.
    if (rel === '' || this.createdDirs.has(rel)) return;
    await fs.mkdir(abs, { recursive: true });
    this.createdDirs.add(rel);
    // Remember every ancestor (case-insensitively) so files cannot later claim a folder's name.
    const parts = rel.toLowerCase().split('/');
    for (let i = 1; i <= parts.length; i++) this.madeDirs.add(parts.slice(0, i).join('/'));
  }
}
