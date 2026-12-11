import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { getLogger } from '../util/logger.js';

/**
 * Electron `.asar` archive extractor.
 *
 * Uses `@electron/asar` (MIT) — pure JavaScript, no spawn. Extracts to a temp
 * directory, then ingests the tree into memfs so the user sees a virtual folder.
 */
export class ElectronAsarHandler implements Handler {
  readonly id = 'electron-asar';
  readonly displayName = 'Extract Electron .asar';
  readonly formats = ['asar'];
  readonly priority = 100;

  async available(): Promise<boolean> {
    return true;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    ctx.output.createDirectory(ctx.anchor);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-asar-'));
    try {
      ctx.progress.report({ message: 'extracting asar…', increment: 5 });
      const asar = await import('@electron/asar');
      asar.extractAll(ctx.uri.fsPath, tmpDir);
      ctx.progress.report({ message: 'ingesting into virtual fs…', increment: 50 });
      await ctx.output.ingestDirectory(ctx.anchor, tmpDir);
      ctx.progress.report({ message: 'done', increment: 100 });
      logger.info('electron-asar: extracted ok');
      return { kind: 'tree' };
    } catch (err) {
      logger.error(`electron-asar failed: ${(err as Error).message}`);
      return { kind: 'failed', message: (err as Error).message };
    } finally {
      try {
        await fs.rm(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
