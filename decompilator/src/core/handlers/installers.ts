import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome } from '../types.js';
import { describeRunFailure, lastMeaningfulLines, runProcess, type RunResult } from '../process/run.js';
import type { Lookup } from '../toolchain/toolbox.js';
import { availabilityOf, lineSplitter, stageInput, toolInfo } from './common.js';
import { listOutput, mainFiles, removeLinks, unpackBudget, watchOutput } from './unpackers.js';

/**
 * Installer unpackers that know their format better than 7-Zip does:
 * innounp and innoextract for Inno Setup, lessmsi for Windows Installer packages.
 */

abstract class InstallerHandler implements Handler {
  abstract readonly id: string;
  abstract readonly displayName: string;
  abstract readonly formats: readonly string[];
  readonly priority: number = 100;
  abstract readonly externalTool: { id: string; name: string };
  protected abstract readonly programId: 'innoextract' | 'innounp' | 'lessmsi';
  protected abstract readonly toolName: string;

  protected lookups(env: HandlerEnvironment): Promise<Lookup[]> {
    return Promise.all([env.toolbox.lookupProgram(this.programId)]);
  }

  async available(env: HandlerEnvironment): Promise<Availability> {
    const lookups = await this.lookups(env);
    const l = lookups[0];
    return availabilityOf(lookups, l?.found ? toolInfo(l.tool, this.toolName) : { name: this.toolName, version: l && !l.found ? l.download?.version : undefined });
  }

  protected abstract args(staged: string, outDir: string): string[];
  protected abstract explain(r: RunResult, ctx: HandlerContext): string | undefined;

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const pre = this.precheck(ctx);
    if (pre) return { ok: false, message: pre };
    const [program] = await ctx.env.toolbox.ensure(await this.lookups(ctx.env), {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `unpack "${ctx.input.name}" with ${this.toolName}`,
    });
    if (!program) return { ok: false, message: `${this.toolName} could not be set up.` };
    const tool = toolInfo(program, this.toolName);
    const staged = await stageInput(ctx, this.extension());
    const refused = await this.inspect(program.path, staged, ctx);
    if (ctx.signal.aborted) return { ok: false, message: 'Cancelled.', tool };
    if (refused) return { ok: false, message: refused, tool };
    const budget = unpackBudget(ctx);
    const abort = new AbortController();
    const onAbort = (): void => abort.abort();
    ctx.signal.addEventListener('abort', onAbort);
    let overLimit: string | undefined;
    const stopWatch = watchOutput(ctx.outDir, budget, (why) => {
      overLimit = why;
      abort.abort();
    });
    ctx.progress.report({ message: `${this.toolName}: unpacking…` });
    let r: RunResult;
    try {
      r = await runProcess(program.path, {
        args: this.args(staged, ctx.outDir),
        cwd: ctx.tempDir,
        timeoutMs: ctx.env.processTimeoutMs,
        signal: abort.signal,
        onStdout: lineSplitter((line) => {
          const pct = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(line);
          if (pct) ctx.progress.report({ message: `${this.toolName}: unpacking… ${Math.round(Number(pct[1]))}%` });
          else if (line.trim()) ctx.env.logger.trace(`${this.toolName}: ${line}`);
        }),
        logger: ctx.env.logger,
      });
    } finally {
      stopWatch();
      ctx.signal.removeEventListener('abort', onAbort);
    }
    if (overLimit) return { ok: false, message: `Unpacking "${ctx.input.name}" was stopped: ${overLimit}`, tool };
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };
    const warnings: string[] = [];
    const links = await removeLinks(ctx.outDir);
    if (links > 0) warnings.push(`${links} symbolic link(s) were not kept.`);
    const written = await listOutput(ctx.outDir);
    if (written.length === 0) {
      return { ok: false, message: this.explain(r, ctx) ?? `${this.toolName} unpacked nothing from "${ctx.input.name}". ${describeRunFailure(r, this.toolName, ctx.env.processTimeoutMs)}`, tool };
    }
    if (!r.ok) {
      const detail = lastMeaningfulLines(r.stderr || r.stdout, 4);
      warnings.push(`${this.toolName} reported problems (exit code ${r.exitCode ?? '?'}); some files may be missing.${detail ? `\n${detail}` : ''}`);
    }
    const script = this.script !== undefined && written.includes(this.script) ? this.script : undefined;
    return {
      ok: true,
      primary: script,
      language: script ? 'ini' : undefined,
      warnings,
      tool,
      children: { files: mainFiles(written.filter((w) => w !== script)), scan: true },
    };
  }

  /** A file the tool writes itself, about the installer: opened when nothing inside is better. */
  protected readonly script: string | undefined = undefined;

  /** Looks at the installer before it is unpacked. A reason not to go on, or nothing. */
  protected inspect(_program: string, _staged: string, _ctx: HandlerContext): Promise<string | undefined> {
    return Promise.resolve(undefined);
  }

  protected precheck(_ctx: HandlerContext): string | undefined {
    return undefined;
  }

  protected extension(): string {
    return '.exe';
  }
}

/**
 * True when a path inside an installer would leave the folder it is unpacked into.
 * `{app}\..\x` stays inside, because `{app}` is a folder of its own there. A part made
 * only of dots and spaces other than `.` and `..` is refused: Windows may shorten it.
 */
export function leavesFolder(name: string): boolean {
  let depth = 0;
  for (const part of name.split(/[\\/]+/)) {
    const p = part.trim();
    if (p === '' || p === '.') continue;
    if (p !== '..' && /^[. ]+$/.test(p)) return true;
    depth += p === '..' ? -1 : 1;
    if (depth < 0) return true;
  }
  return false;
}

/**
 * Inno Setup installers with innounp (GPL, run as its own program). Windows only. It reads
 * every version up to 7.1.1, so it goes before innoextract. It also writes the installer's
 * script, rebuilt, as install_script.iss.
 */
export class InnounpHandler extends InstallerHandler {
  readonly id = 'innounp';
  readonly displayName = 'innounp (Inno Setup installers)';
  readonly formats = ['inno-installer'];
  override readonly priority = 110;
  readonly externalTool = { id: 'innounp', name: 'innounp' };
  protected readonly programId = 'innounp' as const;
  protected readonly toolName = 'innounp';
  protected override readonly script = 'install_script.iss';

  override async available(env: HandlerEnvironment): Promise<Availability> {
    if (env.toolbox.platform !== 'win32-x64') return { available: false, reason: 'innounp runs only on Windows.' };
    return super.available(env);
  }

  /** innounp writes to whatever path the installer names, ".." included, so the names are read first. */
  protected override async inspect(program: string, staged: string, ctx: HandlerContext): Promise<string | undefined> {
    let bad: string | undefined;
    const lines = lineSplitter((line) => {
      if (bad === undefined && leavesFolder(line)) bad = line.trim();
    });
    // -s list, -a duplicates too, -b never ask, -o no colours, -u UTF-8.
    const r = await runProcess(program, {
      args: ['-s', '-a', '-b', '-o', '-u', staged],
      cwd: ctx.tempDir,
      timeoutMs: ctx.env.processTimeoutMs,
      signal: ctx.signal,
      onStdout: lines,
      logger: ctx.env.logger,
    });
    lines('\n');
    if (bad !== undefined) return `The installer names a file outside the output folder ("${bad}"), so innounp was not allowed to unpack it.`;
    if (!r.ok) return this.explain(r, ctx) ?? `innounp could not list the files. ${describeRunFailure(r, this.toolName, ctx.env.processTimeoutMs)}`;
    return undefined;
  }

  protected args(staged: string, outDir: string): string[] {
    return ['-x', '-b', '-y', '-o', '-u', `-d${outDir}`, staged];
  }

  protected explain(r: RunResult, ctx: HandlerContext): string | undefined {
    const text = `${r.stderr}\n${r.stdout}`;
    if (/password|encrypted/i.test(text)) return 'The installer is password-protected; innounp can unpack it only with the password (run it yourself with -p<password>).';
    if (/incompatible version|version is not supported|not an Inno Setup/i.test(text)) {
      const version = String(ctx.format.details['version'] ?? '');
      return `innounp cannot read this installer${version ? ` (made with Inno Setup ${version})` : ''}. The pinned innounp 2.71.4 reads installers made with Inno Setup up to 7.1.1; set "decompilator.innounp.path" to a newer one from https://github.com/jrathlev/InnoUnpacker-Windows-GUI/releases.`;
    }
    return undefined;
  }
}

/** Inno Setup installers with innoextract (zlib licence). */
export class InnoextractHandler extends InstallerHandler {
  readonly id = 'innoextract';
  readonly displayName = 'innoextract (Inno Setup installers)';
  readonly formats = ['inno-installer'];
  readonly externalTool = { id: 'innoextract', name: 'innoextract' };
  protected readonly programId = 'innoextract' as const;
  protected readonly toolName = 'innoextract';

  protected args(staged: string, outDir: string): string[] {
    return ['--extract', '--quiet', '--collisions=rename', '--output-dir', outDir, staged];
  }

  protected explain(r: RunResult, ctx: HandlerContext): string | undefined {
    const text = `${r.stderr}\n${r.stdout}`;
    const version = String(ctx.format.details['version'] ?? '');
    if (/not a supported inno setup installer|unsupported setup|stream error while parsing setup headers|unexpected setup data version|unexpected setup loader revision/i.test(text)) {
      const made = version ? ` (made with Inno Setup ${version})` : '';
      return `innoextract cannot read this installer${made}. The pinned innoextract 1.9 reads installers made with Inno Setup up to 6.1; set "decompilator.innoextract.path" to a newer innoextract built from https://github.com/dscharrer/innoextract to unpack newer ones.`;
    }
    if (/encrypted|password/i.test(text)) return 'The installer is password-protected; innoextract can unpack it only with the password (run it yourself with --password).';
    return undefined;
  }
}

/** Windows Installer packages with lessmsi (MIT): real file names and folders from the MSI tables. Windows only. */
export class LessmsiHandler extends InstallerHandler {
  readonly id = 'lessmsi';
  readonly displayName = 'lessmsi (Windows Installer packages)';
  readonly formats = ['msi'];
  readonly externalTool = { id: 'lessmsi', name: 'lessmsi' };
  protected readonly programId = 'lessmsi' as const;
  protected readonly toolName = 'lessmsi';

  override async available(env: HandlerEnvironment): Promise<Availability> {
    if (env.toolbox.platform !== 'win32-x64') return { available: false, reason: 'lessmsi runs only on Windows; 7-Zip unpacks MSI files here.' };
    return super.available(env);
  }

  protected override precheck(ctx: HandlerContext): string | undefined {
    const kind = ctx.format.details['kind'];
    if (kind !== undefined && kind !== 'installer') return `lessmsi unpacks installer packages, not ${kind === 'patch' ? 'patches (MSP)' : 'transforms (MST)'}; 7-Zip shows its streams instead.`;
    return undefined;
  }

  protected override extension(): string {
    return '.msi';
  }

  protected args(staged: string, outDir: string): string[] {
    // lessmsi wants the output folder with a trailing separator.
    return ['x', staged, outDir.endsWith('\\') ? outDir : `${outDir}\\`];
  }

  protected explain(r: RunResult): string | undefined {
    const text = `${r.stderr}\n${r.stdout}`;
    if (/\.NET Framework|mscoree|CLR/i.test(text)) return 'lessmsi needs the .NET Framework 4, which is part of Windows 10 and 11. Install it, or let 7-Zip unpack the MSI.';
    return undefined;
  }
}
