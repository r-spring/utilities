import type { Handler } from '../types.js';
import { CrxExtractHandler } from './crx.js';
import { ZipExtractHandler } from './zip.js';
import { AsarExtractHandler } from './asar.js';
import { WebcrackHandler, type WebcrackLoader } from './webcrack.js';
import { CfrHandler, JadxHandler, VineflowerHandler } from './java.js';
import { GhidraHandler } from './ghidra.js';

export interface DefaultHandlerOptions {
  /** How webcrack is loaded; tests pass a stub. */
  webcrackLoader?: WebcrackLoader | undefined;
}

/** The handler set. Adding a tool is one handler file and one line here. */
export function createDefaultHandlers(opts: DefaultHandlerOptions = {}): Handler[] {
  return [
    // In-process, no external programs.
    new CrxExtractHandler(),
    new ZipExtractHandler(),
    new AsarExtractHandler(),
    opts.webcrackLoader ? new WebcrackHandler(opts.webcrackLoader) : new WebcrackHandler(),
    // External tools the user installs.
    new JadxHandler(),
    new VineflowerHandler(),
    new CfrHandler(),
    new GhidraHandler(),
  ];
}
