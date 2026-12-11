import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome } from '../types.js';
import { describeRunFailure, lastMeaningfulLines, runProcess } from '../process/run.js';
import type { Lookup } from '../toolchain/toolbox.js';
import { availabilityOf, exists, stageInput, toolInfo } from './common.js';
import { outputName } from './unpackers.js';

/**
 * Programs packed with UPX: `upx -d` (GPL, run as its own process) restores the real
 * program, which the next layer decompiles. "Decompile" follows it straight away.
 */
export class UpxHandler implements Handler {
  readonly id = 'upx-unpack';
  readonly displayName = 'UPX (unpack packed programs)';
  readonly formats = ['upx-packed'];
  readonly priority = 100;
  readonly externalTool = { id: 'upx', name: 'UPX' };

  private lookups(env: HandlerEnvironment): Promise<Lookup[]> {
    return Promise.all([env.toolbox.lookupProgram('upx')]);
  }

  async available(env: HandlerEnvironment): Promise<Availability> {
    const lookups = await this.lookups(env);
    const l = lookups[0];
    return availabilityOf(lookups, l?.found ? toolInfo(l.tool, 'UPX') : { name: 'UPX', version: l && !l.found ? l.download?.version : undefined });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const [upx] = await ctx.env.toolbox.ensure(await this.lookups(ctx.env), {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `unpack "${ctx.input.name}" with UPX`,
    });
    if (!upx) return { ok: false, message: 'UPX could not be set up.' };
    const tool = toolInfo(upx, 'UPX');
    const staged = await stageInput(ctx, path.extname(ctx.input.name));
    const name = outputName(ctx.input.name, 'unpacked');
    const target = path.join(ctx.outDir, name);
    ctx.progress.report({ message: 'UPX: unpacking…' });
    const r = await runProcess(upx.path, {
      args: ['-d', '-q', '--no-color', '-o', target, staged],
      cwd: ctx.tempDir,
      timeoutMs: Math.min(ctx.env.processTimeoutMs, 10 * 60 * 1000),
      signal: ctx.signal,
      logger: ctx.env.logger,
    });
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };
    if (!r.ok || !(await exists(target))) {
      const text = `${r.stderr}\n${r.stdout}`;
      if (/NotPackedException|not packed by UPX/i.test(text)) {
        return { ok: false, message: 'UPX says the file is not packed by UPX after all (only its section names look like it). Decompile it with "Decompile With…" and a native decompiler.', tool };
      }
      if (/CantUnpackException|header corrupted|modified|tampered|l_info corrupted|p_info corrupted/i.test(text)) {
        return {
          ok: false,
          message: `UPX cannot unpack it: the packed data was changed after packing, a common trick to stop "upx -d". Ghidra still shows the unpacker stub; unpacking it needs a debugger.\n${lastMeaningfulLines(text, 3)}`,
          tool,
        };
      }
      return { ok: false, message: describeRunFailure(r, 'UPX', ctx.env.processTimeoutMs), tool };
    }
    return {
      ok: true,
      primary: undefined,
      tool,
      children: { files: [{ path: name, main: true, note: 'the program, unpacked' }] },
    };
  }
}
