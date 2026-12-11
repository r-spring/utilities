import * as fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import * as path from 'node:path';
import type { Availability, ChildHint, Handler, HandlerContext, HandlerOutcome } from '../types.js';
import { LimitError } from '../archive/limits.js';
import { formatBytes } from '../util/bytes.js';
import { unpackBudget } from './unpackers.js';
import { findElectronApp } from '../detect/electron.js';

/**
 * An Electron program picked next to its code: Windows and Linux keep it in
 * `resources/app.asar` beside the program, macOS in `Contents/Resources/app.asar`.
 * The archive (and its `app.asar.unpacked` folder) is copied into the result, and the
 * next layer unpacks it; an app shipped unpacked (`resources/app/`) is copied without
 * its node_modules.
 */
export class ElectronAppHandler implements Handler {
  readonly id = 'electron-app';
  readonly displayName = 'Electron app (finds app.asar)';
  readonly formats = ['electron-app'];
  readonly priority = 100;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const found = await findElectronApp(ctx.input.path);
    if (!found) return { ok: false, message: `No app.asar or app folder was found next to "${ctx.input.name}". Decompile the app.asar file in its resources folder instead.` };
    const budget = unpackBudget(ctx);
    const warnings: string[] = [];
    if (found.kind === 'asar') {
      ctx.progress.report({ message: 'copying app.asar…' });
      await fs.copyFile(found.path, path.join(ctx.outDir, 'app.asar'));
      const unpacked = `${found.path}.unpacked`;
      if ((await fs.stat(unpacked).catch(() => undefined))?.isDirectory()) {
        const copied = await copyTree(unpacked, path.join(ctx.outDir, 'app.asar.unpacked'), { budget, skipNodeModules: false, signal: ctx.signal });
        if (copied.skipped > 0) warnings.push(`${copied.skipped} item(s) in app.asar.unpacked were not copied (links or limits).`);
      }
      const children: ChildHint[] = [{ path: 'app.asar', main: true, note: "the app's code" }];
      return { ok: true, primary: undefined, warnings, children: { files: children } };
    }
    ctx.progress.report({ message: 'copying the app folder…' });
    const copied = await copyTree(found.path, path.join(ctx.outDir, 'app'), { budget, skipNodeModules: true, signal: ctx.signal });
    if (copied.files === 0) return { ok: false, message: 'The app folder next to the program is empty.' };
    if (copied.skippedModules) warnings.push('node_modules (third-party packages) was left out.');
    const main = await packageMain(path.join(ctx.outDir, 'app'));
    const files: ChildHint[] = main ? [{ path: `app/${main}`, main: true, note: "the app's entry script" }] : [];
    return { ok: true, primary: 'app/package.json', language: 'json', warnings, children: { files, scan: true } };
  }
}

async function packageMain(appDir: string): Promise<string | undefined> {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(appDir, 'package.json'), 'utf8')) as { main?: unknown };
    const main = typeof pkg.main === 'string' ? path.posix.normalize(pkg.main.replace(/\\/g, '/')).replace(/^\.\//, '') : 'index.js';
    if (main.startsWith('../') || path.posix.isAbsolute(main)) return undefined;
    for (const c of [main, `${main}.js`, `${main}/index.js`]) {
      if ((await fs.stat(path.join(appDir, ...c.split('/'))).catch(() => undefined))?.isFile()) return c;
    }
  } catch {
    // no usable package.json
  }
  return undefined;
}

/** Copy a folder without following links, within the run's limits. */
async function copyTree(
  from: string,
  to: string,
  opts: { budget: { bytes: number; files: number }; skipNodeModules: boolean; signal: AbortSignal },
): Promise<{ files: number; skipped: number; skippedModules: boolean }> {
  let files = 0;
  let bytes = 0;
  let skipped = 0;
  let skippedModules = false;
  const stack: string[] = [''];
  while (stack.length > 0) {
    if (opts.signal.aborted) throw new Error('Cancelled.');
    const rel = stack.pop() as string;
    await fs.mkdir(path.join(to, ...rel.split('/').filter(Boolean)), { recursive: true });
    let list: Dirent[];
    try {
      list = await fs.readdir(path.join(from, ...rel.split('/').filter(Boolean)), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of list) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isSymbolicLink()) {
        skipped++;
      } else if (d.isDirectory()) {
        if (opts.skipNodeModules && d.name === 'node_modules') skippedModules = true;
        else stack.push(r);
      } else if (d.isFile()) {
        const src = path.join(from, ...r.split('/'));
        const size = (await fs.stat(src)).size;
        if (bytes + size > opts.budget.bytes || files + 1 > opts.budget.files) {
          throw new LimitError(`The app is larger than ${formatBytes(opts.budget.bytes)} or ${opts.budget.files.toLocaleString('en-US')} files, the limit.`);
        }
        await fs.copyFile(src, path.join(to, ...r.split('/')));
        files++;
        bytes += size;
      }
    }
  }
  return { files, skipped, skippedModules };
}
