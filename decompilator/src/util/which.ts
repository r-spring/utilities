import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/**
 * Cross-platform `which` (no dependency on the npm `which` package).
 * Returns the absolute path to an executable on $PATH or undefined.
 */
export async function which(command: string): Promise<string | undefined> {
  const PATH = process.env['PATH'] ?? '';
  const PATHEXT =
    process.platform === 'win32'
      ? (process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').map((s) => s.toLowerCase())
      : [''];

  const sep = process.platform === 'win32' ? ';' : ':';
  for (const dir of PATH.split(sep)) {
    if (!dir) continue;
    for (const ext of PATHEXT) {
      const candidate = path.join(dir, command + ext);
      try {
        const stat = await fs.stat(candidate);
        if (stat.isFile()) return candidate;
      } catch {
        // skip
      }
    }
  }
  return undefined;
}
