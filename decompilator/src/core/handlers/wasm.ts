import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome } from '../types.js';
import { runProcess, describeRunFailure, type RunResult } from '../process/run.js';
import { safeAsciiName } from '../archive/safePath.js';
import { availabilityOf, lineSplitter, stageInput, toolInfo } from './common.js';

/**
 * WebAssembly with WABT: `wasm-decompile` gives readable, C-like pseudo-code (the
 * main file) and `wasm2wat` the exact text format as a second file.
 */
export class WasmWabtHandler implements Handler {
  readonly id = 'wasm-wabt';
  readonly displayName = 'WABT (WebAssembly decompiler)';
  readonly formats = ['wasm'];
  readonly priority = 100;
  readonly externalTool = { id: 'wabt', name: 'WABT' };

  async available(env: HandlerEnvironment): Promise<Availability> {
    const wabt = await env.toolbox.lookupWabt();
    return availabilityOf([wabt], wabt.found ? toolInfo(wabt.tool, 'WABT') : { name: 'WABT', version: wabt.download?.version });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    if (ctx.format.details['component'] === true) {
      return {
        ok: false,
        message: 'This is a WebAssembly component (component model). WABT reads core modules only; components are not supported yet.',
      };
    }
    const [wabt] = await ctx.env.toolbox.ensure([await ctx.env.toolbox.lookupWabt()], {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `decompile "${ctx.input.name}" with WABT`,
    });
    if (!wabt) return { ok: false, message: 'WABT could not be set up.' };
    const tool = toolInfo(wabt, 'WABT');
    const staged = await stageInput(ctx, '.wasm');
    const base = safeAsciiName(path.basename(ctx.input.name, path.extname(ctx.input.name)), 'module');
    const dcmp = `${base}.dcmp`;
    const wat = `${base}.wat`;
    const wasm2wat = path.join(path.dirname(wabt.path), process.platform === 'win32' ? 'wasm2wat.exe' : 'wasm2wat');

    const run = (exe: string, args: string[]): Promise<RunResult> =>
      runProcess(exe, {
        args,
        cwd: ctx.tempDir,
        timeoutMs: ctx.env.processTimeoutMs,
        signal: ctx.signal,
        onStderr: lineSplitter((line) => {
          if (line.trim()) ctx.env.logger.trace(`wabt: ${line}`);
        }),
        logger: ctx.env.logger,
      });

    ctx.progress.report({ message: 'wasm-decompile…' });
    // --enable-all: accept every proposal WABT knows (SIMD, threads, GC...), as browsers do.
    const d = await run(wabt.path, ['--enable-all', staged, '-o', path.join(ctx.outDir, dcmp)]);
    if (d.cancelled) return { ok: false, message: 'Cancelled.', tool };
    ctx.progress.report({ message: 'wasm2wat…' });
    const w = await run(wasm2wat, ['--enable-all', staged, '-o', path.join(ctx.outDir, wat)]);
    if (w.cancelled) return { ok: false, message: 'Cancelled.', tool };

    const hasDcmp = d.ok && (await nonEmpty(path.join(ctx.outDir, dcmp)));
    const hasWat = w.ok && (await nonEmpty(path.join(ctx.outDir, wat)));
    if (!hasDcmp && !hasWat) {
      return { ok: false, message: describeRunFailure(d, 'wasm-decompile', ctx.env.processTimeoutMs), tool };
    }
    const warnings: string[] = [];
    if (!hasDcmp) warnings.push(`wasm-decompile failed, so only the text format is shown. ${describeRunFailure(d, 'wasm-decompile').split('\n').slice(0, 3).join(' ')}`);
    if (!hasWat) warnings.push(`wasm2wat failed, so the exact text format is missing. ${describeRunFailure(w, 'wasm2wat').split('\n').slice(0, 3).join(' ')}`);
    // wasm-decompile's output is C-like; C highlighting reads well.
    return hasDcmp ? { ok: true, primary: dcmp, language: 'c', warnings, tool } : { ok: true, primary: wat, warnings, tool };
  }
}

async function nonEmpty(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).size > 0;
  } catch {
    return false;
  }
}
