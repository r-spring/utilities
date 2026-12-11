import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { getLogger } from '../util/logger.js';

/**
 * In-process JavaScript deobfuscator / bundle splitter using webcrack (MIT).
 *
 * webcrack is a Node library — we `import()` it dynamically so the extension
 * activates without paying its TypeScript-AST cost up front. Handles:
 *   - obfuscator.io output
 *   - webpack / browserify bundle splitting
 *   - generic minified JS unmangle (variable / string array)
 *
 * Output is a folder of `.js` files under the memfs anchor; entry point is
 * `index.js` or `deobfuscated.js`.
 */
export class JsWebcrackHandler implements Handler {
  readonly id = 'js-webcrack';
  readonly displayName = 'Deobfuscate / unbundle JavaScript';
  readonly formats = ['javascript-bundle', 'javascript-obfuscated', 'javascript'];
  readonly priority = 100;

  async available(): Promise<boolean> {
    return await loadWebcrack() !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-wc-'));
    try {
      ctx.progress.report({ message: 'reading source…', increment: 5 });
      const src = await fs.readFile(ctx.uri.fsPath, 'utf8');
      ctx.progress.report({ message: 'running webcrack…', increment: 10 });
      const webcrackFn = await loadWebcrack();
      if (!webcrackFn) {
        // Verified 2026-05-17 via `npm view webcrack@2.16.0`: `isolated-vm` is a
        // REQUIRED dependency of webcrack 2.16.x (not optional). When users
        // install with `--omit=optional` the whole webcrack tree is skipped,
        // including its required isolated-vm — which is fine, the handler just
        // becomes unavailable and surfaces this message.
        return {
          kind: 'failed',
          message:
            'webcrack is not installed. webcrack depends on `isolated-vm` which needs a C++ toolchain (Visual Studio Build Tools on Windows; XCode CLT on macOS; gcc on Linux). To enable, install the toolchain and re-run `npm install` without `--omit=optional`.',
        };
      }
      const result = await webcrackFn(src);
      ctx.progress.report({ message: 'writing output…', increment: 60 });
      await result.save(tmpDir);
      ctx.output.createDirectory(ctx.anchor);
      await ctx.output.ingestDirectory(ctx.anchor, tmpDir);
      ctx.progress.report({ message: 'done', increment: 100 });
      logger.info('js-webcrack: completed');

      // pick the most likely entry point to open
      const candidates = ['deobfuscated.js', 'index.js', 'output.js'];
      for (const name of candidates) {
        const candidate = vscode.Uri.from({
          scheme: ctx.anchor.scheme,
          path: path.posix.join(ctx.anchor.path, name),
        });
        try {
          await ctx.output.stat(candidate);
          return { kind: 'tree', primaryUri: candidate, language: 'javascript' };
        } catch {
          // try next
        }
      }
      return { kind: 'tree' };
    } catch (err) {
      logger.error(`js-webcrack failed: ${(err as Error).message}`);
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

/**
 * Dynamic loader for the optional `webcrack` package. Returns undefined when
 * the package is not installed (e.g. install ran with `--omit=optional`).
 */
async function loadWebcrack(): Promise<((src: string) => Promise<{ save(dir: string): Promise<void> }>) | undefined> {
  try {
    // @ts-expect-error optional peer — types only available when webcrack is installed
    const mod = await import('webcrack');
    return mod.webcrack as (src: string) => Promise<{ save(dir: string): Promise<void> }>;
  } catch {
    return undefined;
  }
}
