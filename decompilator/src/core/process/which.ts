import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** Find an executable on PATH (with PATHEXT on Windows). */
export async function which(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const isWin = platform === 'win32';
  const pathVar = (isWin ? (env['Path'] ?? env['PATH']) : env['PATH']) ?? '';
  const exts = isWin
    ? (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())
    : [''];
  const hasExt = isWin && exts.includes(path.extname(command).toLowerCase());
  for (const dir of pathVar.split(isWin ? ';' : ':')) {
    if (!dir) continue;
    const candidates = hasExt ? [command] : exts.map((e) => command + e);
    for (const name of candidates) {
      const full = path.join(dir.replace(/^"(.*)"$/, '$1'), name);
      try {
        const st = await fs.stat(full);
        if (!st.isFile()) continue;
        if (!isWin) await fs.access(full, fs.constants.X_OK);
        return full;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

export async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

export async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}
