import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { runProcess } from '../process/run.js';

/** Facts about one Java installation. */
export interface JavaInfo {
  /** The java program (real path). */
  java: string;
  /** JAVA_HOME of that program. */
  home: string;
  /** Feature version: 8, 17, 21, 25... */
  major: number;
  version: string;
  /** True when it can compile Java (has the jdk.compiler module or javac). */
  isJdk: boolean;
}

/** "1.8.0_392" -> 8, "21.0.5" -> 21, "25" -> 25. */
export function javaMajor(version: string): number | undefined {
  const m = /^(\d+)(?:\.(\d+))?/.exec(version.trim());
  if (!m) return undefined;
  const first = Number(m[1]);
  if (first === 1 && m[2] !== undefined) return Number(m[2]);
  return Number.isFinite(first) && first > 0 ? first : undefined;
}

/** Values from a JDK `release` file (KEY="value" lines). */
export function parseReleaseFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z_][A-Z0-9_]*)=(?:"(.*)"|(.*))$/.exec(line.trim());
    if (m?.[1]) out[m[1]] = (m[2] ?? m[3] ?? '').trim();
  }
  return out;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

const cache = new Map<string, Promise<JavaInfo | undefined>>();

/** Read a Java's version without starting it when its `release` file is there. Cached per program. */
export function inspectJava(javaExe: string, platform: NodeJS.Platform = process.platform): Promise<JavaInfo | undefined> {
  const key = path.resolve(javaExe);
  let hit = cache.get(key);
  if (!hit) {
    hit = inspectUncached(key, platform);
    cache.set(key, hit);
    // A failed or missing Java may be installed later in this session; do not keep that answer.
    void hit.then((r) => {
      if (!r) cache.delete(key);
    });
  }
  return hit;
}

/** Forget what was learned about Java programs (after the user installs or removes one). */
export function forgetJavaInfo(): void {
  cache.clear();
}

async function inspectUncached(javaExe: string, platform: NodeJS.Platform): Promise<JavaInfo | undefined> {
  let real: string;
  try {
    real = await fs.realpath(javaExe);
  } catch {
    return undefined;
  }
  const javac = platform === 'win32' ? 'javac.exe' : 'javac';
  const home = path.dirname(path.dirname(real));
  try {
    const release = parseReleaseFile(await fs.readFile(path.join(home, 'release'), 'utf8'));
    const version = release['JAVA_VERSION'];
    const major = version ? javaMajor(version) : undefined;
    if (version && major) {
      const modules = release['MODULES'];
      const isJdk = modules ? modules.split(/\s+/).includes('jdk.compiler') : await exists(path.join(home, 'bin', javac));
      return { java: real, home, major, version, isJdk };
    }
  } catch {
    // no release file: ask the program
  }
  const r = await runProcess(real, { args: ['-XshowSettings:properties', '-version'], timeoutMs: 20_000 });
  const text = `${r.stderr}\n${r.stdout}`;
  const version = /^\s*java\.version = (.+)$/m.exec(text)?.[1]?.trim() ?? /version "([^"]+)"/.exec(text)?.[1];
  const major = version ? javaMajor(version) : undefined;
  if (!version || !major) return undefined;
  const javaHome = /^\s*java\.home = (.+)$/m.exec(text)?.[1]?.trim() ?? home;
  return { java: real, home: javaHome, major, version, isJdk: await exists(path.join(javaHome, 'bin', javac)) };
}

/** Versions of Microsoft.NETCore.App under a .NET root ("10.0.16", ...), highest first. */
export async function dotnetRuntimeVersions(dotnetRoot: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(path.join(dotnetRoot, 'shared', 'Microsoft.NETCore.App'));
  } catch {
    return [];
  }
  const parse = (v: string): number[] => v.split(/[.-]/).slice(0, 3).map((n) => Number(n) || 0);
  return names
    .filter((n) => /^\d+\.\d+\.\d+/.test(n))
    .sort((a, b) => {
      const x = parse(a);
      const y = parse(b);
      for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
      return 0;
    });
}

/** The highest .NET runtime at or above `minMajor`, if any. */
export async function suitableDotnet(dotnetRoot: string, minMajor: number): Promise<string | undefined> {
  return (await dotnetRuntimeVersions(dotnetRoot)).find((v) => Number(v.split('.')[0]) >= minMajor);
}
