import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome, Logger, ToolInfo } from '../types.js';
import { runProcess, describeRunFailure } from '../process/run.js';
import type { Lookup } from '../toolchain/toolbox.js';
import { availabilityOf, exists, extensionForFormat, lineSplitter, stageInput, toolInfo } from './common.js';

/** Seconds Ghidra may spend on one function before the script moves on. */
export const FUNCTION_TIMEOUT_SECONDS = 60;
export const GHIDRA_SCRIPT = 'DecompilatorExport.java';

export function ghidraScriptDir(resourcesDir: string): string {
  return path.join(resourcesDir, 'scripts', 'ghidra');
}

/**
 * The VM arguments in Ghidra 11.x and 12.x `support/launch.properties` that every
 * platform gets, used when Ghidra's own LaunchSupport cannot be asked.
 */
const FALLBACK_VMARGS = [
  '-Djava.system.class.loader=ghidra.GhidraClassLoader',
  '-Dfile.encoding=UTF8',
  '-Duser.country=US',
  '-Duser.language=en',
  '-Duser.variant=',
  '-Dsun.java2d.opengl=false',
  '-Djdk.tls.client.protocols=TLSv1.2,TLSv1.3',
  '-Dcpu.core.limit=',
  '-Dcpu.core.override=',
  '-Dfont.size.override=',
  '-Dpython.console.encoding=UTF-8',
  '-Xshare:off',
];

/**
 * Ghidra headless (user-installed; never downloaded). Ghidra is started the way its
 * `analyzeHeadless` launcher starts it, but with Java from the toolbox and without a
 * shell script in between: `java <launch.properties VM args> -cp Utility.jar
 * ghidra.Ghidra ghidra.app.util.headless.AnalyzeHeadless ...`. Ghidra needs a JDK
 * (it compiles the post-script); the toolbox finds one or downloads Temurin JDK 25.
 *
 * The post-script `scripts/ghidra/DecompilatorExport.java` writes one C file per
 * function, an index (functions, addresses, sizes, decompile status), the defined
 * strings, the imports and the exports. The result opens on `main` (or WinMain,
 * DllMain), else on an entry point.
 */
export class GhidraHandler implements Handler {
  readonly id = 'native-ghidra';
  readonly displayName = 'Ghidra (native code decompiler)';
  readonly formats = ['pe', 'elf', 'macho', 'macho-universal', 'mz', 'nuitka', 'cython-module'];
  readonly priority = 80;
  readonly externalTool = { id: 'ghidra', name: 'Ghidra' };
  readonly nativeCode = true;

  private async lookups(env: HandlerEnvironment): Promise<Lookup[]> {
    const ghidra = await env.toolbox.lookupGhidra();
    if (!ghidra.found) return [ghidra];
    return [ghidra, await env.toolbox.lookupJava(ghidra.tool.javaMin ?? 21, true)];
  }

  async available(env: HandlerEnvironment): Promise<Availability> {
    const script = path.join(ghidraScriptDir(env.resourcesDir), GHIDRA_SCRIPT);
    if (!(await exists(script))) {
      return { available: false, reason: `The Ghidra script is missing from the extension (${script}).` };
    }
    const lookups = await this.lookups(env);
    const ghidra = lookups[0];
    return availabilityOf(lookups, ghidra?.found ? toolInfo(ghidra.tool, 'Ghidra') : undefined);
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const { toolbox, logger, processTimeoutMs, resourcesDir } = ctx.env;
    const [ghidra, java] = await toolbox.ensure(await this.lookups(ctx.env), {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `decompile "${ctx.input.name}" with Ghidra`,
    });
    if (!ghidra?.home || !java) return { ok: false, message: 'Ghidra or its Java could not be set up.' };
    const home = ghidra.home;
    const tool: ToolInfo = toolInfo(ghidra, 'Ghidra');
    logger.info(`Ghidra ${ghidra.version ?? '?'} (${ghidra.source}) on Java ${java.version ?? '?'} (${java.source})`);

    const utilityJar = path.join(home, 'Ghidra', 'Framework', 'Utility', 'lib', 'Utility.jar');
    if (!(await exists(utilityJar))) {
      return { ok: false, message: `This Ghidra installation is incomplete: ${utilityJar} is missing.`, tool };
    }

    const staged = await stageInput(ctx, extensionForFormat(ctx.format.id, ctx.input.name));
    const projectDir = path.join(ctx.tempDir, 'project');
    await fs.mkdir(projectDir, { recursive: true });
    const scriptLog = path.join(ctx.tempDir, 'ghidra-script.log');
    // Leave room for the decompile step after analysis.
    const analysisSeconds = Math.max(60, Math.floor(processTimeoutMs / 2000));

    const vmArgs = await ghidraVmArgs(java.path, home, ctx.tempDir, logger);
    const args = [
      ...vmArgs,
      `-Xmx${ghidraMaxMemory(process.env)}`,
      '-XX:ParallelGCThreads=2',
      '-XX:CICompilerCount=2',
      '-Djava.awt.headless=true',
      `-Djava.io.tmpdir=${ctx.tempDir}`,
      '-cp',
      utilityJar,
      'ghidra.Ghidra',
      'ghidra.app.util.headless.AnalyzeHeadless',
      projectDir,
      'decompilator',
      '-import',
      staged,
      '-scriptPath',
      ghidraScriptDir(resourcesDir),
      '-postScript',
      GHIDRA_SCRIPT,
      ctx.outDir,
      String(FUNCTION_TIMEOUT_SECONDS),
      '-deleteProject',
      '-analysisTimeoutPerFile',
      String(analysisSeconds),
      '-scriptlog',
      scriptLog,
    ];

    // Assigned from the output callback; the cast keeps TypeScript from narrowing it to undefined.
    let status = undefined as { total: number; failed: number; primary: string } | undefined;
    const errors: string[] = [];
    let lastPercent = 0;
    const onLine = lineSplitter((line) => {
      const p = /#DECOMPILE-PROGRESS,(\d+),(\d+),(.*)$/.exec(line);
      if (p) {
        const idx = Number(p[1]);
        const total = Number(p[2]);
        const percent = total > 0 ? Math.floor((idx * 90) / total) : 0;
        ctx.progress.report({
          message: `Ghidra: function ${idx} of ${total}${p[3] ? ` (${p[3].slice(0, 60)})` : ''}`,
          increment: Math.max(0, percent - lastPercent),
        });
        lastPercent = Math.max(lastPercent, percent);
        return;
      }
      const s = /#DECOMPILE-STATUS,ok,(\d+),(\d+),(.*)$/.exec(line);
      if (s) {
        status = { total: Number(s[1]), failed: Number(s[2]), primary: (s[3] ?? '').trim() };
        return;
      }
      const e = /#DECOMPILE-ERROR,(.*)$/.exec(line);
      if (e) {
        errors.push(`The Ghidra script stopped: ${e[1] ?? ''}`);
        return;
      }
      if (/\bERROR\b/.test(line) && errors.length < 8) errors.push(line.replace(/^.*?\bERROR\b\s*/, '').trim());
      if (/INFO\s+(ANALYZING|Analysis)|REPORT: Analysis/.test(line)) ctx.progress.report({ message: 'Ghidra: analysing…' });
      if (line.trim()) logger.trace(`ghidra: ${line}`);
    });

    ctx.progress.report({ message: 'Ghidra: importing and analysing (this can take minutes)…' });
    const r = await runProcess(java.path, {
      args,
      cwd: ctx.tempDir,
      env: ghidraEnv(java.home),
      timeoutMs: processTimeoutMs,
      signal: ctx.signal,
      onStdout: onLine,
      onStderr: onLine,
      logger,
    });
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };

    if (!(await exists(path.join(ctx.outDir, 'index.md')))) {
      const details = errors.length > 0 ? ` Ghidra said: ${errors.slice(0, 3).join(' | ')}` : '';
      const scriptErrors = await tail(scriptLog, /ERROR|Exception/);
      const hint = scriptErrors ? ` Script log: ${scriptErrors}` : '';
      return { ok: false, message: `${describeRunFailure(r, 'Ghidra', processTimeoutMs)}${details}${hint}`, tool };
    }
    const warnings: string[] = [];
    if (!r.ok) {
      warnings.push(
        r.timedOut ? 'Ghidra ran out of time; the output is incomplete.' : `Ghidra exited with code ${r.exitCode ?? '?'}; the output may be incomplete.`,
      );
    }
    if (!status) {
      warnings.push('The Ghidra script did not report completion; the output may be incomplete.');
    } else if (status.failed > 0) {
      warnings.push(
        `${status.failed} of ${status.total} functions failed or timed out (${FUNCTION_TIMEOUT_SECONDS} s each); index.md lists them.`,
      );
    } else if (status.total === 0) {
      warnings.push('Ghidra found no functions in this file.');
    }
    const primary = status?.primary && (await exists(path.join(ctx.outDir, ...status.primary.split('/')))) ? status.primary : 'index.md';
    return { ok: true, primary, language: primary.endsWith('.c') ? 'c' : 'markdown', warnings, tool };
  }
}

/** Ghidra's VM arguments for this platform, from its own LaunchSupport. */
async function ghidraVmArgs(java: string, home: string, cwd: string, logger: Logger): Promise<string[]> {
  const launchSupport = path.join(home, 'support', 'LaunchSupport.jar');
  if (await exists(launchSupport)) {
    const r = await runProcess(java, { args: ['-cp', launchSupport, 'LaunchSupport', home, '-vmargs'], cwd, timeoutMs: 60_000, logger });
    const lines = r.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('-'));
    if (r.ok && lines.some((l) => l.includes('GhidraClassLoader'))) return lines;
    logger.warn(`Ghidra's LaunchSupport did not list its VM arguments (exit ${r.exitCode ?? '?'}); using the defaults.`);
  }
  return FALLBACK_VMARGS;
}

/** The heap size Ghidra gets: GHIDRA_HEADLESS_MAXMEM or GHIDRA_MAXMEM when set, else 2 GB (4 GB on large machines). */
export function ghidraMaxMemory(env: NodeJS.ProcessEnv, totalMem: number = os.totalmem()): string {
  for (const key of ['GHIDRA_HEADLESS_MAXMEM', 'GHIDRA_MAXMEM']) {
    const v = env[key]?.trim();
    if (v && /^\d+[kKmMgG]?$/.test(v)) return v;
  }
  return totalMem >= 16 * 2 ** 30 ? '4G' : '2G';
}

function ghidraEnv(javaHome: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (javaHome) env['JAVA_HOME'] = javaHome;
  return env;
}

/** The last few lines of a log that match `pattern`, on one line. */
async function tail(file: string, pattern: RegExp): Promise<string> {
  let text: string;
  try {
    const handle = await fs.open(file, 'r');
    try {
      const { size } = await handle.stat();
      const start = Math.max(0, size - 64 * 1024);
      const buf = Buffer.alloc(size - start);
      await handle.read(buf, 0, buf.length, start);
      text = buf.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return '';
  }
  return text
    .split(/\r?\n/)
    .filter((l) => pattern.test(l))
    .slice(-3)
    .map((l) => l.trim().slice(0, 300))
    .join(' | ');
}
