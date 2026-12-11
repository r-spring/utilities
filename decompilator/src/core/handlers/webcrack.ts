import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerOutcome } from '../types.js';
import { errorMessage } from '../types.js';
import { JS_FORMATS } from '../detect/javascript.js';
import { OutputTree } from '../archive/outputTree.js';

/**
 * JavaScript deobfuscation and bundle splitting with webcrack (MIT).
 *
 * webcrack is an optional dependency with a native module (isolated-vm). It is not
 * bundled into the extension and the packaged .vsix carries no node_modules, so in an
 * installed extension this handler reports itself unavailable. It works when the
 * extension runs from a source checkout where webcrack installed successfully.
 */

interface WebcrackModule {
  path?: string;
  id?: string | number;
  code?: string;
}

interface WebcrackResult {
  code: string;
  bundle?: { type?: string; modules?: Map<unknown, WebcrackModule> | undefined } | undefined;
}

export type WebcrackFn = (code: string) => Promise<WebcrackResult>;
export type WebcrackLoader = () => Promise<WebcrackFn>;

async function defaultLoader(): Promise<WebcrackFn> {
  // A variable specifier keeps TypeScript and the bundler from resolving it at build time.
  const specifier = 'webcrack';
  const mod = (await import(specifier)) as { webcrack?: unknown };
  if (typeof mod.webcrack !== 'function') throw new Error('the webcrack module has no webcrack() export');
  return mod.webcrack as WebcrackFn;
}

export class WebcrackHandler implements Handler {
  readonly id = 'js-webcrack';
  readonly displayName = 'webcrack (deobfuscate and unbundle JavaScript)';
  readonly formats = JS_FORMATS;
  readonly priority = 100;
  private loaded: Promise<WebcrackFn> | undefined;

  constructor(private readonly loader: WebcrackLoader = defaultLoader) {}

  private load(): Promise<WebcrackFn> {
    this.loaded ??= this.loader();
    return this.loaded;
  }

  async available(): Promise<Availability> {
    try {
      await this.load();
      return { available: true, tool: { name: 'webcrack' } };
    } catch (err) {
      return {
        available: false,
        reason: `webcrack is not installed. It is an optional dependency that the packaged extension does not include (it needs a native module); it works only when running from a source checkout. (${errorMessage(err)})`,
      };
    }
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const webcrack = await this.load();
    ctx.progress.report({ message: 'running webcrack…' });
    const source = await fs.readFile(ctx.input.path, 'utf8');
    const result = await webcrack(source);
    await fs.writeFile(path.join(ctx.outDir, 'deobfuscated.js'), result.code, 'utf8');
    const warnings: string[] = [];
    const modules = result.bundle?.modules;
    if (modules && typeof modules.values === 'function') {
      // Write modules ourselves, through the same path checks as archives.
      const tree = new OutputTree(path.join(ctx.outDir, 'modules'));
      for (const m of modules.values()) {
        if (typeof m.code !== 'string') continue;
        const name = typeof m.path === 'string' && m.path ? m.path : `${String(m.id ?? 'module')}.js`;
        const target = await tree.file(name);
        if (!target.ok) {
          warnings.push(`Skipped module "${name}": ${target.reason}.`);
          continue;
        }
        await fs.writeFile(target.abs, m.code, { encoding: 'utf8', flag: 'wx' });
      }
    }
    return { ok: true, primary: 'deobfuscated.js', language: 'javascript', warnings, tool: { name: 'webcrack' } };
  }
}
