import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Availability, ExternalTool, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome, ToolInfo } from '../types.js';
import { runProcess, describeRunFailure } from '../process/run.js';
import { CFR, JADX, VINEFLOWER, type JarSpec } from '../toolchain/toolbox.js';
import { readZipEntry, extractZip } from '../archive/zipExtract.js';
import { exists, extensionForFormat, findFirst, hasAnyFile, stageInput } from './common.js';

/**
 * Java decompilers run as `java [-cp jar main | -jar jar] <args>`.
 * `available()` checks both Java and the tool's JAR, so the dispatcher can fall back
 * to the next handler instead of failing.
 */
abstract class JavaToolHandler implements Handler {
  abstract readonly id: string;
  abstract readonly displayName: string;
  abstract readonly formats: readonly string[];
  abstract readonly priority: number;
  abstract readonly externalTool: ExternalTool;
  protected abstract readonly jar: JarSpec;
  /** Main class to run with -cp, or undefined for `-jar`. */
  protected readonly mainClass: string | undefined = undefined;
  /** Folder inside the output where sources land ("" or "sources"). */
  protected readonly sourcesPrefix: string = '';

  protected abstract toolArgs(input: string, outDir: string): string[];

  protected parseProgress(_line: string): string | undefined {
    return undefined;
  }

  /** Hook for tools that need their output reshaped (Vineflower can write a JAR of sources). */
  protected async postProcess(_ctx: HandlerContext): Promise<string[]> {
    return [];
  }

  async available(env: HandlerEnvironment): Promise<Availability> {
    const [java, jar] = await Promise.all([env.toolbox.findJava(), env.toolbox.findJar(this.jar)]);
    if (!java.found) return { available: false, reason: java.reason };
    if (!jar.found) return { available: false, reason: jar.reason };
    return { available: true, tool: { name: this.jar.name, version: jar.version, path: jar.path } };
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const { toolbox, logger, processTimeoutMs } = ctx.env;
    const java = await toolbox.findJava();
    if (!java.found) return { ok: false, message: java.reason };
    const jar = await toolbox.findJar(this.jar);
    if (!jar.found) return { ok: false, message: jar.reason };
    const tool: ToolInfo = { name: this.jar.name, version: jar.version, path: jar.path };

    const staged = await stageInput(ctx, extensionForFormat(ctx.format.id, ctx.input.name));
    const launch = this.mainClass ? ['-cp', jar.path, this.mainClass] : ['-jar', jar.path];
    const args = ['-Djava.awt.headless=true', '-Dfile.encoding=UTF-8', ...launch, ...this.toolArgs(staged, ctx.outDir)];
    ctx.progress.report({ message: `${this.jar.name}: starting…` });

    let buffered = '';
    const onText = (text: string): void => {
      buffered += text;
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? '';
      for (const line of lines) {
        const msg = this.parseProgress(line);
        if (msg) ctx.progress.report({ message: `${this.jar.name}: ${msg}` });
        else if (line.trim()) logger.trace(`${this.jar.name}: ${line}`);
      }
    };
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
    if (!(await hasAnyFile(ctx.outDir))) {
      return { ok: false, message: describeRunFailure(r, this.jar.name, processTimeoutMs), tool };
    }
    if (!r.ok) {
      warnings.push(
        r.timedOut
          ? `${this.jar.name} ran out of time; the output is incomplete.`
          : `${this.jar.name} exited with code ${r.exitCode ?? '?'}; some classes may be missing or incomplete.`,
      );
    }
    const primary = await this.pickPrimary(ctx, staged);
    return { ok: true, primary, language: primary?.endsWith('.java') ? 'java' : undefined, warnings, tool };
  }

  /** The Main-Class from the JAR manifest when its source exists, else the first .java file. */
  protected async pickPrimary(ctx: HandlerContext, staged: string): Promise<string | undefined> {
    const prefix = this.sourcesPrefix ? `${this.sourcesPrefix}/` : '';
    if (ctx.format.id === 'java-jar' || ctx.format.id === 'java-war') {
      const mf = await readZipEntry(staged, 'META-INF/MANIFEST.MF', 256 * 1024);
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

function threads(): string {
  return String(Math.max(2, Math.min(8, os.cpus().length)));
}

export class JadxHandler extends JavaToolHandler {
  readonly id = 'android-jadx';
  readonly displayName = 'JADX (Android and Java decompiler)';
  readonly formats = ['android-apk', 'android-aab', 'dex', 'java-jar', 'java-class'];
  readonly priority = 100;
  /** For plain Java, Vineflower (90) and CFR (80) usually read better; JADX comes after Vineflower. */
  readonly formatPriority = { 'java-jar': 85, 'java-class': 85 };
  readonly externalTool = { id: 'jadx', name: 'JADX' };
  protected readonly jar = JADX;
  protected override readonly mainClass = 'jadx.cli.JadxCLI';
  protected override readonly sourcesPrefix = 'sources';

  protected toolArgs(input: string, outDir: string): string[] {
    return ['-d', outDir, '-j', threads(), '--show-bad-code', input];
  }

  protected override parseProgress(line: string): string | undefined {
    const m = /(\d+)\s*of\s*(\d+)\s*\((\d+)%\)/.exec(line) ?? /\b(\d{1,3})%/.exec(line);
    return m ? `decompiling… ${m[3] ?? m[1]}%` : undefined;
  }

  protected override async pickPrimary(ctx: HandlerContext, staged: string): Promise<string | undefined> {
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
  protected readonly jar = VINEFLOWER;

  protected toolArgs(input: string, outDir: string): string[] {
    return [`--thread-count=${threads()}`, '--decompile-generics', input, outDir];
  }

  /** Given a JAR, some versions write a JAR of sources into the folder; unpack it. */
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
  protected readonly jar = CFR;

  protected toolArgs(input: string, outDir: string): string[] {
    return [input, '--outputdir', outDir, '--silent', 'true'];
  }
}
