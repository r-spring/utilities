import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runProcess } from '../process/run.js';
import type { ResolvedTool } from '../toolchain/toolbox.js';
import { type Logger, UserError } from '../types.js';

/**
 * How Ghidra is started: the way its `analyzeHeadless` launcher starts it, but with
 * Java from the toolbox and no shell script in between:
 *
 *   java <launch.properties VM args> -Xmx.. -cp Utility.jar ghidra.Ghidra
 *        ghidra.app.util.headless.AnalyzeHeadless <project folder> <project> ...
 */

/** The folder of Decompilator's Ghidra scripts inside the extension. */
export function ghidraScriptDir(resourcesDir: string): string {
  return path.join(resourcesDir, 'scripts', 'ghidra');
}

/** Runs after analysis, before the project is saved. */
export const ANALYSED_SCRIPT = 'DecompilatorAnalysed.java';
/** Keeps a program open and answers requests (see the script's header). */
export const BRIDGE_SCRIPT = 'DecompilatorBridge.java';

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

export interface GhidraLaunch {
  ghidra: ResolvedTool;
  java: ResolvedTool;
  home: string;
  utilityJar: string;
  vmArgs: string[];
  scriptsDir: string;
}

/** Check the installation and read its VM arguments. Throws a UserError when it is incomplete. */
export async function ghidraLaunch(
  ghidra: ResolvedTool,
  java: ResolvedTool,
  resourcesDir: string,
  cwd: string,
  logger: Logger,
): Promise<GhidraLaunch> {
  const home = ghidra.home ?? ghidra.path;
  const utilityJar = path.join(home, 'Ghidra', 'Framework', 'Utility', 'lib', 'Utility.jar');
  try {
    await fs.access(utilityJar);
  } catch {
    throw new UserError(`This Ghidra installation is incomplete: ${utilityJar} is missing.`);
  }
  const scriptsDir = ghidraScriptDir(resourcesDir);
  for (const script of [ANALYSED_SCRIPT, BRIDGE_SCRIPT]) {
    try {
      await fs.access(path.join(scriptsDir, script));
    } catch {
      throw new UserError(`The Ghidra script ${script} is missing from the extension (${scriptsDir}).`);
    }
  }
  return { ghidra, java, home, utilityJar, vmArgs: await ghidraVmArgs(java.path, home, cwd, logger), scriptsDir };
}

/** The full Java command line for AnalyzeHeadless with `rest` as its arguments. */
export function headlessArgs(launch: GhidraLaunch, tempDir: string, rest: readonly string[]): string[] {
  return [
    ...launch.vmArgs,
    `-Xmx${ghidraMaxMemory(process.env)}`,
    '-XX:ParallelGCThreads=2',
    '-XX:CICompilerCount=2',
    '-Djava.awt.headless=true',
    `-Djava.io.tmpdir=${tempDir}`,
    '-cp',
    launch.utilityJar,
    'ghidra.Ghidra',
    'ghidra.app.util.headless.AnalyzeHeadless',
    ...rest,
  ];
}

/** The environment for Ghidra: ours, with JAVA_HOME pointing at the Java it runs on. */
export function ghidraEnv(launch: GhidraLaunch, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (launch.java.home) env['JAVA_HOME'] = launch.java.home;
  return env;
}

/** Ghidra's VM arguments for this platform, from its own LaunchSupport. */
async function ghidraVmArgs(java: string, home: string, cwd: string, logger: Logger): Promise<string[]> {
  const launchSupport = path.join(home, 'support', 'LaunchSupport.jar');
  try {
    await fs.access(launchSupport);
  } catch {
    return FALLBACK_VMARGS;
  }
  const r = await runProcess(java, { args: ['-cp', launchSupport, 'LaunchSupport', home, '-vmargs'], cwd, timeoutMs: 60_000, logger });
  const lines = r.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('-'));
  if (r.ok && lines.some((l) => l.includes('GhidraClassLoader'))) return lines;
  logger.warn(`Ghidra's LaunchSupport did not list its VM arguments (exit ${r.exitCode ?? '?'}); using the defaults.`);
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

/** The last few lines of a log that match `pattern`, on one line. */
export async function logTail(file: string, pattern: RegExp): Promise<string> {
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
