import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome, ToolInfo } from '../types.js';
import { runProcess, describeRunFailure, lastMeaningfulLines, type RunResult } from '../process/run.js';
import { ILSPY_DOTNET_MIN, type Lookup, type ResolvedTool } from '../toolchain/toolbox.js';
import { safeAsciiName } from '../archive/safePath.js';
import { availabilityOf, findFirst, hasAnyFile, lineSplitter, stageInput, toolInfo } from './common.js';

/**
 * .NET assemblies and single-file bundles to C# projects with ilspycmd (ILSpy, MIT).
 *
 * ilspycmd comes from nuget.org: a Native AOT build on Windows x64 and Linux x64
 * (no .NET needed), the framework-dependent build elsewhere, run by an installed
 * .NET 10+ or a downloaded .NET runtime.
 *
 * - An assembly becomes a project: one .cs file per type, folders per namespace.
 * - A single-file bundle is unpacked (`files/`), then the app's own assemblies
 *   (those of type "project" in its deps.json, or the main one) are decompiled.
 */
export class DotnetIlspyHandler implements Handler {
  readonly id = 'dotnet-ilspy';
  readonly displayName = 'ILSpy (.NET decompiler)';
  readonly formats = ['dotnet-assembly', 'dotnet-bundle'];
  readonly priority = 100;
  readonly externalTool = { id: 'ilspycmd', name: 'ILSpy (ilspycmd)' };

  private async lookups(env: HandlerEnvironment): Promise<Lookup[]> {
    const ilspy = await env.toolbox.lookupIlspy();
    return env.toolbox.ilspyNeedsDotnet(ilspy) ? [ilspy, await env.toolbox.lookupDotnet(ILSPY_DOTNET_MIN)] : [ilspy];
  }

  async available(env: HandlerEnvironment): Promise<Availability> {
    const lookups = await this.lookups(env);
    const ilspy = lookups[0];
    return availabilityOf(lookups, ilspy?.found ? toolInfo(ilspy.tool, 'ilspycmd') : { name: 'ilspycmd', version: ilspy && !ilspy.found ? ilspy.download?.version : undefined });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const lookups = await this.lookups(ctx.env);
    const [ilspy, dotnet] = await ctx.env.toolbox.ensure(lookups, {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `decompile "${ctx.input.name}" with ILSpy`,
    });
    if (!ilspy) return { ok: false, message: 'ilspycmd could not be set up.' };
    const tool = toolInfo(ilspy, 'ilspycmd');
    const runner = new IlspyRunner(ctx, ilspy, dotnet);
    const staged = await stageInput(ctx, ctx.format.id === 'dotnet-bundle' ? path.extname(ctx.input.name) || '.exe' : path.extname(ctx.input.name) || '.dll');
    const warnings: string[] = [];

    if (ctx.format.id === 'dotnet-bundle') return this.runBundle(ctx, runner, staged, tool);

    ctx.progress.report({ message: 'ILSpy: decompiling to a C# project…' });
    // References next to the original file (its other DLLs) help ILSpy resolve types.
    const r = await runner.run(['-p', '--nested-directories', '-o', ctx.outDir, '-r', path.dirname(ctx.input.path), staged]);
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };
    if (!(await hasAnyFile(ctx.outDir))) return { ok: false, message: describeRunFailure(r, 'ilspycmd', ctx.env.processTimeoutMs), tool };
    warnings.push(...partialWarnings(r), ...formatWarnings(ctx));
    const primary = await pickCsPrimary(ctx.outDir);
    return { ok: true, primary, language: primary?.endsWith('.cs') ? 'csharp' : undefined, warnings, tool };
  }

  private async runBundle(ctx: HandlerContext, runner: IlspyRunner, staged: string, tool: ToolInfo): Promise<HandlerOutcome> {
    const warnings: string[] = [];
    const filesDir = path.join(ctx.outDir, 'files');
    ctx.progress.report({ message: 'ILSpy: unpacking the single-file bundle…' });
    const dump = await runner.run(['-d', '-o', filesDir, staged]);
    if (dump.cancelled) return { ok: false, message: 'Cancelled.', tool };
    if (!(await hasAnyFile(filesDir))) {
      return { ok: false, message: describeRunFailure(dump, 'ilspycmd (unpacking the bundle)', ctx.env.processTimeoutMs), tool };
    }
    if (!dump.ok) warnings.push(...partialWarnings(dump));

    const assemblies = await appAssemblies(filesDir, typeof ctx.format.details['appName'] === 'string' ? ctx.format.details['appName'] : undefined);
    if (assemblies.length === 0) {
      warnings.push('The bundle was unpacked into files/, but its own program assembly was not identified; decompile a .dll from there with Decompile.');
      return { ok: true, primary: await findFirst(ctx.outDir, (rel) => rel.endsWith('.deps.json')), language: 'json', warnings, tool };
    }
    let primary: string | undefined;
    for (const [i, dll] of assemblies.entries()) {
      const name = path.basename(dll, '.dll');
      const folder = safeAsciiName(name, `assembly${i + 1}`);
      ctx.progress.report({ message: `ILSpy: decompiling ${name}…` });
      const r = await runner.run(['-p', '--nested-directories', '-o', path.join(ctx.outDir, folder), '-r', filesDir, dll]);
      if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };
      if (!(await hasAnyFile(path.join(ctx.outDir, folder)))) {
        warnings.push(`${name}.dll could not be decompiled: ${describeRunFailure(r, 'ilspycmd', ctx.env.processTimeoutMs).split('\n')[0] ?? ''}`);
        continue;
      }
      warnings.push(...partialWarnings(r));
      if (i === 0) {
        const found = await pickCsPrimary(path.join(ctx.outDir, folder));
        primary = found ? `${folder}/${found}` : undefined;
      }
    }
    warnings.push(...formatWarnings(ctx));
    if (ctx.format.details['selfContained'] === true) {
      warnings.push('Self-contained bundle: the .NET framework assemblies are in files/ but were not decompiled; only the app\'s own assemblies were.');
    }
    return { ok: true, primary, language: primary?.endsWith('.cs') ? 'csharp' : undefined, warnings, tool };
  }
}

/** Runs ilspycmd directly, or `dotnet ilspycmd.dll` for the framework-dependent build. */
class IlspyRunner {
  constructor(
    private readonly ctx: HandlerContext,
    private readonly ilspy: ResolvedTool,
    private readonly dotnet: ResolvedTool | undefined,
  ) {}

  async run(args: string[]): Promise<RunResult> {
    const { logger, processTimeoutMs } = this.ctx.env;
    const viaDotnet = this.ilspy.path.toLowerCase().endsWith('.dll');
    if (viaDotnet && !this.dotnet) throw new Error('ilspycmd.dll needs the .NET runtime, which was not set up.');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      DOTNET_NOLOGO: '1',
      // Let a newer .NET (11, 12...) run the .NET 10 build.
      DOTNET_ROLL_FORWARD: 'Major',
    };
    if (viaDotnet && this.dotnet?.home) {
      env['DOTNET_ROOT'] = this.dotnet.home;
      env['DOTNET_MULTILEVEL_LOOKUP'] = '0';
    }
    const command = viaDotnet ? (this.dotnet?.path ?? 'dotnet') : this.ilspy.path;
    const full = [...(viaDotnet ? [this.ilspy.path] : []), '--disable-updatecheck', ...args];
    const onText = lineSplitter((line) => {
      if (line.trim()) logger.trace(`ilspycmd: ${line}`);
    });
    return runProcess(command, {
      args: full,
      cwd: this.ctx.tempDir,
      env,
      timeoutMs: processTimeoutMs,
      signal: this.ctx.signal,
      onStdout: onText,
      onStderr: onText,
      logger,
    });
  }
}

function partialWarnings(r: RunResult): string[] {
  if (r.ok) return [];
  if (r.timedOut) return ['ilspycmd ran out of time; the output is incomplete.'];
  const detail = lastMeaningfulLines(r.stderr, 3);
  return [`ilspycmd exited with code ${r.exitCode ?? '?'}; some members may not have decompiled${detail ? `: ${detail.replace(/\n/g, ' ')}` : '.'}`];
}

function formatWarnings(ctx: HandlerContext): string[] {
  const out: string[] = [];
  if (ctx.format.details['readyToRun'] === true) {
    out.push('ReadyToRun assembly: the precompiled native code was ignored; the C# comes from the IL, which is complete.');
  }
  if (ctx.format.details['ilOnly'] === false && ctx.format.details['readyToRun'] !== true) {
    out.push('Mixed-mode assembly: only the managed code is shown as C#. The native C++ part needs Ghidra ("Decompile With…").');
  }
  return out;
}

/**
 * The bundle's own assemblies, main one first: libraries of type "project" in its
 * deps.json, or the one named like the deps.json / runtimeconfig.json.
 */
export async function appAssemblies(filesDir: string, appName: string | undefined): Promise<string[]> {
  const names = await fs.readdir(filesDir).catch(() => [] as string[]);
  const depsFile = names.find((n) => n.toLowerCase().endsWith('.deps.json'));
  const main = appName ?? depsFile?.replace(/\.deps\.json$/i, '') ?? names.find((n) => n.endsWith('.runtimeconfig.json'))?.replace(/\.runtimeconfig\.json$/i, '');
  const projects: string[] = [];
  if (depsFile) {
    try {
      const deps = JSON.parse(await fs.readFile(path.join(filesDir, depsFile), 'utf8')) as { libraries?: Record<string, { type?: string }> };
      for (const [key, lib] of Object.entries(deps.libraries ?? {})) {
        if (lib?.type === 'project') projects.push(key.split('/')[0] ?? key);
      }
    } catch {
      // fall back to the main name
    }
  }
  const ordered = [...new Set([...(main ? [main] : []), ...projects])];
  const out: string[] = [];
  for (const n of ordered) {
    const file = names.find((f) => f.toLowerCase() === `${n.toLowerCase()}.dll`);
    if (file) out.push(path.join(filesDir, file));
  }
  return out;
}

/** The C# file with the program's entry point, else the first .cs file. Relative, "/" separated. */
export async function pickCsPrimary(root: string): Promise<string | undefined> {
  const files: string[] = [];
  await findFirst(root, (rel) => {
    if (rel.endsWith('.cs')) files.push(rel);
    return files.length >= 3000;
  });
  const entry = /\bstatic\s+(?:async\s+)?(?:void|int|Task|Task<int>|System\.Threading\.Tasks\.Task(?:<int>)?)\s+(?:Main|<Main>\$)\s*\(/;
  for (const rel of files) {
    try {
      const st = await fs.stat(path.join(root, ...rel.split('/')));
      if (st.size > 1024 * 1024) continue;
      if (entry.test(await fs.readFile(path.join(root, ...rel.split('/')), 'utf8'))) return rel;
    } catch {
      // keep looking
    }
  }
  return files.find((f) => !/(^|\/)(Properties\/)?AssemblyInfo\.cs$/.test(f)) ?? files[0];
}
