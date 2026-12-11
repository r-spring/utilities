import * as path from 'node:path';
import { isFile } from '../process/which.js';
import type { HandlerContext } from '../types.js';
import type { Lookup, Toolbox } from '../toolchain/toolbox.js';
import type { PycdcTools } from './pycdc.js';

/** Where pycdc comes from: "decompilator.pycdc.path", PATH, an earlier download, or the pinned download. */
export function lookupPycdc(toolbox: Toolbox): Promise<Lookup> {
  return toolbox.lookupProgram('pycdc');
}

/** pycdc found or downloaded, with pycdas from the same folder. Asks before a download. */
export async function ensurePycdc(ctx: HandlerContext): Promise<PycdcTools> {
  const lookup = await lookupPycdc(ctx.env.toolbox);
  const [tool] = await ctx.env.toolbox.ensure([lookup], { signal: ctx.signal, progress: ctx.progress, purpose: `decompile "${ctx.input.name}" with pycdc` });
  if (!tool) throw new Error('pycdc could not be set up.');
  const pycdas = path.join(path.dirname(tool.path), process.platform === 'win32' ? 'pycdas.exe' : 'pycdas');
  return { pycdc: tool.path, pycdas: (await isFile(pycdas)) ? pycdas : undefined, version: tool.version };
}
