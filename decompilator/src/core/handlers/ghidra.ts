import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome, ToolInfo } from '../types.js';
import { runProcess, describeRunFailure } from '../process/run.js';
import { safeAsciiName } from '../archive/safePath.js';
import { extensionForFormat, stageInput } from './common.js';

/** Seconds Ghidra may spend on one function before the script moves on. */
export const FUNCTION_TIMEOUT_SECONDS = 60;
export const GHIDRA_SCRIPT = 'ghidra_decompile.py';

/**
 * Ghidra headless (user-installed). Imports the binary into a throw-away project,
 * runs auto-analysis, then `scripts/ghidra_decompile.py` writes every function's C
 * to one file. On Windows `analyzeHeadless.bat` is started through cmd.exe with
 * strict quoting (see process/cmd.ts); the input is staged under an ASCII name first.
 */
export class GhidraHandler implements Handler {
  readonly id = 'native-ghidra';
  readonly displayName = 'Ghidra (native code decompiler)';
  readonly formats = ['pe', 'elf', 'macho', 'macho-universal', 'mz'];
  readonly priority = 80;
  readonly externalTool = { id: 'ghidra', name: 'Ghidra' };

  async available(env: HandlerEnvironment): Promise<Availability> {
    const g = await env.toolbox.findGhidra();
    if (!g.found) return { available: false, reason: g.reason };
    const script = path.join(env.resourcesDir, 'scripts', GHIDRA_SCRIPT);
    try {
      await fs.access(script);
    } catch {
      return { available: false, reason: `The Ghidra script is missing from the extension (${script}).` };
    }
    return { available: true, tool: { name: 'Ghidra', version: g.version, path: g.path } };
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const { toolbox, logger, processTimeoutMs, resourcesDir } = ctx.env;
    const g = await toolbox.findGhidra();
    if (!g.found) return { ok: false, message: g.reason };
    const tool: ToolInfo = { name: 'Ghidra', version: g.version, path: g.path };

    const staged = await stageInput(ctx, extensionForFormat(ctx.format.id, ctx.input.name));
    const projectDir = path.join(ctx.tempDir, 'project');
    await fs.mkdir(projectDir, { recursive: true });
    const outName = `${safeAsciiName(ctx.input.name, 'binary')}.c`;
    const outFile = path.join(ctx.outDir, outName);
    const scriptDir = path.join(resourcesDir, 'scripts');
    // Leave room for the decompile step after analysis.
    const analysisSeconds = Math.max(60, Math.floor(processTimeoutMs / 2000));

    const args = [
      projectDir,
      'decompilator',
      '-import',
      staged,
      '-scriptPath',
      scriptDir,
      '-postScript',
      GHIDRA_SCRIPT,
      outFile,
      String(FUNCTION_TIMEOUT_SECONDS),
      '-deleteProject',
      '-analysisTimeoutPerFile',
      String(analysisSeconds),
    ];

    // Assigned from the output callback; the cast keeps TypeScript from narrowing it to undefined.
    let status = undefined as { total: number; failed: number } | undefined;
    const buffers = { out: '', err: '' };
    const onText = (which: 'out' | 'err') => (text: string): void => {
      buffers[which] += text;
      const lines = buffers[which].split(/\r?\n/);
      buffers[which] = lines.pop() ?? '';
      for (const line of lines) {
        const p = /#DECOMPILE-PROGRESS,(\d+),(\d+),(.*)$/.exec(line);
        if (p) {
          const idx = Number(p[1]);
          const total = Number(p[2]);
          ctx.progress.report({
            message: `Ghidra: function ${idx} of ${total}${p[3] ? ` (${p[3].slice(0, 60)})` : ''}`,
            increment: total > 0 ? 90 / total : 0,
          });
          continue;
        }
        const s = /#DECOMPILE-STATUS,ok,(\d+),(\d+)/.exec(line);
        if (s) {
          status = { total: Number(s[1]), failed: Number(s[2]) };
          continue;
        }
        if (/INFO\s+(ANALYZING|Analysis)|REPORT:/.test(line)) ctx.progress.report({ message: 'Ghidra: analysing…' });
        if (line.trim()) logger.trace(`ghidra: ${line}`);
      }
    };

    ctx.progress.report({ message: 'Ghidra: importing and analysing (this can take minutes)…' });
    const r = await runProcess(g.path, {
      args,
      cwd: ctx.tempDir,
      timeoutMs: processTimeoutMs,
      signal: ctx.signal,
      onStdout: onText('out'),
      onStderr: onText('err'),
      logger,
    });
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };

    const size = (await fs.stat(outFile).catch(() => undefined))?.size ?? 0;
    if (size === 0) {
      const hint = /Unable to locate|JDK|java\b.*not found/i.test(r.stdout + r.stderr)
        ? ' Ghidra needs a Java Development Kit (JDK 21 or newer); check its installation.'
        : '';
      return { ok: false, message: `${describeRunFailure(r, 'Ghidra', processTimeoutMs)}${hint}`, tool };
    }
    const warnings: string[] = [];
    if (!r.ok) {
      warnings.push(r.timedOut ? 'Ghidra ran out of time; the output is incomplete.' : `Ghidra exited with code ${r.exitCode ?? '?'}; the output may be incomplete.`);
    }
    if (!status) {
      warnings.push('The Ghidra script did not report completion; the output may be incomplete.');
    } else if (status.failed > 0) {
      warnings.push(`${status.failed} of ${status.total} functions failed or timed out (${FUNCTION_TIMEOUT_SECONDS} s each); they are listed at the end of the file.`);
    }
    return { ok: true, primary: outName, language: 'c', warnings, tool };
  }
}
