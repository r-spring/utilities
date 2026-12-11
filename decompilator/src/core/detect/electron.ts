import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** Where an Electron program keeps its code, if it is one. */
export async function findElectronApp(programPath: string): Promise<{ kind: 'asar' | 'folder'; path: string; rel: string } | undefined> {
  const dir = path.dirname(programPath);
  const candidates: { rel: string; kind: 'asar' | 'folder' }[] = [
    { rel: 'resources/app.asar', kind: 'asar' },
    { rel: '../Resources/app.asar', kind: 'asar' },
    { rel: 'resources/app', kind: 'folder' },
    { rel: '../Resources/app', kind: 'folder' },
  ];
  for (const c of candidates) {
    const p = path.join(dir, ...c.rel.split('/'));
    const st = await fs.stat(p).catch(() => undefined);
    if (c.kind === 'asar' && st?.isFile()) return { kind: 'asar', path: p, rel: c.rel };
    if (c.kind === 'folder' && st?.isDirectory() && (await fs.stat(path.join(p, 'package.json')).catch(() => undefined))?.isFile()) {
      return { kind: 'folder', path: p, rel: c.rel };
    }
  }
  return undefined;
}
