import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerOutcome } from '../types.js';
import { extractAsar } from '../archive/asar.js';
import { budgetLimits, languageFor } from './common.js';

/** Electron app archives, unpacked in-process with the same limits as ZIP. */
export class AsarExtractHandler implements Handler {
  readonly id = 'asar-extract';
  readonly displayName = 'Unpack Electron app (built in)';
  readonly formats = ['asar'];
  readonly priority = 100;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    ctx.progress.report({ message: 'unpacking asar…' });
    const result = await extractAsar(ctx.input.path, ctx.outDir, {
      limits: budgetLimits(ctx),
      signal: ctx.signal,
      onProgress: (done, total) => ctx.progress.report({ message: `unpacking ${done} of ${total} files` }),
    });
    if (result.files === 0) return { ok: false, message: 'Nothing could be unpacked from the asar archive.' };
    const primary = await mainScript(ctx.outDir, result.written);
    const entry = primary && /\.(c|m)?js$/i.test(primary) ? [{ path: primary, main: true, note: "the app's entry script" }] : [];
    return { ok: true, primary, language: primary ? languageFor(primary) : undefined, warnings: result.warnings, children: { files: entry, scan: true } };
  }
}

/** The app's entry script from package.json "main", else package.json itself. */
async function mainScript(outDir: string, written: readonly string[]): Promise<string | undefined> {
  if (!written.includes('package.json')) return undefined;
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(outDir, 'package.json'), 'utf8')) as { main?: unknown };
    if (typeof pkg.main === 'string') {
      const main = path.posix.normalize(pkg.main.replace(/\\/g, '/')).replace(/^\.\//, '');
      for (const candidate of [main, `${main}.js`, `${main}/index.js`]) {
        if (written.includes(candidate)) return candidate;
      }
    }
  } catch {
    // fall through
  }
  return 'package.json';
}
