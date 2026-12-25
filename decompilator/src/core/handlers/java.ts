import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Availability, ChildRequest, ExternalTool, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome, ToolInfo } from '../types.js';
import { runProcess, describeRunFailure } from '../process/run.js';
import { DECOMPILER_JAVA_MIN, type Lookup, type ResolvedTool } from '../toolchain/toolbox.js';
import { readZipEntry, extractZip } from '../archive/zipExtract.js';
import { classFileName } from '../detect/classfile.js';
import { availabilityOf, exists, extensionForFormat, findFirst, hasAnyFile, lineSplitter, stageInput, toolInfo } from './common.js';

/**
 * Java decompilers, run as `java <options> -cp <jar> <main class> <args>` with Java
 * from the toolbox (the user's Java 17+, or a downloaded Temurin JRE). The JAR comes
 * from the toolbox as well (a setting, PATH for JADX, or a pinned download).
 *
 * A `.class` file inside its package folders is decompiled together with its
 * nested classes (Foo$Bar.class, Foo$1.class), so they appear inside Foo.java.
 */

type JarId = 'jadx' | 'vineflower' | 'cfr';

export interface StagedInput {
  /** Files or folders to hand to the tool. */
  inputs: string[];
  /** Root folder of the staged package tree (for tools that take a folder). */
  root?: string | undefined;
  /** For a class file: the expected source path of its top-level class, "/" separated. */
  primaryHint?: string | undefined;
  note?: string | undefined;
}

abstract class JavaToolHandler implements Handler {
  abstract readonly id: string;
  abstract readonly displayName: string;
  abstract readonly formats: readonly string[];
  abstract readonly priority: number;
  abstract readonly externalTool: ExternalTool;
  protected abstract readonly jarId: JarId;
  protected abstract readonly toolName: string;
  protected abstract readonly mainClass: string;
  /** Folder inside the output where sources land ("" or "sources"). */
  protected readonly sourcesPrefix: string = '';

  protected abstract toolArgs(staged: StagedInput, outDir: string, java: ResolvedTool): string[];

  protected parseProgress(_line: string): string | undefined {
    return undefined;
  }

  /** Hook for tools whose output needs reshaping. */
  protected async postProcess(_ctx: HandlerContext): Promise<string[]> {
    return [];
  }

  protected jvmOptions(_java: ResolvedTool, ctx: HandlerContext): string[] {
    return ['-Djava.awt.headless=true', '-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8', `-Djava.io.tmpdir=${ctx.tempDir}`, '-XX:+IgnoreUnrecognizedVMOptions'];
  }

  private lookups(env: HandlerEnvironment): Promise<Lookup[]> {
    return Promise.all([env.toolbox.lookupJava(DECOMPILER_JAVA_MIN), env.toolbox.lookupJar(this.jarId)]);
  }

  async available(env: HandlerEnvironment): Promise<Availability> {
    const lookups = await this.lookups(env);
    const jar = lookups[1];
    return availabilityOf(lookups, jar?.found ? toolInfo(jar.tool, this.toolName) : { name: this.toolName, version: jar && !jar.found ? jar.download?.version : undefined });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const { toolbox, logger, processTimeoutMs } = ctx.env;
    const [java, jar] = await toolbox.ensure(await this.lookups(ctx.env), {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `decompile "${ctx.input.name}" with ${this.toolName}`,
    });
    if (!java || !jar) return { ok: false, message: `${this.toolName} or Java could not be set up.` };
    const tool: ToolInfo = toolInfo(jar, this.toolName);
    logger.info(`${this.toolName} ${jar.version ?? ''} (${jar.source}) on Java ${java.version ?? '?'} (${java.source})`);

    const staged = await this.stage(ctx);
    const args = [...this.jvmOptions(java, ctx), '-cp', jar.path, this.mainClass, ...this.toolArgs(staged, ctx.outDir, java)];
    ctx.progress.report({ message: `${this.toolName}: starting…` });
    const onText = lineSplitter((line) => {
      const msg = this.parseProgress(line);
      if (msg) ctx.progress.report({ message: `${this.toolName}: ${msg}` });
      else if (line.trim()) logger.trace(`${this.toolName}: ${line}`);
    });
    const r = await runProcess(java.path, {
      args,
      cwd: ctx.tempDir,
      timeoutMs: processTimeoutMs,
      signal: ctx.signal,
      onStdout: onText,
      onStderr: onText,
      logger,
    });
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };

    const warnings = await this.postProcess(ctx);
    if (staged.note) warnings.unshift(staged.note);
    if (!(await hasAnyFile(ctx.outDir))) {
      return { ok: false, message: describeRunFailure(r, this.toolName, processTimeoutMs), tool };
    }
    if (!r.ok) {
      warnings.push(
        r.timedOut
          ? `${this.toolName} ran out of time; the output is incomplete.`
          : `${this.toolName} exited with code ${r.exitCode ?? '?'}; some classes may be missing or incomplete.`,
      );
    }
    const primary = await this.pickPrimary(ctx, staged);
    return { ok: true, primary, language: primary?.endsWith('.java') ? 'java' : undefined, warnings, tool, children: this.childRequest(ctx) };
  }

  /** Output folders a layered run should look through (none: the output is source). */
  protected childRequest(_ctx: HandlerContext): ChildRequest | undefined {
    return undefined;
  }

  /**
   * Copy the input to the temp folder under a safe name. A class file that sits in
   * its package folders brings its nested classes along.
   */
  protected async stage(ctx: HandlerContext): Promise<StagedInput> {
    if (ctx.format.id === 'java-class') {
      const together = await stageClassWithSiblings(ctx);
      if (together) return together;
    }
    const staged = await stageInput(ctx, extensionForFormat(ctx.format.id, ctx.input.name));
    return { inputs: [staged] };
  }

  /** The Main-Class from the JAR manifest when its source exists, else the first .java file. */
  protected async pickPrimary(ctx: HandlerContext, staged: StagedInput): Promise<string | undefined> {
    const prefix = this.sourcesPrefix ? `${this.sourcesPrefix}/` : '';
    if (staged.primaryHint) {
      const rel = `${prefix}${staged.primaryHint}`;
      if (await exists(path.join(ctx.outDir, ...rel.split('/')))) return rel;
      const flat = `${prefix}${path.posix.basename(staged.primaryHint)}`;
      if (await exists(path.join(ctx.outDir, ...flat.split('/')))) return flat;
    }
    const input = staged.inputs[0];
    if (input && (ctx.format.id === 'java-jar' || ctx.format.id === 'java-war')) {
      const mf = await readZipEntry(input, 'META-INF/MANIFEST.MF', 256 * 1024);
      const main = mf ? manifestMainClass(Buffer.from(mf).toString('utf8')) : undefined;
      if (main) {
        const rel = `${prefix}${main.replace(/\./g, '/')}.java`;
        if (await exists(path.join(ctx.outDir, ...rel.split('/')))) return rel;
      }
    }
    return findFirst(ctx.outDir, (rel) => rel.endsWith('.java') && rel.startsWith(prefix));
  }
}

/** Read Main-Class from a JAR manifest (handles 72-byte continuation lines). */
export function manifestMainClass(text: string): string | undefined {
  const joined = text.replace(/\r?\n /g, '');
  const m = /^Main-Class:\s*(\S+)\s*$/m.exec(joined);
  const value = m?.[1];
  return value && /^[\w$.]+$/.test(value) ? value : undefined;
}

/**
 * When a class file sits in folders that match its package (com/example/Foo.class
 * for class com.example.Foo), stage its top-level class and every nested class next
 * to it into `<temp>/in/com/example/`. Returns undefined when that does not apply.
 */
export async function stageClassWithSiblings(ctx: HandlerContext): Promise<StagedInput | undefined> {
  let bytes: Buffer;
  try {
    const handle = await fs.open(ctx.input.path, 'r');
    try {
      const size = Math.min((await handle.stat()).size, 4 * 1024 * 1024);
      bytes = Buffer.alloc(size);
      await handle.read(bytes, 0, size, 0);
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
  const internal = classFileName(bytes);
  if (!internal) return undefined;
  const parts = internal.split('/');
  const simple = parts[parts.length - 1] ?? '';
  const pkg = parts.slice(0, -1);
  if (!parts.every((p) => /^[^\\/:*?"<>|]+$/.test(p) && !p.includes('\u0000') && p !== '.' && p !== '..')) return undefined;

  // The file must be named after its class and sit in its package folders.
  const dir = path.dirname(ctx.input.path);
  if (path.basename(ctx.input.path) !== `${simple}.class`) return undefined;
  const dirParts = path.resolve(dir).split(path.sep);
  const tail = dirParts.slice(dirParts.length - pkg.length);
  if (pkg.length > 0 && tail.join('/') !== pkg.join('/')) return undefined;

  const top = simple.split('$')[0] || simple;
  const topExists = await exists(path.join(dir, `${top}.class`));
  const outer = topExists ? top : simple;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return undefined;
  }
  const members = names.filter((n) => n === `${outer}.class` || (n.startsWith(`${outer}$`) && n.endsWith('.class'))).slice(0, 5000);
  if (members.length === 0) return undefined;

  const root = path.join(ctx.tempDir, 'in');
  const target = path.join(root, ...pkg);
  await fs.mkdir(target, { recursive: true });
  const inputs: string[] = [];
  for (const n of members) {
    const dest = path.join(target, n);
    await fs.copyFile(path.join(dir, n), dest, fsConstants.COPYFILE_FICLONE);
    inputs.push(dest);
  }
  const outerFile = path.join(target, `${outer}.class`);
  inputs.sort((a, b) => (a === outerFile ? -1 : b === outerFile ? 1 : a.localeCompare(b)));
  const nested = members.length - 1;
  const note =
    outer !== simple
      ? `${simple}.class is nested in ${outer}; decompiled ${outer} with its ${nested} nested class file(s).`
      : nested > 0
        ? `Decompiled together with ${nested} nested class file(s) found next to it.`
        : undefined;
  return { inputs, root, primaryHint: `${[...pkg, outer].join('/')}.java`, note };
}

function threads(): string {
  return String(Math.max(2, Math.min(8, os.cpus().length)));
}

export class JadxHandler extends JavaToolHandler {
  readonly id: string = 'android-jadx';
  readonly displayName: string = 'JADX (Android and Java decompiler)';
  readonly formats = ['android-apk', 'android-aab', 'dex', 'java-jar', 'java-class'];
  readonly priority: number = 100;
  /** For plain Java, Vineflower (90) and CFR (80) usually read better; JADX comes after Vineflower. */
  readonly formatPriority: Readonly<Record<string, number>> = { 'java-jar': 85, 'java-class': 85 };
  readonly externalTool = { id: 'jadx', name: 'JADX' };
  protected readonly jarId = 'jadx' as const;
  protected readonly toolName = 'JADX';
  protected readonly mainClass = 'jadx.cli.JadxCLI';
  protected override readonly sourcesPrefix = 'sources';

  protected override jvmOptions(java: ResolvedTool, ctx: HandlerContext): string[] {
    // The options of JADX's own launcher (jadx-cli/build.gradle.kts, 1.5.7).
    const opts = [...super.jvmOptions(java, ctx), '-Xms256M', '-XX:MaxRAMPercentage=70.0', '-Djdk.util.zip.disableZip64ExtraFieldValidation=true'];
    if ((java.java?.major ?? 0) >= 22) opts.push('--enable-native-access=ALL-UNNAMED');
    return opts;
  }

  protected toolArgs(staged: StagedInput, outDir: string): string[] {
    return ['-d', outDir, '-j', threads(), '--show-bad-code', '--log-level', 'progress', ...staged.inputs];
  }

  protected override parseProgress(line: string): string | undefined {
    const m = /(\d+)\s*of\s*(\d+)\s*\((\d+)%\)/.exec(line) ?? /\b(\d{1,3})%/.exec(line);
    return m ? `decompiling… ${m[3] ?? m[1]}%` : undefined;
  }

  /** An app's native libraries and assets (JavaScript bundles, other runtimes' code). */
  protected override childRequest(ctx: HandlerContext): ChildRequest | undefined {
    if (ctx.format.id !== 'android-apk' && ctx.format.id !== 'android-aab') return undefined;
    return { scan: ['resources/lib', 'resources/assets', 'resources/res/raw', 'resources/base/lib', 'resources/base/assets'] };
  }

  protected override async pickPrimary(ctx: HandlerContext, staged: StagedInput): Promise<string | undefined> {
    if (ctx.format.id === 'android-apk' || ctx.format.id === 'android-aab') {
      for (const rel of ['resources/AndroidManifest.xml', 'resources/base/manifest/AndroidManifest.xml']) {
        if (await exists(path.join(ctx.outDir, ...rel.split('/')))) return rel;
      }
    }
    return super.pickPrimary(ctx, staged);
  }
}

export class VineflowerHandler extends JavaToolHandler {
  readonly id = 'java-vineflower';
  readonly displayName = 'Vineflower (Java decompiler)';
  readonly formats = ['java-jar', 'java-war', 'java-class'];
  readonly priority = 90;
  readonly externalTool = { id: 'vineflower', name: 'Vineflower' };
  protected readonly jarId = 'vineflower' as const;
  protected readonly toolName = 'Vineflower';
  protected readonly mainClass = 'org.jetbrains.java.decompiler.main.decompiler.ConsoleDecompiler';

  protected toolArgs(staged: StagedInput, outDir: string): string[] {
    // `--folder` always writes .java files into folders, also for a JAR (1.12.0 ConsoleDecompiler).
    const sources = staged.root ? [staged.root] : staged.inputs;
    return ['--folder', `--thread-count=${threads()}`, '--decompile-generics=1', ...sources, outDir];
  }

  protected override parseProgress(line: string): string | undefined {
    const m = /Decompiling class (\S+)/.exec(line);
    return m ? `decompiling ${m[1]?.replace(/\//g, '.')}` : undefined;
  }

  /** Older Vineflower versions (from a setting) may write a JAR of sources for a JAR; unpack it. */
  protected override async postProcess(ctx: HandlerContext): Promise<string[]> {
    const names = await fs.readdir(ctx.outDir).catch(() => [] as string[]);
    const archives = names.filter((n) => /\.(jar|war|zip)$/i.test(n));
    if (names.length !== 1 || archives.length !== 1) return [];
    const archive = path.join(ctx.outDir, archives[0] as string);
    const moved = path.join(ctx.tempDir, 'vineflower-output.zip');
    await fs.rename(archive, moved);
    const result = await extractZip(moved, ctx.outDir, { signal: ctx.signal });
    return result.warnings;
  }
}

export class CfrHandler extends JavaToolHandler {
  readonly id = 'java-cfr';
  readonly displayName = 'CFR (Java decompiler)';
  readonly formats = ['java-jar', 'java-war', 'java-class'];
  readonly priority = 80;
  readonly externalTool = { id: 'cfr', name: 'CFR' };
  protected readonly jarId = 'cfr' as const;
  protected readonly toolName = 'CFR';
  protected readonly mainClass = 'org.benf.cfr.reader.Main';

  protected toolArgs(staged: StagedInput, outDir: string): string[] {
    // CFR renames classes that differ only in case when the file system ignores case.
    const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
    return [...staged.inputs, '--outputdir', outDir, '--silent', 'true', '--caseinsensitivefs', String(caseInsensitive)];
  }

  protected override parseProgress(line: string): string | undefined {
    const m = /^Processing (\S+)/.exec(line);
    return m ? `decompiling ${m[1]}` : undefined;
  }
}
