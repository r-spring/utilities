import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, ChildHint, Handler, HandlerContext, HandlerOutcome } from '../types.js';
import { UserError } from '../types.js';
import { unpackDotnet } from '../mobile/assemblies.js';
import { rankAssemblies } from '../mobile/frameworks.js';
import { parseBinaryPlist, plistToXml } from '../mobile/plist.js';
import { formatBytes } from '../util/bytes.js';
import { exists } from './common.js';
import { hint } from './mobileApp.js';

/**
 * Single files from mobile packages: .NET for Android assembly stores and packed
 * assemblies (to plain .dll files for ILSpy), and Apple binary property lists (to XML).
 */

export class XamarinAssemblyHandler implements Handler {
  readonly id = 'mobile-xamarin';
  readonly displayName = '.NET for Android assemblies (stores, XALZ; built in)';
  readonly formats = ['xamarin-assembly-store', 'xamarin-assembly'];
  readonly priority = 60;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    ctx.progress.report({ message: 'unpacking the assemblies…' });
    // A version 1 store is named by assemblies.manifest next to it.
    const manifest = path.join(path.dirname(ctx.input.path), 'assemblies.manifest');
    const manifestText = (await exists(manifest)) ? await fs.readFile(manifest, 'utf8') : undefined;
    const rep = await unpackDotnet([{ path: ctx.input.path, name: ctx.input.name }], ctx.outDir, { manifestText, signal: ctx.signal });
    if (rep.assemblies.length === 0) {
      return { ok: false, message: rep.warnings[0] ?? 'No assembly could be unpacked.' };
    }
    const own = rankAssemblies(
      rep.assemblies.map((a) => a.rel),
      false,
    );
    const single = rep.assemblies.length === 1 ? rep.assemblies[0] : undefined;
    const files: ChildHint[] = single
      ? [{ path: single.rel, main: true, note: 'the unpacked assembly' }]
      : own.map((rel, i) => hint(rel, i < 6, "the app's .NET code"));
    const md = [
      `# ${ctx.input.name}`,
      '',
      ctx.format.label,
      '',
      ...rep.stores.map((s) => `- ${s}`),
      `- ${rep.assemblies.length} assemblies unpacked to managed/`,
      rep.ignored > 0 ? `- ${rep.ignored} entries are marked as not present and were left out` : '',
      '',
      '| Assembly | Size | Packed as |',
      '|---|---|---|',
      ...rep.assemblies.map((a) => `| ${a.rel} | ${formatBytes(a.size)} | ${a.compression === 'none' ? 'plain' : a.compression === 'lz4' ? 'LZ4 (XALZ)' : 'Zstandard (XAZS)'}${a.debug ? ', with debug symbols' : ''} |`),
      '',
      files.length > 0 ? `"Decompile" goes on with: ${files.filter((f) => f.main).map((f) => f.path).join(', ')}.` : 'Every assembly here belongs to .NET or the platform; open one to decompile it.',
      '',
      ...(rep.warnings.length > 0 ? ['## Warnings', '', ...rep.warnings.map((w) => `- ${w}`), ''] : []),
    ].filter((l, i, all) => l !== '' || all[i - 1] !== '');
    await fs.writeFile(path.join(ctx.outDir, 'index.md'), md.join('\n'), 'utf8');
    return { ok: true, primary: single ? single.rel : 'index.md', language: single ? undefined : 'markdown', warnings: rep.warnings, children: { files } };
  }
}

export class BinaryPlistHandler implements Handler {
  readonly id = 'binary-plist';
  readonly displayName = 'Apple property list to XML (built in)';
  readonly formats = ['binary-plist'];
  readonly priority = 60;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    if (ctx.input.size > 64 * 1024 * 1024) throw new UserError(`The property list is ${formatBytes(ctx.input.size)}; Decompilator converts lists up to 64 MB.`);
    const xml = plistToXml(parseBinaryPlist(await fs.readFile(ctx.input.path)));
    const base = ctx.input.name.replace(/\.(plist|bplist)$/i, '') || 'plist';
    const name = `${base.replace(/[^\w .-]+/g, '_')}.plist.xml`;
    await fs.writeFile(path.join(ctx.outDir, name), xml, 'utf8');
    return { ok: true, primary: name, language: 'xml' };
  }
}
