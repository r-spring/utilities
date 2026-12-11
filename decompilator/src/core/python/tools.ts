import * as path from 'node:path';
import { isFile } from '../process/which.js';
import type { HandlerContext } from '../types.js';
import type { Lookup, Toolbox } from '../toolchain/toolbox.js';
import type { PycdcTools } from './pycdc.js';

/**
 * Where pycdc comes from: the toolbox's program lookup (setting, PATH, download)
 * when the toolbox has one, else the pinned download only.
 */
export async function lookupPycdc(toolbox: Toolbox): Promise<Lookup> {
  const withPrograms = toolbox as Toolbox & { lookupProgram?: (id: 'pycdc') => Promise<Lookup> };
  if (typeof withPrograms.lookupProgram === 'function') return withPrograms.lookupProgram('pycdc');
  const manager = toolbox.manager;
  const installed = manager ? await manager.installed('pycdc') : undefined;
  if (installed) {
    return {
      found: true,
      tool: { id: 'pycdc', name: 'pycdc', path: installed.entry, home: path.dirname(installed.entry), version: installed.version, source: 'downloaded', managed: true },
    };
  }
  const download = manager?.downloadInfo('pycdc');
  if (download) return { found: false, reason: 'pycdc is not installed. Decompilator can download it.', download };
  return {
    found: false,
    reason: manager
      ? `No build of pycdc exists for ${toolbox.platform}. Build it from https://github.com/zrax/pycdc.`
      : 'pycdc is not installed, and downloading tools is not available here.',
  };
}

/** pycdc found or downloaded, with pycdas from the same folder. Asks before a download. */
export async function ensurePycdc(ctx: HandlerContext): Promise<PycdcTools> {
  const lookup = await lookupPycdc(ctx.env.toolbox);
  const [tool] = await ctx.env.toolbox.ensure([lookup], { signal: ctx.signal, progress: ctx.progress, purpose: `decompile "${ctx.input.name}" with pycdc` });
  if (!tool) throw new Error('pycdc could not be set up.');
  const pycdas = path.join(path.dirname(tool.path), process.platform === 'win32' ? 'pycdas.exe' : 'pycdas');
  return { pycdc: tool.path, pycdas: (await isFile(pycdas)) ? pycdas : undefined, version: tool.version };
}
