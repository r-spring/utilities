import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isDirectory, isFile, which } from '../process/which.js';
import { runProcess } from '../process/run.js';
import { type Logger, type ProgressReporter, UserError, nullLogger } from '../types.js';
import { formatBytes } from '../util/bytes.js';
import { ilspyNeedsDotnet } from './manifest.js';
import { currentPlatform, type DownloadInfo, type InstalledTool, ToolchainManager } from './manager.js';
import { inspectJava, suitableDotnet, type JavaInfo } from './runtimes.js';
import type { Platform } from './types.js';

/**
 * Where handlers get their external tools from. For each tool, in this order:
 *
 *   1. its machine-scoped setting (`decompilator.<tool>.path`): used as given, never skipped;
 *   2. the conventional environment variable (JAVA_HOME, DOTNET_ROOT, GHIDRA_INSTALL_DIR);
 *   3. PATH;
 *   4. a copy Decompilator downloaded earlier (`<toolchain>/<id>/<version>/`);
 *   5. a download, after the user agrees (or `decompilator.toolchain.autoDownload`).
 *
 * Automatic sources (2 and 3) that are too old are skipped. Large downloads (Ghidra)
 * are always asked about, whatever `autoDownload` says: see LARGE_DOWNLOAD_BYTES.
 */

/** Downloads at least this big are confirmed by the user every time, naming their size. */
export const LARGE_DOWNLOAD_BYTES = 200 * 1024 * 1024;

/** True when one of the downloads is large enough to always ask about. */
export function hasLargeDownload(downloads: readonly DownloadInfo[]): boolean {
  return downloads.some((d) => d.size >= LARGE_DOWNLOAD_BYTES);
}

export interface ToolSettings {
  javaPath?: string | undefined;
  ghidraPath?: string | undefined;
  jadxPath?: string | undefined;
  vineflowerPath?: string | undefined;
  cfrPath?: string | undefined;
  wabtPath?: string | undefined;
  ilspycmdPath?: string | undefined;
  dotnetPath?: string | undefined;
  sevenZipPath?: string | undefined;
  upxPath?: string | undefined;
  innoextractPath?: string | undefined;
  innounpPath?: string | undefined;
  lessmsiPath?: string | undefined;
  pycdcPath?: string | undefined;
  rustEnginePath?: string | undefined;
}

/** A command-line program found by setting, PATH, a usual install folder, or a download. */
export interface ProgramSpec {
  /** Logical id, also the manifest id of its download. */
  id: ProgramId;
  name: string;
  settingKey: keyof ToolSettings;
  /** The setting's full name, for messages. */
  settingName: string;
  /** Program names to look for, best first, without ".exe". */
  names: readonly string[];
  /** Usual install locations that are not on PATH (Windows: under Program Files). */
  usual?: ((env: NodeJS.ProcessEnv, os: NodeJS.Platform) => string[]) | undefined;
  /** How to get it when no download exists for this platform. */
  install: string;
}

export type ProgramId = '7zip' | 'upx' | 'innoextract' | 'innounp' | 'lessmsi' | 'pycdc' | 'decompilator-rs';

export const PROGRAMS: Readonly<Record<ProgramId, ProgramSpec>> = {
  '7zip': {
    id: '7zip',
    name: '7-Zip',
    settingKey: 'sevenZipPath',
    settingName: 'decompilator.sevenZip.path',
    // 7za and 7zr lack the installer and RAR formats, so only the full programs count.
    names: ['7zz', '7z'],
    usual: (env, os) =>
      os === 'win32'
        ? [env['ProgramFiles'], env['ProgramW6432'], env['ProgramFiles(x86)']].filter((d): d is string => !!d).map((d) => path.join(d, '7-Zip', '7z.exe'))
        : [],
    install: 'Install 7-Zip (https://www.7-zip.org) or set "decompilator.sevenZip.path".',
  },
  upx: {
    id: 'upx',
    name: 'UPX',
    settingKey: 'upxPath',
    settingName: 'decompilator.upx.path',
    names: ['upx'],
    install: 'Install UPX (https://upx.github.io; on macOS: brew install upx) or set "decompilator.upx.path".',
  },
  innoextract: {
    id: 'innoextract',
    name: 'innoextract',
    settingKey: 'innoextractPath',
    settingName: 'decompilator.innoextract.path',
    names: ['innoextract'],
    install: 'Install innoextract (https://constexpr.org/innoextract/; on macOS: brew install innoextract) or set "decompilator.innoextract.path".',
  },
  innounp: {
    id: 'innounp',
    name: 'innounp',
    settingKey: 'innounpPath',
    settingName: 'decompilator.innounp.path',
    names: ['innounp'],
    install: 'Get innounp (https://github.com/jrathlev/InnoUnpacker-Windows-GUI) and set "decompilator.innounp.path".',
  },
  lessmsi: {
    id: 'lessmsi',
    name: 'lessmsi',
    settingKey: 'lessmsiPath',
    settingName: 'decompilator.lessmsi.path',
    names: ['lessmsi'],
    install: 'Install lessmsi (https://github.com/activescott/lessmsi) or set "decompilator.lessmsi.path". Without it, 7-Zip unpacks MSI files with their internal names.',
  },
  pycdc: {
    id: 'pycdc',
    name: 'pycdc',
    settingKey: 'pycdcPath',
    settingName: 'decompilator.pycdc.path',
    names: ['pycdc'],
    install: 'Build pycdc from https://github.com/zrax/pycdc and set "decompilator.pycdc.path" to its folder.',
  },
  'decompilator-rs': {
    id: 'decompilator-rs',
    name: 'Decompilator-RS (Verified Rust engine)',
    settingKey: 'rustEnginePath',
    settingName: 'decompilator.rustEngine.path',
    names: ['decompilator'],
    usual: (env, os) =>
      os === 'win32'
        ? [env['USERPROFILE']].filter((d): d is string => !!d).map((d) => path.join(d, 'bin', 'decompilator.exe'))
        : [env['HOME']]
            .filter((d): d is string => !!d)
            .flatMap((d) => [path.join(d, '.local', 'bin', 'decompilator'), path.join(d, 'bin', 'decompilator')]),
    install: 'Download decompilator-rs from https://github.com/r-spring/utilities/releases/tag/decompilator-rs-v0.1.0 or set "decompilator.rustEngine.path".',
  },
};

export interface ResolvedTool {
  /** Logical id: java, jadx, vineflower, cfr, wabt, ilspycmd, dotnet, ghidra. */
  id: string;
  name: string;
  /** The file to run or load: java program, JAR, wasm-decompile, ilspycmd (or its .dll), dotnet. */
  path: string;
  /** The installation folder (JAVA_HOME, the .NET root, Ghidra's folder, wabt's bin folder). */
  home?: string | undefined;
  version?: string | undefined;
  /** Where it was found, for messages: "setting decompilator.java.path", "PATH", "downloaded"... */
  source: string;
  managed: boolean;
  java?: JavaInfo | undefined;
  /** Ghidra only: the lowest Java version it accepts. */
  javaMin?: number | undefined;
}

export type Lookup =
  | { found: true; tool: ResolvedTool }
  | { found: false; reason: string; download?: DownloadInfo | undefined };

export interface DownloadRequest {
  downloads: DownloadInfo[];
  /** What the tools are for, e.g. `decompile "app.apk"`. */
  purpose: string;
}

/** Ask before downloading. Resolve false to decline. */
export type ConfirmDownload = (req: DownloadRequest) => Promise<boolean>;

/** The user declined a download; the dispatcher records this as "declined" and tries the next handler. */
export class DownloadDeclinedError extends UserError {
  constructor(readonly downloads: DownloadInfo[]) {
    super(`You chose not to download ${downloads.map((d) => d.name).join(' and ')}.`);
    this.name = 'DownloadDeclinedError';
  }
}

export interface EnsureOptions {
  signal?: AbortSignal | undefined;
  progress?: ProgressReporter | undefined;
  purpose: string;
}

export interface ToolboxOptions {
  /** Where downloads go; without a manager nothing is downloaded. */
  manager?: ToolchainManager | undefined;
  settings: () => ToolSettings;
  confirmDownload?: ConfirmDownload | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  platform?: NodeJS.Platform | undefined;
  logger?: Logger | undefined;
}

/** Java needed by the Java decompilers. */
export const DECOMPILER_JAVA_MIN = 17;
/** The .NET runtime the framework-dependent ilspycmd needs. */
export const ILSPY_DOTNET_MIN = 10;

export class Toolbox {
  readonly manager: ToolchainManager | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly os: NodeJS.Platform;
  private readonly logger: Logger;

  constructor(private readonly opts: ToolboxOptions) {
    this.manager = opts.manager;
    this.env = opts.env ?? process.env;
    this.os = opts.platform ?? process.platform;
    this.logger = opts.logger ?? nullLogger;
  }

  get platform(): Platform {
    return this.manager?.platform ?? currentPlatform(this.os);
  }

  /**
   * This toolbox for one run, after the user agreed to exactly these downloads (manifest
   * ids): it gets them without asking again, and still asks about any other.
   */
  withApproved(ids: readonly string[]): Toolbox {
    const ask = this.opts.confirmDownload;
    return new Toolbox({
      ...this.opts,
      confirmDownload: (req) => (req.downloads.every((d) => ids.includes(d.id)) ? Promise.resolve(true) : ask ? ask(req) : Promise.resolve(false)),
    });
  }

  private exe(name: string): string {
    return this.os === 'win32' ? `${name}.exe` : name;
  }

  private settings(): ToolSettings {
    return this.opts.settings();
  }

  /** A not-found result that offers the pinned download when there is one for this platform. */
  private missing(id: string, reason: string): Lookup {
    const download = this.manager?.downloadInfo(id);
    if (download) return { found: false, reason, download };
    const why = this.manager ? ` No download of it exists for ${this.platform}.` : '';
    return { found: false, reason: `${reason}${why}` };
  }

  private async managed(id: string): Promise<InstalledTool | undefined> {
    return this.manager ? this.manager.installed(id) : undefined;
  }

  // ---------------------------------------------------------------------------
  // Java
  // ---------------------------------------------------------------------------

  /**
   * A Java of at least `min`, and a JDK when `jdk` is set (Ghidra compiles its scripts).
   * The managed download is the Temurin JRE 21, or the Temurin JDK 25 when a JDK is needed.
   */
  async lookupJava(min: number = DECOMPILER_JAVA_MIN, jdk = false): Promise<Lookup> {
    const what = jdk ? `a Java development kit (JDK) ${min} or newer` : `Java ${min} or newer`;
    const suits = (j: JavaInfo): boolean => j.major >= min && (!jdk || j.isJdk);
    const describe = (j: JavaInfo): string => `Java ${j.version}${j.isJdk ? ' (JDK)' : ''}`;
    const tool = (j: JavaInfo, source: string, managed: boolean): Lookup => ({
      found: true,
      tool: { id: 'java', name: 'Java', path: j.java, home: j.home, version: j.version, source, managed, java: j },
    });

    const setting = this.settings().javaPath?.trim();
    if (setting) {
      const candidate = (await isDirectory(setting)) ? path.join(setting, 'bin', this.exe('java')) : setting;
      const info = (await isFile(candidate)) ? await inspectJava(candidate, this.os) : undefined;
      if (!info) {
        return { found: false, reason: `"decompilator.java.path" is set to "${setting}", but no working Java program was found there.` };
      }
      if (!suits(info)) {
        return {
          found: false,
          reason: `"decompilator.java.path" points at ${describe(info)}, but this needs ${what}. Point the setting at a newer one, or clear it to let Decompilator use or download one.`,
        };
      }
      return tool(info, 'setting decompilator.java.path', false);
    }

    const skipped: string[] = [];
    const tryCandidate = async (exe: string | undefined, source: string): Promise<Lookup | undefined> => {
      if (!exe || !(await isFile(exe))) return undefined;
      const info = await inspectJava(exe, this.os);
      if (!info) return undefined;
      if (suits(info)) return tool(info, source, false);
      skipped.push(`${describe(info)} from ${source}`);
      return undefined;
    };

    const javaHome = this.env['JAVA_HOME'];
    const fromHome = javaHome ? await tryCandidate(path.join(javaHome, 'bin', this.exe('java')), 'JAVA_HOME') : undefined;
    if (fromHome) return fromHome;
    const fromPath = await tryCandidate(await this.javaOnPath(), 'PATH');
    if (fromPath) return fromPath;

    for (const id of jdk ? ['temurin-jdk'] : ['temurin-jre', 'temurin-jdk']) {
      const m = await this.managed(id);
      const found = m ? await tryCandidate(m.entry, 'downloaded') : undefined;
      if (found && found.found) return { found: true, tool: { ...found.tool, managed: true } };
    }
    const tooOld = skipped.length > 0 ? ` Found only ${skipped.join(', ')}.` : '';
    const reason = `${what[0]?.toUpperCase()}${what.slice(1)} was not found.${tooOld} Install one (for example Eclipse Temurin) or set "decompilator.java.path".`;
    const managedId = jdk ? 'temurin-jdk' : 'temurin-jre';
    const pinnedMajor = Number(this.manager?.entry(managedId)?.version.split('.')[0] ?? 0);
    if (pinnedMajor < min) return { found: false, reason };
    return this.missing(managedId, reason);
  }

  private async javaOnPath(): Promise<string | undefined> {
    const onPath = await which('java', this.env, this.os);
    if (!onPath) return undefined;
    // macOS ships a /usr/bin/java stub that only offers to install Java; ask java_home instead.
    if (this.os === 'darwin' && onPath === '/usr/bin/java') {
      const probe = await runProcess('/usr/libexec/java_home', { timeoutMs: 10_000 });
      const home = probe.ok ? probe.stdout.trim() : '';
      return home ? path.join(home, 'bin', 'java') : undefined;
    }
    return onPath;
  }

  // ---------------------------------------------------------------------------
  // Decompiler JARs
  // ---------------------------------------------------------------------------

  async lookupJar(id: 'jadx' | 'vineflower' | 'cfr'): Promise<Lookup> {
    const spec = JARS[id];
    const settingKey = `${id}Path` as const;
    const setting = this.settings()[settingKey]?.trim();
    if (setting) {
      const jar = (await isDirectory(setting)) ? await findJarIn(setting, spec.pattern) : (await isFile(setting)) ? setting : undefined;
      if (!jar) {
        return { found: false, reason: `"decompilator.${id}.path" is set to "${setting}", but no ${spec.name} JAR was found there.` };
      }
      return { found: true, tool: { id, name: spec.name, path: jar, version: jarVersion(jar), source: `setting decompilator.${id}.path`, managed: false } };
    }
    if (id === 'jadx') {
      // A JADX installed with a package manager: bin/jadx next to lib/jadx-<version>-all.jar.
      const launcher = await which('jadx', this.env, this.os);
      if (launcher) {
        const binDir = path.dirname(await fs.realpath(launcher).catch(() => launcher));
        for (const lib of [path.join(binDir, '..', 'lib'), path.join(binDir, '..', 'libexec', 'lib')]) {
          const jar = await findJarIn(lib, spec.pattern);
          if (jar) return { found: true, tool: { id, name: spec.name, path: jar, version: jarVersion(jar), source: 'PATH', managed: false } };
        }
      }
    }
    const m = await this.managed(id);
    if (m) return { found: true, tool: { id, name: spec.name, path: m.entry, version: m.version, source: 'downloaded', managed: true } };
    return this.missing(id, `${spec.name} is not installed. Decompilator can download it, or set "decompilator.${id}.path" to ${spec.howTo} (${spec.releasesUrl}).`);
  }

  // ---------------------------------------------------------------------------
  // wabt
  // ---------------------------------------------------------------------------

  async lookupWabt(): Promise<Lookup> {
    const decompile = this.exe('wasm-decompile');
    const tool = (exe: string, source: string, managed: boolean, version?: string): Lookup => ({
      found: true,
      tool: { id: 'wabt', name: 'WABT', path: exe, home: path.dirname(exe), version, source, managed },
    });
    const setting = this.settings().wabtPath?.trim();
    if (setting) {
      const candidates = (await isDirectory(setting)) ? [path.join(setting, decompile), path.join(setting, 'bin', decompile)] : [setting];
      for (const c of candidates) if (await isFile(c)) return tool(c, 'setting decompilator.wabt.path', false);
      return { found: false, reason: `"decompilator.wabt.path" is set to "${setting}", but ${decompile} was not found there.` };
    }
    const onPath = await which('wasm-decompile', this.env, this.os);
    if (onPath) return tool(onPath, 'PATH', false);
    const m = await this.managed('wabt');
    if (m) return tool(m.entry, 'downloaded', true, m.version);
    return this.missing('wabt', 'WABT (wasm-decompile) is not installed. Decompilator can download it, or set "decompilator.wabt.path" to its folder.');
  }

  // ---------------------------------------------------------------------------
  // .NET
  // ---------------------------------------------------------------------------

  async lookupIlspy(): Promise<Lookup> {
    const tool = (file: string, source: string, managed: boolean, version?: string): Lookup => ({
      found: true,
      tool: { id: 'ilspycmd', name: 'ilspycmd', path: file, version, source, managed },
    });
    const setting = this.settings().ilspycmdPath?.trim();
    if (setting) {
      const candidates = (await isDirectory(setting))
        ? [path.join(setting, this.exe('ilspycmd')), path.join(setting, 'ilspycmd.dll')]
        : [setting];
      for (const c of candidates) if (await isFile(c)) return tool(c, 'setting decompilator.ilspycmd.path', false);
      return { found: false, reason: `"decompilator.ilspycmd.path" is set to "${setting}", but ilspycmd was not found there.` };
    }
    const onPath = await which('ilspycmd', this.env, this.os);
    if (onPath) return tool(onPath, 'PATH', false);
    const m = await this.managed('ilspycmd');
    if (m) return tool(m.entry, 'downloaded', true, m.version);
    return this.missing('ilspycmd', 'ilspycmd is not installed. Decompilator can download it, or set "decompilator.ilspycmd.path".');
  }

  /** Whether the ilspycmd that was found (or would be downloaded) runs on the .NET runtime. */
  ilspyNeedsDotnet(ilspy: Lookup): boolean {
    return ilspy.found ? ilspy.tool.path.toLowerCase().endsWith('.dll') : ilspyNeedsDotnet(this.platform);
  }

  /** A `dotnet` host with a Microsoft.NETCore.App runtime of at least `min`. */
  async lookupDotnet(min: number = ILSPY_DOTNET_MIN): Promise<Lookup> {
    const exeName = this.exe('dotnet');
    const check = async (exe: string, source: string, managed: boolean): Promise<Lookup | undefined> => {
      if (!(await isFile(exe))) return undefined;
      const root = path.dirname(await fs.realpath(exe).catch(() => exe));
      const version = await suitableDotnet(root, min);
      if (!version) return undefined;
      return { found: true, tool: { id: 'dotnet', name: '.NET runtime', path: exe, home: root, version, source, managed } };
    };
    const setting = this.settings().dotnetPath?.trim();
    if (setting) {
      const exe = (await isDirectory(setting)) ? path.join(setting, exeName) : setting;
      const found = await check(exe, 'setting decompilator.dotnet.path', false);
      if (found) return found;
      return { found: false, reason: `"decompilator.dotnet.path" is set to "${setting}", but no .NET ${min} runtime was found there.` };
    }
    const root = this.env['DOTNET_ROOT'];
    const fromEnv = root ? await check(path.join(root, exeName), 'DOTNET_ROOT', false) : undefined;
    if (fromEnv) return fromEnv;
    const onPath = await which('dotnet', this.env, this.os);
    const fromPath = onPath ? await check(onPath, 'PATH', false) : undefined;
    if (fromPath) return fromPath;
    const m = await this.managed('dotnet-runtime');
    const fromManaged = m ? await check(m.entry, 'downloaded', true) : undefined;
    if (fromManaged) return fromManaged;
    return this.missing('dotnet-runtime', `The .NET ${min} runtime was not found. Decompilator can download it, or install .NET ${min} or newer.`);
  }

  // ---------------------------------------------------------------------------
  // Ghidra: the user's installation first, else the pinned download (after asking)
  // ---------------------------------------------------------------------------

  /** The lowest Java the Ghidra that would be used needs: the found one's, else the pinned download's. */
  ghidraJavaMin(ghidra: Lookup): number {
    if (ghidra.found) return ghidra.tool.javaMin ?? 21;
    return this.manager?.entry('ghidra')?.javaMin ?? 21;
  }

  async lookupGhidra(): Promise<Lookup> {
    const describe = async (home: string, source: string, managed = false): Promise<Lookup | undefined> => {
      const props = await readGhidraProperties(home);
      if (!props) return undefined;
      return {
        found: true,
        tool: {
          id: 'ghidra',
          name: 'Ghidra',
          path: home,
          home,
          version: props.version,
          source,
          managed,
          javaMin: props.javaMin,
        },
      };
    };
    const homeFrom = async (p: string): Promise<string | undefined> => {
      // The install folder, its support/ folder, or a launcher inside either.
      const start = (await isFile(p)) ? path.dirname(p) : p;
      for (const c of [start, path.dirname(start)]) {
        if (await isFile(path.join(c, 'Ghidra', 'application.properties'))) return c;
      }
      return undefined;
    };
    const setting = this.settings().ghidraPath?.trim();
    if (setting) {
      const home = await homeFrom(setting);
      const found = home ? await describe(home, 'setting decompilator.ghidra.path') : undefined;
      if (found) return found;
      return {
        found: false,
        reason: `"decompilator.ghidra.path" is set to "${setting}", but no Ghidra installation was found there. Point it at the folder that contains "ghidraRun".`,
      };
    }
    const envDir = this.env['GHIDRA_INSTALL_DIR'];
    if (envDir) {
      const home = await homeFrom(envDir);
      const found = home ? await describe(home, 'GHIDRA_INSTALL_DIR') : undefined;
      if (found) return found;
    }
    for (const launcher of ['ghidraRun', 'analyzeHeadless']) {
      const onPath = await which(launcher, this.env, this.os);
      if (!onPath) continue;
      const home = await homeFrom(await fs.realpath(onPath).catch(() => onPath));
      const found = home ? await describe(home, 'PATH') : undefined;
      if (found) return found;
    }
    const m = await this.managed('ghidra');
    const downloaded = m ? await describe(m.dir, 'downloaded', true) : undefined;
    if (downloaded) return downloaded;
    const pinned = this.manager?.downloadInfo('ghidra');
    const install =
      'install it from https://github.com/NationalSecurityAgency/ghidra/releases and set "decompilator.ghidra.path" to its folder (or GHIDRA_INSTALL_DIR)';
    const reason = pinned
      ? `Ghidra was not found. Decompilator can download Ghidra ${pinned.version} (${formatBytes(pinned.size)}, after asking), or ${install}.`
      : `Ghidra was not found. To use it, ${install}.`;
    return this.missing('ghidra', reason);
  }

  // ---------------------------------------------------------------------------
  // Command-line programs: 7-Zip, UPX, innounp, innoextract, lessmsi, pycdc
  // ---------------------------------------------------------------------------

  async lookupProgram(id: ProgramId): Promise<Lookup> {
    const spec = PROGRAMS[id];
    const tool = (file: string, source: string, managed: boolean, version?: string): Lookup => ({
      found: true,
      tool: { id, name: spec.name, path: file, home: path.dirname(file), version, source, managed },
    });
    const setting = this.settings()[spec.settingKey]?.trim();
    if (setting) {
      const candidates = (await isDirectory(setting))
        ? spec.names.flatMap((n) => [path.join(setting, this.exe(n)), path.join(setting, 'bin', this.exe(n))])
        : [setting];
      for (const c of candidates) if (await isFile(c)) return tool(c, `setting ${spec.settingName}`, false);
      return { found: false, reason: `"${spec.settingName}" is set to "${setting}", but ${spec.name} was not found there.` };
    }
    for (const n of spec.names) {
      const onPath = await which(n, this.env, this.os);
      if (onPath) return tool(onPath, 'PATH', false);
    }
    for (const c of spec.usual?.(this.env, this.os) ?? []) if (await isFile(c)) return tool(c, 'its usual install folder', false);
    const m = await this.managed(id);
    if (m) return tool(m.entry, 'downloaded', true, m.version);
    const reason = `${spec.name} is not installed.`;
    return this.manager?.downloadInfo(id) ? this.missing(id, `${reason} Decompilator can download it, or set "${spec.settingName}".`) : { found: false, reason: `${reason} ${spec.install}` };
  }

  // ---------------------------------------------------------------------------
  // Getting what is missing
  // ---------------------------------------------------------------------------

  /** True when every lookup is found or can be downloaded. */
  static ready(lookups: readonly Lookup[]): boolean {
    return lookups.every((l) => l.found || l.download !== undefined);
  }

  /** Downloads the lookups would need, without duplicates. */
  static pendingDownloads(lookups: readonly Lookup[]): DownloadInfo[] {
    const out: DownloadInfo[] = [];
    for (const l of lookups) if (!l.found && l.download && !out.some((d) => d.id === l.download?.id)) out.push(l.download);
    return out;
  }

  static describeDownloads(downloads: readonly DownloadInfo[]): string {
    return downloads.map((d) => `${d.name} ${d.version} (${formatBytes(d.size)})`).join(' and ');
  }

  /**
   * Turn lookups into tools, downloading what is missing after one confirmation for
   * all of them. Throws a UserError when something can be neither found nor downloaded,
   * and DownloadDeclinedError when the user says no.
   */
  async ensure(lookups: readonly Lookup[], opts: EnsureOptions): Promise<ResolvedTool[]> {
    for (const l of lookups) if (!l.found && !l.download) throw new UserError(l.reason);
    const pending = Toolbox.pendingDownloads(lookups);
    if (pending.length > 0) {
      if (!this.manager) throw new UserError('Downloading tools is not available here.');
      const confirm = this.opts.confirmDownload;
      if (!confirm || !(await confirm({ downloads: pending, purpose: opts.purpose }))) throw new DownloadDeclinedError(pending);
      for (const d of pending) {
        opts.progress?.report({ message: `downloading ${d.name} ${d.version}…` });
        await this.manager.install(d.id, { signal: opts.signal, onProgress: (message) => opts.progress?.report({ message }) });
      }
    }
    const out: ResolvedTool[] = [];
    for (const l of lookups) {
      if (l.found) {
        out.push(l.tool);
        continue;
      }
      const id = l.download?.id ?? '';
      const resolved = await this.fromManaged(id);
      if (!resolved) throw new UserError(`${l.download?.name ?? id} was downloaded but cannot be used.`);
      out.push(resolved);
    }
    return out;
  }

  /** The tool a managed install provides. */
  private async fromManaged(id: string): Promise<ResolvedTool | undefined> {
    const m = await this.managed(id);
    if (!m) return undefined;
    switch (id) {
      case 'temurin-jre':
      case 'temurin-jdk': {
        const info = await inspectJava(m.entry, this.os);
        if (!info) return undefined;
        return { id: 'java', name: 'Java', path: info.java, home: info.home, version: info.version, source: 'downloaded', managed: true, java: info };
      }
      case 'dotnet-runtime':
        return { id: 'dotnet', name: '.NET runtime', path: m.entry, home: m.dir, version: m.version, source: 'downloaded', managed: true };
      case 'wabt':
        return { id: 'wabt', name: 'WABT', path: m.entry, home: path.dirname(m.entry), version: m.version, source: 'downloaded', managed: true };
      case 'ghidra': {
        const props = await readGhidraProperties(m.dir);
        if (!props) return undefined;
        return { id: 'ghidra', name: 'Ghidra', path: m.dir, home: m.dir, version: props.version, source: 'downloaded', managed: true, javaMin: props.javaMin };
      }
      default: {
        const name = id in JARS ? JARS[id as keyof typeof JARS].name : id in PROGRAMS ? PROGRAMS[id as ProgramId].name : (this.manager?.entry(id)?.name ?? id);
        return { id, name, path: m.entry, home: path.dirname(m.entry), version: m.version, source: 'downloaded', managed: true };
      }
    }
  }

  log(message: string): void {
    this.logger.debug(message);
  }
}

interface JarSpec {
  name: string;
  pattern: RegExp;
  releasesUrl: string;
  howTo: string;
}

const JARS: Record<'jadx' | 'vineflower' | 'cfr', JarSpec> = {
  jadx: {
    name: 'JADX',
    pattern: /^jadx-\d[\w.-]*-all\.jar$|^jadx-\d[\w.-]*\.jar$/i,
    releasesUrl: 'https://github.com/skylot/jadx/releases',
    howTo: 'an unzipped jadx-<version>.zip release folder',
  },
  vineflower: {
    name: 'Vineflower',
    pattern: /^vineflower(?!.*-(sources|javadoc)\.jar$).*\.jar$/i,
    releasesUrl: 'https://github.com/Vineflower/vineflower/releases',
    howTo: 'a vineflower-<version>.jar',
  },
  cfr: {
    name: 'CFR',
    pattern: /^cfr(?!.*-(sources|javadoc)\.jar$).*\.jar$/i,
    releasesUrl: 'https://github.com/leibnitz27/cfr/releases',
    howTo: 'a cfr-<version>.jar',
  },
};

async function findJarIn(dir: string, pattern: RegExp): Promise<string | undefined> {
  for (const sub of ['', 'lib']) {
    const folder = path.join(dir, sub);
    let names: string[];
    try {
      names = await fs.readdir(folder);
    } catch {
      continue;
    }
    const jars = names.filter((n) => pattern.test(n) && !/gui/i.test(n)).sort().reverse();
    for (const jar of jars) {
      const full = path.join(folder, jar);
      if (await isFile(full)) return full;
    }
  }
  return undefined;
}

function jarVersion(jar: string): string | undefined {
  return /-(\d+(?:\.\d+)+)/.exec(path.basename(jar))?.[1];
}

/** Ghidra's version and the lowest Java it accepts, from Ghidra/application.properties. */
export async function readGhidraProperties(home: string): Promise<{ version: string | undefined; javaMin: number } | undefined> {
  let text: string;
  try {
    text = await fs.readFile(path.join(home, 'Ghidra', 'application.properties'), 'utf8');
  } catch {
    return undefined;
  }
  const version = /^application\.version=(.+)$/m.exec(text)?.[1]?.trim();
  const javaMin = Number(/^application\.java\.min=(\d+)/m.exec(text)?.[1] ?? 21);
  return { version, javaMin: Number.isFinite(javaMin) && javaMin > 0 ? javaMin : 21 };
}
