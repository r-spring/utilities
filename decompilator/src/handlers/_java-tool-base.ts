import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { which } from '../util/which.js';
import { getLogger } from '../util/logger.js';

/**
 * Shared base for Java-based decompiler handlers that run as
 * `java -jar <tool.jar> <input> -o <outDir>`-style invocations.
 *
 * Concrete subclasses provide:
 *   - id, displayName, formats, priority
 *   - toolchainId (key into the toolchain manifest, e.g. "vineflower", "cfr", "jadx")
 *   - buildArgs(jarPath, inputPath, outDir) → string[] — handler-specific argument shape
 *   - parseProgress(stdoutChunk): { percent?, message? } | undefined
 *   - primaryFileGlob: filename pattern to pick as the editor target after extract
 */
export abstract class JavaToolHandlerBase implements Handler {
  abstract readonly id: string;
  abstract readonly displayName: string;
  abstract readonly formats: readonly string[];
  abstract readonly priority: number;

  /** Manifest id of the tool JAR to download/use. */
  protected abstract toolchainId(): string;

  /** Build the CLI arg array for `java -jar <jar> …`. */
  protected abstract buildArgs(jarPath: string, inputPath: string, outDir: string): string[];

  /** Optional progress parser; receives raw stdout chunks. */
  protected parseProgress(_chunk: string): { percent?: number; message?: string } | undefined {
    return undefined;
  }

  /** What language to set on the primary file we open. */
  protected primaryLanguage = 'java';

  /** Filename(s) we prefer to open as the editor primary; first match wins. */
  protected primaryFileNames: string[] = ['Main.java', 'MainActivity.java'];

  async available(): Promise<boolean> {
    const java = await this.locateJava();
    if (!java) return false;
    // Tool JAR availability is checked at run() time (download-on-demand).
    return true;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const java = await this.locateJava();
    if (!java) {
      return {
        kind: 'failed',
        message:
          'Java 17+ not found. Install a JDK (OpenJDK, Temurin) and ensure `java` is on PATH, or set `decompilator.java.path`.',
      };
    }
    const jar = await this.locateToolJar(ctx);
    if (!jar) {
      return {
        kind: 'failed',
        message: `Tool '${this.toolchainId()}' is not available and the toolchain manifest has not been pinned yet. Track docs/IMPLEMENTATION_PLAN.md → Phase C for the rollout.`,
      };
    }

    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), `decompilator-${this.toolchainId()}-`));
    try {
      ctx.progress.report({ message: `${this.displayName}: starting…`, increment: 5 });
      const args = ['-jar', jar, ...this.buildArgs(jar, ctx.uri.fsPath, outDir)];
      const result = await run(java, {
        args,
        token: ctx.token,
        onStdout: (chunk) => {
          const p = this.parseProgress(chunk);
          if (p) ctx.progress.report(p);
          else logger.trace(chunk);
        },
        onStderr: (chunk) => logger.warn(chunk),
      });
      if (result.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (result.code !== 0) {
        return {
          kind: 'failed',
          message: `${this.displayName} exited with code ${result.code}`,
          diagnostics: { stderr: result.stderr.slice(-2000) },
        };
      }

      ctx.output.createDirectory(ctx.anchor);
      await ctx.output.ingestDirectory(ctx.anchor, outDir);
      const primary = await this.pickPrimary(ctx, outDir);
      return primary
        ? { kind: 'tree', primaryUri: primary, language: this.primaryLanguage }
        : { kind: 'tree' };
    } finally {
      try {
        await fs.rm(outDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  private async locateJava(): Promise<string | undefined> {
    const setting = vscode.workspace.getConfiguration('decompilator').get<string>('java.path', '');
    if (setting) return setting;
    const javaHome = process.env['JAVA_HOME'];
    if (javaHome) {
      const exe = path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
      try {
        await fs.access(exe);
        return exe;
      } catch {
        // fall through
      }
    }
    return await which('java');
  }

  private async locateToolJar(ctx: HandlerContext): Promise<string | undefined> {
    // The toolchain manifest will resolve this once Phase B/C pins URLs.
    // Until then, look in a conventional bundled-tools subfolder so this handler
    // can be exercised manually by dropping the JAR there.
    const conventional = path.join(
      ctx.storage.globalStorage.fsPath,
      'toolchain',
      this.toolchainId(),
      `${this.toolchainId()}.jar`,
    );
    try {
      await fs.access(conventional);
      return conventional;
    } catch {
      return undefined;
    }
  }

  private async pickPrimary(ctx: HandlerContext, outDir: string): Promise<vscode.Uri | undefined> {
    for (const name of this.primaryFileNames) {
      const candidate = path.join(outDir, name);
      try {
        await fs.access(candidate);
        return vscode.Uri.from({
          scheme: ctx.anchor.scheme,
          path: path.posix.join(ctx.anchor.path, name),
        });
      } catch {
        // try next
      }
    }
    return undefined;
  }
}
