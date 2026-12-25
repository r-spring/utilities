import type { Availability, Handler, HandlerContext, HandlerOutcome } from '../types.js';
import { openFileSource } from '../detect/source.js';
import { parseCrxHeader, type CrxInfo } from '../archive/crx.js';
import { extractZip } from '../archive/zipExtract.js';
import { finishArchive } from './zip.js';
import { budgetLimits } from './common.js';

/** Chrome / Edge extensions (CRX2 and CRX3): check the header, then unpack the ZIP inside. */
export class CrxExtractHandler implements Handler {
  readonly id = 'crx-extract';
  readonly displayName = 'Unpack browser extension (built in)';
  readonly formats = ['crx', 'crx-diff'];
  readonly priority = 100;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const src = await openFileSource(ctx.input.path);
    let info: CrxInfo;
    try {
      info = parseCrxHeader(await src.read(0, 16), src.size);
    } finally {
      await src.close();
    }
    ctx.env.logger.info(`CRX${info.version}: archive starts at byte ${info.zipOffset}`);
    const result = await extractZip(ctx.input.path, ctx.outDir, {
      limits: budgetLimits(ctx),
      signal: ctx.signal,
      onProgress: (done, total) => ctx.progress.report({ message: `unpacking ${done} of ${total} entries` }),
    });
    const outcome = await finishArchive(ctx, result, 'webextension');
    if (outcome.ok && outcome.primary === undefined) {
      return { ...outcome, warnings: [...(outcome.warnings ?? []), 'The extension has no manifest.json at the top level.'] };
    }
    return outcome;
  }
}
