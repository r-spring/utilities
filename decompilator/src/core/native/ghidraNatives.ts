import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { runProcess, describeRunFailure } from '../process/run.js';
import { isFile, which } from '../process/which.js';
import { withLock } from '../toolchain/lock.js';
import type { ResolvedTool } from '../toolchain/toolbox.js';
import { type Logger, type ProgressReporter, UserError, nullLogger } from '../types.js';

/**
 * Ghidra runs two native helper programs: the decompiler (`decompile`) and the GNU
 * demangler (`demangler_gnu_v2_41`, for C++ and Rust names). The official release
 * carries them for Windows x64 and Linux x64 only. On macOS and Linux ARM64 they are
 * built once from the C and C++ sources that ship inside the release, with the
 * system's compiler, the way Ghidra's own `support/buildNatives` does (without
 * Gradle, which would be another unpinned download).
 *
 * Only a Ghidra that Decompilator downloaded is changed; a Ghidra the user installed
 * gets a message telling them to run `support/buildNatives` themselves.
 */

/** Ghidra's name for a platform folder under `os/`. */
export function ghidraOsDir(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const cpu = arch === 'arm64' ? 'arm_64' : 'x86_64';
  if (platform === 'win32') return 'win_x86_64'; // the downloaded JDK is x64; it runs under emulation on ARM
  if (platform === 'darwin') return `mac_${cpu}`;
  return `linux_${cpu}`;
}

export interface NativePaths {
  decompiler: string;
  demangler: string;
}

export function nativePaths(home: string, osDir: string = ghidraOsDir(), platform: NodeJS.Platform = process.platform): NativePaths {
  const exe = platform === 'win32' ? '.exe' : '';
  return {
    decompiler: path.join(home, 'Ghidra', 'Features', 'Decompiler', 'os', osDir, `decompile${exe}`),
    demangler: path.join(home, 'GPL', 'DemanglerGnu', 'os', osDir, `demangler_gnu_v2_41${exe}`),
  };
}

/** The C++ files of the `decompile` program, read from the Decompiler module's build.gradle. */
export function decompilerSources(buildGradle: string): string[] {
  const start = buildGradle.indexOf('decompile(NativeExecutableSpec)');
  if (start < 0) return [];
  const end = buildGradle.indexOf('(NativeExecutableSpec)', start + 30);
  const block = buildGradle.slice(start, end > start ? end : undefined);
  const out: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    const m = /^\s*include\s+"([A-Za-z0-9_]+\.cc)"/.exec(line);
    if (m?.[1] && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

export interface PrepareOptions {
  signal?: AbortSignal | undefined;
  progress?: ProgressReporter | undefined;
  logger?: Logger | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

const PREPARED = '.decompilator-prepared.json';

/**
 * Make a Ghidra installation ready to run headless on this machine. Returns warnings
 * (things that work less well), throws a UserError when decompiling cannot work.
 */
export async function prepareGhidra(ghidra: ResolvedTool, opts: PrepareOptions = {}): Promise<string[]> {
  const home = ghidra.home ?? ghidra.path;
  const logger = opts.logger ?? nullLogger;
  const osDir = ghidraOsDir();
  const paths = nativePaths(home, osDir);
  const warnings: string[] = [];
  const marker = path.join(home, PREPARED);
  if (ghidra.managed && (await isFile(paths.decompiler)) && (await isFile(paths.demangler)) && (await isFile(marker))) return warnings;

  if (!ghidra.managed) {
    if (!(await isFile(paths.decompiler))) {
      throw new UserError(
        `This Ghidra (${home}) has no decompiler program for ${osDir}: ${paths.decompiler} is missing. Ghidra's releases include it only for Windows x64 and Linux x64. Build it once with "support/buildNatives" in the Ghidra folder (it needs Gradle and a C++ compiler), or clear "decompilator.ghidra.path" so Decompilator uses the Ghidra it downloads, which it builds itself.`,
      );
    }
    if (!(await isFile(paths.demangler))) {
      warnings.push(`This Ghidra has no GNU demangler for ${osDir}, so C++ and Rust names stay mangled. Run "support/buildNatives" in the Ghidra folder to build it.`);
    }
    return warnings;
  }

  await withLock(
    path.join(home, '.decompilator-natives.lock'),
    async () => {
      if (!(await isFile(paths.decompiler))) {
        await buildDecompiler(home, paths.decompiler, opts, logger);
      }
      if (!(await isFile(paths.demangler))) {
        try {
          await buildDemangler(home, paths.demangler, opts, logger);
        } catch (err) {
          if (opts.signal?.aborted) throw err;
          warnings.push(`The GNU demangler could not be built, so C++ and Rust names stay mangled: ${(err as Error).message}`);
        }
      }
      if (!(await isFile(marker))) {
        // The zip reader does not keep file times, so a compiled language file (.sla) can
        // look older than its source (.slaspec). Make every .sla newer than its source.
        await touchSlaFiles(home);
        await fs.writeFile(marker, `${JSON.stringify({ version: ghidra.version, osDir, preparedAt: new Date().toISOString() }, null, 2)}\n`);
      }
    },
    { signal: opts.signal, staleMs: 15 * 60_000, onWait: () => opts.progress?.report({ message: 'Ghidra: waiting for another window that is preparing it…' }) },
  );
  return warnings;
}

async function touchSlaFiles(home: string): Promise<void> {
  const processors = path.join(home, 'Ghidra', 'Processors');
  const now = new Date();
  for (const proc of await fs.readdir(processors).catch(() => [] as string[])) {
    const dir = path.join(processors, proc, 'data', 'languages');
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      if (name.endsWith('.sla')) await fs.utimes(path.join(dir, name), now, now).catch(() => undefined);
    }
  }
}

interface Compiler {
  cxx: string;
  cc: string;
  gnu: boolean;
}

async function findCompiler(env: NodeJS.ProcessEnv, logger: Logger): Promise<Compiler> {
  const platform = process.platform;
  if (platform === 'darwin') {
    // /usr/bin/c++ exists even without the developer tools; it then only offers to install them.
    const probe = await runProcess('/usr/bin/xcode-select', { args: ['-p'], timeoutMs: 20_000, logger });
    if (!probe.ok) {
      throw new UserError(
        "Ghidra's release has no decompiler program for macOS, so Decompilator builds it once from the sources inside Ghidra. That needs Apple's command line developer tools: run \"xcode-select --install\" in Terminal, then decompile again.",
      );
    }
  }
  const cxx = (await which('c++', env)) ?? (await which('clang++', env)) ?? (await which('g++', env));
  const cc = (await which('cc', env)) ?? (await which('clang', env)) ?? (await which('gcc', env));
  if (!cxx || !cc) {
    throw new UserError(
      `Ghidra's release has no decompiler program for ${ghidraOsDir()}, so Decompilator builds it once from the sources inside Ghidra, but no C and C++ compiler was found on PATH. Install one (for example "build-essential" on Debian or Ubuntu), then decompile again.`,
    );
  }
  const version = await runProcess(cxx, { args: ['--version'], env, timeoutMs: 30_000, logger });
  return { cxx, cc, gnu: /\bg\+\+|\bGCC\b|Free Software Foundation/.test(version.stdout) && !/clang/i.test(version.stdout) };
}

async function buildDecompiler(home: string, target: string, opts: PrepareOptions, logger: Logger): Promise<void> {
  const env = opts.env ?? process.env;
  const moduleDir = path.join(home, 'Ghidra', 'Features', 'Decompiler');
  const srcDir = path.join(moduleDir, 'src', 'decompile', 'cpp');
  const gradle = await fs.readFile(path.join(moduleDir, 'build.gradle'), 'utf8').catch(() => '');
  const sources = decompilerSources(gradle);
  if (sources.length < 20) {
    throw new UserError(`Ghidra's decompiler sources were not found in ${moduleDir}, so its decompiler for ${ghidraOsDir()} cannot be built.`);
  }
  for (const s of sources) {
    if (!(await isFile(path.join(srcDir, s)))) throw new UserError(`Ghidra's decompiler source ${s} is missing from ${srcDir}.`);
  }
  const compiler = await findCompiler(env, logger);
  const work = path.join(home, '.decompilator-build', `decompile-${process.pid}-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(work, { recursive: true });
  try {
    const defines = process.platform === 'linux' ? ['-DLINUX', '-D_LINUX'] : [];
    const flags = ['-std=c++11', '-O2', '-w', '-Wno-sign-compare', ...defines, '-I', srcDir];
    let done = 0;
    opts.progress?.report({ message: `Ghidra: building its decompiler for ${ghidraOsDir()} (once, about a minute)…` });
    const objects = await mapLimit(sources, buildJobs(), async (file) => {
      const obj = path.join(work, file.replace(/\.cc$/, '.o'));
      const r = await runProcess(compiler.cxx, {
        args: [...flags, '-c', path.join(srcDir, file), '-o', obj],
        cwd: srcDir,
        env,
        timeoutMs: 10 * 60_000,
        signal: opts.signal,
        logger,
      });
      if (!r.ok) throw new UserError(`Building Ghidra's decompiler failed at ${file}. ${describeRunFailure(r, 'The C++ compiler')}`);
      done++;
      opts.progress?.report({ message: `Ghidra: building its decompiler (${done} of ${sources.length})…` });
      return obj;
    });
    const linked = path.join(work, path.basename(target));
    const link = await runProcess(compiler.cxx, { args: ['-o', linked, ...objects], cwd: work, env, timeoutMs: 10 * 60_000, signal: opts.signal, logger });
    if (!link.ok) throw new UserError(`Linking Ghidra's decompiler failed. ${describeRunFailure(link, 'The linker')}`);
    await install(linked, target);
    logger.info(`built Ghidra's decompiler: ${target}`);
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function buildDemangler(home: string, target: string, opts: PrepareOptions, logger: Logger): Promise<void> {
  const env = opts.env ?? process.env;
  const src = path.join(home, 'GPL', 'DemanglerGnu', 'src', 'demangler_gnu_v2_41');
  const cDir = path.join(src, 'c');
  const files = (await fs.readdir(cDir).catch(() => [] as string[])).filter((f) => f.endsWith('.c')).sort();
  if (files.length === 0) throw new UserError(`the demangler sources are missing from ${cDir}`);
  const compiler = await findCompiler(env, logger);
  const work = path.join(home, '.decompilator-build', `demangler-${process.pid}-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(work, { recursive: true });
  try {
    opts.progress?.report({ message: 'Ghidra: building its C++ name demangler (once)…' });
    const out = path.join(work, path.basename(target));
    const r = await runProcess(compiler.cc, {
      args: ['-O2', '-std=gnu17', '-w', '-DHAVE_STDLIB_H', '-DHAVE_STRING_H', '-I', path.join(src, 'headers'), '-o', out, ...files.map((f) => path.join(cDir, f))],
      cwd: work,
      env,
      timeoutMs: 10 * 60_000,
      signal: opts.signal,
      logger,
    });
    if (!r.ok) throw new UserError(describeRunFailure(r, 'The C compiler'));
    await install(out, target);
    logger.info(`built Ghidra's demangler: ${target}`);
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Put a built program in place atomically, executable. */
async function install(built: string, target: string): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.chmod(built, 0o755);
  const tmp = `${target}.${process.pid}.tmp`;
  await fs.copyFile(built, tmp);
  await fs.chmod(tmp, 0o755);
  await fs.rename(tmp, target);
}

function buildJobs(): number {
  const n = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(8, n));
}

/** Run `fn` over `items` with at most `limit` at a time; results keep their order. Stops at the first error. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  let failed: unknown;
  const worker = async (): Promise<void> => {
    while (failed === undefined && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i] as T);
      } catch (err) {
        failed ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  if (failed !== undefined) throw failed;
  return results;
}
