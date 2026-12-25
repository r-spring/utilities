import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome } from '../types.js';
import { describeRunFailure } from '../process/run.js';
import { BYTECODE_TOOLS, lookupManagedTool } from '../toolchain/bytecodeTools.js';
import { availabilityOf, stageInput, toolInfo } from './common.js';
import { nonEmptyFile, outputBase, runTool, tailText, writeOutput } from './bytecodeCommon.js';
import { DotnetIlspyHandler } from './dotnet.js';

/**
 * Obfuscated .NET assemblies: de4dot (GPL-3, a separate program) cleans the assembly,
 * then ILSpy decompiles the cleaned copy. de4dot runs with static string decryption
 * only, so nothing from the analysed file is ever run. When it fails, the dispatcher
 * goes on to ILSpy on the original.
 */

/** de4dot rarely needs more than a minute; a protector can make it loop. */
const DE4DOT_TIMEOUT_MS = 10 * 60 * 1000;

const ilspy = new DotnetIlspyHandler();

export class DotnetDe4dotHandler implements Handler {
  readonly id = 'dotnet-de4dot';
  readonly displayName = 'de4dot, then ILSpy (obfuscated .NET)';
  readonly formats = ['dotnet-obfuscated'];
  readonly priority = 100;
  readonly externalTool = { id: 'de4dot', name: 'de4dot and ILSpy (ilspycmd)' };

  async available(env: HandlerEnvironment): Promise<Availability> {
    const l = await lookupManagedTool(env.toolbox, BYTECODE_TOOLS.de4dot);
    const own = availabilityOf([l], l.found ? toolInfo(l.tool, 'de4dot') : { name: 'de4dot', version: l.download?.version });
    if (!own.available) return own;
    const next = await ilspy.available(env);
    if (!next.available) return { available: false, reason: `ILSpy decompiles what de4dot cleans, and it is not available: ${next.reason}` };
    const downloads = [...(own.downloads ?? []), ...(next.downloads ?? [])];
    return downloads.length > 0 ? { available: true, tool: own.tool, downloads } : { available: true, tool: own.tool };
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const [exe] = await ctx.env.toolbox.ensure([await lookupManagedTool(ctx.env.toolbox, BYTECODE_TOOLS.de4dot)], {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `clean "${ctx.input.name}" with de4dot`,
    });
    if (!exe) return { ok: false, message: 'de4dot could not be set up.' };
    const tool = toolInfo(exe, 'de4dot');
    const ext = path.extname(ctx.input.name).toLowerCase() === '.exe' ? '.exe' : '.dll';
    const staged = await stageInput(ctx, ext);
    const workDir = path.join(ctx.tempDir, 'de4dot');
    await fs.mkdir(workDir, { recursive: true });
    const cleaned = path.join(workDir, `input-cleaned${ext}`);

    ctx.progress.report({ message: 'de4dot: cleaning the assembly…' });
    const r = await runTool(ctx, exe.path, ['-f', staged, '-o', cleaned, '--strtyp', 'static'], {
      name: 'de4dot',
      timeoutMs: DE4DOT_TIMEOUT_MS,
      // Without PROMPT, de4dot thinks it was double-clicked and waits for a key at the end.
      env: { ...process.env, PROMPT: '$P$G' },
      cwd: workDir,
    });
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };
    if (!(await nonEmptyFile(cleaned))) {
      const detail = tailText(r);
      return { ok: false, message: `de4dot wrote no cleaned assembly (${describeRunFailure(r, 'de4dot', DE4DOT_TIMEOUT_MS).split('\n')[0] ?? ''}${detail ? `: ${detail}` : ''}).`, tool };
    }
    const detected = /^Detected (.+?)\s+\(/m.exec(r.stdout)?.[1]?.trim();

    const assembly = ctx.report.matches.find((m) => m.id === 'dotnet-assembly') ?? ctx.format;
    const result = await ilspy.run({ ...ctx, input: { ...ctx.input, path: cleaned }, format: assembly });
    if (!result.ok) return { ok: false, message: `ILSpy could not decompile the assembly de4dot cleaned: ${result.message}`, tool };

    // The cleaned assembly and de4dot's own report go next to the C#.
    const base = outputBase(ctx, 'assembly');
    await writeOutput(ctx, `de4dot/${base}-cleaned${ext}`, await fs.readFile(cleaned));
    await writeOutput(ctx, 'de4dot/de4dot.log.txt', `${r.stdout}\n${r.stderr}`.trim() + '\n');
    const name = typeof ctx.format.details['obfuscator'] === 'string' && ctx.format.details['obfuscator'] !== 'unknown' ? ctx.format.details['obfuscator'] : undefined;
    const warnings = [
      `Cleaned with de4dot${exe.version ? ` ${exe.version}` : ''} before ILSpy${detected ? ` (de4dot found: ${detected})` : name ? ` (obfuscator: ${name})` : ''}. ` +
        'Renamed symbols get placeholder names such as Class0 and method_0: the original names are not in the file. ' +
        'Strings are decrypted only where de4dot can do it without running the program; the rest stay encrypted. ' +
        `The cleaned assembly is in de4dot/${base}-cleaned${ext}.`,
      ...(!r.ok ? [`de4dot ${r.timedOut ? 'ran out of time' : `exited with code ${r.exitCode ?? '?'}`}; the cleaning may be incomplete.`] : []),
      ...(result.warnings ?? []),
    ];
    return { ...result, warnings, tool: { name: 'de4dot, then ilspycmd', version: exe.version, path: exe.path } };
  }
}
