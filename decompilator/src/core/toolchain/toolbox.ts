import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isDirectory, isFile, which } from '../process/which.js';
import { runProcess } from '../process/run.js';

/**
 * Where handlers get their external tools from.
 *
 * Java and Ghidra: the user's setting, then the conventional environment variable
 * (JAVA_HOME, GHIDRA_INSTALL_DIR), then PATH.
 * Decompiler JARs (JADX, Vineflower, CFR): `<toolchainDir>/<id>/` or its `lib/`,
 * where the downloader will put them in the next milestone; today the user unzips
 * or copies a release there.
 */

export interface ToolSettings {
  javaPath?: string | undefined;
  ghidraPath?: string | undefined;
}

export type ToolLookup =
  | { found: true; path: string; source: string; version?: string | undefined; home?: string | undefined }
  | { found: false; reason: string };

export interface JarSpec {
  id: string;
  name: string;
  /** File-name pattern of the JAR inside `<toolchainDir>/<id>/` (searched in the folder and in `lib/`). */
  pattern: RegExp;
  releasesUrl: string;
  /** What the user should unzip or drop into the folder. */
  howTo: string;
}

export class Toolbox {
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;

  constructor(
    readonly toolchainDir: string,
    private readonly settings: () => ToolSettings,
    opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
  ) {
    this.env = opts.env ?? process.env;
    this.platform = opts.platform ?? process.platform;
  }

  toolDir(id: string): string {
    return path.join(this.toolchainDir, id);
  }

  private exe(name: string): string {
    return this.platform === 'win32' ? `${name}.exe` : name;
  }

  async findJava(): Promise<ToolLookup> {
    const setting = this.settings().javaPath?.trim();
    if (setting) {
      const candidate = (await isDirectory(setting)) ? path.join(setting, 'bin', this.exe('java')) : setting;
      if (await isFile(candidate)) return { found: true, path: candidate, source: 'setting decompilator.java.path' };
      return { found: false, reason: `"decompilator.java.path" is set to "${setting}", but no Java program was found there.` };
    }
    const javaHome = this.env['JAVA_HOME'];
    if (javaHome) {
      const candidate = path.join(javaHome, 'bin', this.exe('java'));
      if (await isFile(candidate)) return { found: true, path: candidate, source: 'JAVA_HOME' };
    }
    const onPath = await which('java', this.env, this.platform);
    if (onPath) {
      // macOS ships a /usr/bin/java stub that only asks you to install Java.
      if (this.platform === 'darwin' && onPath === '/usr/bin/java') {
        const probe = await runProcess('/usr/libexec/java_home', { timeoutMs: 10_000 });
        if (!probe.ok) {
          return { found: false, reason: 'Java is not installed (macOS has only its placeholder /usr/bin/java). Install Java 17 or newer, for example Eclipse Temurin.' };
        }
      }
      return { found: true, path: onPath, source: 'PATH' };
    }
    return {
      found: false,
      reason: 'Java was not found. Install Java 17 or newer (for example Eclipse Temurin), or set "decompilator.java.path".',
    };
  }

  async findJar(spec: JarSpec): Promise<ToolLookup> {
    const dir = this.toolDir(spec.id);
    for (const sub of ['', 'lib']) {
      const folder = path.join(dir, sub);
      let names: string[];
      try {
        names = await fs.readdir(folder);
      } catch {
        continue;
      }
      const jars = names.filter((n) => spec.pattern.test(n)).sort().reverse();
      for (const jar of jars) {
        const full = path.join(folder, jar);
        if (await isFile(full)) {
          return { found: true, path: full, source: folder, version: /-(\d+(?:\.\d+)+)/.exec(jar)?.[1] };
        }
      }
    }
    return {
      found: false,
      reason: `${spec.name} is not installed. ${spec.howTo} from ${spec.releasesUrl} into "${dir}". (Automatic download is planned.)`,
    };
  }

  /** Ghidra's analyzeHeadless launcher. */
  async findGhidra(): Promise<ToolLookup> {
    const launcher = this.platform === 'win32' ? 'analyzeHeadless.bat' : 'analyzeHeadless';
    const fromInstallDir = async (dir: string): Promise<string | undefined> => {
      for (const c of [path.join(dir, 'support', launcher), path.join(dir, launcher)]) {
        if (await isFile(c)) return c;
      }
      return undefined;
    };
    const describe = async (p: string, source: string): Promise<ToolLookup> => {
      const home = path.basename(path.dirname(p)).toLowerCase() === 'support' ? path.dirname(path.dirname(p)) : path.dirname(p);
      return { found: true, path: p, source, home, version: await ghidraVersion(home) };
    };

    const setting = this.settings().ghidraPath?.trim();
    if (setting) {
      const found = (await isDirectory(setting)) ? await fromInstallDir(setting) : (await isFile(setting)) ? setting : undefined;
      if (found) return describe(found, 'setting decompilator.ghidra.path');
      return {
        found: false,
        reason: `"decompilator.ghidra.path" is set to "${setting}", but ${launcher} was not found there. Point it at your Ghidra folder or at support/${launcher}.`,
      };
    }
    const envDir = this.env['GHIDRA_INSTALL_DIR'];
    if (envDir) {
      const found = await fromInstallDir(envDir);
      if (found) return describe(found, 'GHIDRA_INSTALL_DIR');
    }
    const direct = await which('analyzeHeadless', this.env, this.platform);
    if (direct) return describe(direct, 'PATH');
    const ghidraRun = await which('ghidraRun', this.env, this.platform);
    if (ghidraRun) {
      const found = await fromInstallDir(path.dirname(await fs.realpath(ghidraRun).catch(() => ghidraRun)));
      if (found) return describe(found, 'PATH (ghidraRun)');
    }
    return {
      found: false,
      reason: `Ghidra was not found. Install it from https://ghidra-sre.org, then set "decompilator.ghidra.path" to its folder (or set GHIDRA_INSTALL_DIR).`,
    };
  }
}

async function ghidraVersion(home: string): Promise<string | undefined> {
  try {
    const props = await fs.readFile(path.join(home, 'Ghidra', 'application.properties'), 'utf8');
    return /^application\.version=(.+)$/m.exec(props)?.[1]?.trim();
  } catch {
    return undefined;
  }
}

export const JADX: JarSpec = {
  id: 'jadx',
  name: 'JADX',
  pattern: /^jadx(?!-gui).*\.jar$/i,
  releasesUrl: 'https://github.com/skylot/jadx/releases',
  howTo: 'Unzip a jadx-<version>.zip release',
};

export const VINEFLOWER: JarSpec = {
  id: 'vineflower',
  name: 'Vineflower',
  pattern: /^vineflower.*\.jar$/i,
  releasesUrl: 'https://github.com/Vineflower/vineflower/releases',
  howTo: 'Put vineflower-<version>.jar',
};

export const CFR: JarSpec = {
  id: 'cfr',
  name: 'CFR',
  pattern: /^cfr.*\.jar$/i,
  releasesUrl: 'https://github.com/leibnitz27/cfr/releases',
  howTo: 'Put cfr-<version>.jar',
};
