import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ResultCache } from '../core/cache.js';
import { PENDING_RE, type GhidraSessions } from '../core/native/ghidraSession.js';
import { errorMessage, type Logger } from '../core/types.js';
import { sha256File } from '../core/util/hash.js';
import type { PendingFileResolver } from './fsProvider.js';

const GHIDRA_HANDLER = 'native-ghidra';

/**
 * Native functions that were not decompiled ahead carry a "decompilator:pending"
 * marker. Opening such a file from the Decompilator view decompiles the function in
 * the program's Ghidra session (started from the saved analysis when needed), writes
 * the result into the cached output, and shows it. The user chose this file and
 * agreed to running Ghidra on it when it was first decompiled.
 */
export function nativePendingResolver(sessions: GhidraSessions, cache: ResultCache, logger: Logger): PendingFileResolver {
  const running = new Map<string, Promise<Uint8Array | undefined>>();
  return async (file) => {
    if (file.handlerId !== GHIDRA_HANDLER || !file.rel.endsWith('.c') || file.content.length > 64 * 1024) return undefined;
    const head = Buffer.from(file.content).toString('utf8');
    const m = PENDING_RE.exec(head);
    if (!m?.[1]) return undefined;
    if (!vscode.workspace.isTrusted) return undefined;
    let p = running.get(file.path);
    if (!p) {
      p = fill(file.sha256, file.path, m[1], head).finally(() => running.delete(file.path));
      running.set(file.path, p);
    }
    return p;
  };

  async function fill(sha256: string, filePath: string, address: string, original: string): Promise<Uint8Array | undefined> {
    const name = path.basename(filePath);
    try {
      return await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: `Decompilator: decompiling ${name}` },
        async () => {
          let session = await sessions.openSaved(sha256);
          if (!session) {
            // The saved analysis is gone: analyse the original file again, if it is still there unchanged.
            const source = (await cache.get(sha256, GHIDRA_HANDLER))?.record.source.path;
            if (source && (await sha256File(source).catch(() => '')) === sha256) session = await sessions.open(source);
          }
          if (!session) {
            return note(original, 'The analysed program is no longer kept and its file is gone or changed, so this function cannot be decompiled now. Run "Decompile Again" on the file.');
          }
          const r = await session.decompileFile(address, { timeoutSeconds: 60 });
          await writeAtomic(filePath, r.text);
          return Buffer.from(r.text, 'utf8');
        },
      );
    } catch (err) {
      logger.warn(`could not decompile ${name}: ${errorMessage(err)}`);
      return note(original, `Decompiling failed: ${errorMessage(err)}`);
    }
  }
}

function note(original: string, text: string): Uint8Array {
  return Buffer.from(`${original}/* ${text.replace(/\*\//g, '* /')} */\n`, 'utf8');
}

async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, text, 'utf8');
  await fs.rename(tmp, file);
}
